import { z } from 'zod';

import { READ_ONLY, MUTATES, text, fail, call, defined } from '../helpers.js';
import { nui, withNui } from '../cdp.js';

/**
 * Querying and driving the interface.
 *
 * Everything else that touches the UI works from the outside - photograph it,
 * send it keystrokes. These work from the inside, through the game's own CEF
 * debugger, so the UI is a document with elements and state rather than a
 * picture with pixels.
 */
export function registerNui(server) {
  server.registerTool(
    'nui_list',
    {
      title: 'List loaded interfaces',
      description:
        'Every resource NUI loaded in the game, and which of them are actually showing. Note that FiveM leaves every interface mounted at all times, so "loaded" means nothing on its own - visibility is measured by whether the resource has painted anything, which is the question you actually care about.',
      inputSchema: {
        visibleOnly: z.boolean().optional().describe('Only interfaces currently on screen.'),
      },
      annotations: READ_ONLY,
    },
    async ({ visibleOnly }) => {
      try {
        const frames = await withNui((session) => session.list());
        const kept = visibleOnly ? frames.filter((frame) => frame.visible) : frames;

        if (kept.length === 0) return text('No NUI frames matched. Is the game connected to a server?');

        return text(
          [
            `${kept.length} interface(s)${visibleOnly ? ' currently visible' : ''}:`,
            '',
            ...kept.map(
              (frame) =>
                `  ${frame.visible === true ? 'VISIBLE' : frame.visible === false ? '  -    ' : '  ?    '}  ${frame.resource.padEnd(28)}${frame.title ?? ''}`,
            ),
          ].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'nui_eval',
    {
      title: 'Run JavaScript inside a NUI',
      description:
        "Evaluate JavaScript in a resource's NUI context, with full access to its DOM and page globals. The counterpart to client_lua for the interface half of a resource: read the store, call a component method, inspect what the UI actually received from Lua. Returns the expression's value.",
      inputSchema: {
        resource: z.string().describe('Resource whose NUI to run in, e.g. "sd-phone".'),
        code: z.string().describe('JavaScript expression. Wrap statements in an IIFE and return a value.'),
        timeoutMs: z.number().int().min(100).max(15000).optional().describe('Default 5000.'),
      },
      annotations: MUTATES,
    },
    async ({ resource, code, timeoutMs }) => {
      try {
        const result = await withNui((session) => session.evaluate(resource, code, { timeoutMs }));

        if (result.value === undefined) return text(`ok (${result.type ?? 'undefined'}, no value returned)`);

        return text(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2));
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'nui_query',
    {
      title: 'Query the interface DOM',
      description:
        'Find elements in a resource NUI by CSS selector and report their text, tag, classes, visibility and position. This is how you assert that a menu really rendered the option it should have, or find the selector to click - without reading pixels off a screenshot. Positions come back window-relative, so they also feed send_input if a real click is ever needed.',
      inputSchema: {
        resource: z.string(),
        selector: z.string().describe('CSS selector, e.g. ".app-icon", "button[data-id=\'confirm\']".'),
        limit: z.number().int().min(1).max(50).optional().describe('Default 20.'),
        text: z.string().optional().describe('Keep only elements whose text contains this.'),
      },
      annotations: READ_ONLY,
    },
    async ({ resource, selector, limit = 20, text: needle }) => {
      const expression = `(() => {
        const out = [];
        const nodes = document.querySelectorAll(${JSON.stringify(selector)});
        for (const el of nodes) {
          const box = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          out.push({
            tag: el.tagName.toLowerCase(),
            id: el.id || undefined,
            classes: el.className && typeof el.className === 'string' ? el.className.slice(0, 120) : undefined,
            text: (el.innerText || el.textContent || '').trim().slice(0, 160),
            visible: style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && box.width > 0 && box.height > 0,
            rect: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) },
            disabled: el.disabled || undefined,
          });
          if (out.length >= ${limit}) break;
        }
        return JSON.stringify({ total: nodes.length, shown: out.length, elements: out });
      })()`;

      try {
        const result = await withNui((session) => session.evaluate(resource, expression, { userGesture: false }));
        const parsed = JSON.parse(result.value);

        let elements = parsed.elements;

        if (needle) {
          elements = elements.filter((element) => element.text.toLowerCase().includes(needle.toLowerCase()));
        }

        if (elements.length === 0) {
          return text(
            `No element matched ${selector} in ${resource}${needle ? ` with text containing "${needle}"` : ''}.` +
              (parsed.total > 0 ? ` (${parsed.total} matched the selector before the text filter.)` : ''),
          );
        }

        return text(
          [`${parsed.total} matched ${selector}, showing ${elements.length}:`, '', JSON.stringify(elements, null, 2)].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'nui_click',
    {
      title: 'Click an interface element',
      description:
        "Click an element in a resource NUI by CSS selector. This is the answer to the RegisterNUICallback problem: no native can invoke a NUI callback from Lua, but clicking the element that fires it works, and unlike send_input it needs no window focus, guesses no coordinates and does not take the mouse from whoever is at the machine. Dispatches real pointer and mouse events, not just element.click(), because most UI frameworks listen for the former.",
      inputSchema: {
        resource: z.string(),
        selector: z.string(),
        index: z.number().int().min(0).optional().describe('Which match, when the selector hits several. Default 0.'),
        text: z.string().optional().describe('Instead of index, pick the match whose text contains this.'),
        settleMs: z.number().int().optional().describe('Wait after clicking so the effect has landed. Default 400.'),
      },
      annotations: MUTATES,
    },
    async ({ resource, selector, index = 0, text: needle, settleMs = 400 }) => {
      const expression = `(() => {
        let nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const beforeText = nodes.length;
        ${needle ? `nodes = nodes.filter((el) => ((el.innerText || el.textContent || '').toLowerCase().includes(${JSON.stringify(needle.toLowerCase())})));` : ''}
        // "no element matched" reads as a bad selector, so a text filter that ate
        // every match sends you rewriting a selector that was fine. Say which it
        // was - icon buttons carry their name in aria-label, not innerText.
        if (!nodes.length) return JSON.stringify({
          ok: false,
          matchedSelector: beforeText,
          reason: beforeText
            ? beforeText + ' matched the selector, but none contained the text - try aria-label or drop text and use index'
            : 'no element matched',
        });
        const el = nodes[${index}];
        if (!el) return JSON.stringify({ ok: false, reason: 'index out of range', matched: nodes.length });

        const box = el.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window };

        el.scrollIntoView({ block: 'center' });
        for (const type of ['pointerover', 'pointerenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          const Ctor = type.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
          el.dispatchEvent(new Ctor(type, opts));
        }

        return JSON.stringify({
          ok: true,
          matched: nodes.length,
          clicked: { tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 100),
                     rect: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } }
        });
      })()`;

      try {
        const result = await withNui((session) => session.evaluate(resource, expression));
        const parsed = JSON.parse(result.value);

        if (!parsed.ok) return fail(`${parsed.reason} for ${selector} in ${resource}`);

        await new Promise((resolve) => setTimeout(resolve, settleMs));

        return text(`Clicked in ${resource}: ${JSON.stringify(parsed.clicked, null, 2)}`);
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'nui_errors',
    {
      title: 'Interface JavaScript errors',
      description:
        "Every error, exception and warning any resource's NUI has thrown since the MCP connected, attributed to the resource that threw it. These are otherwise completely invisible: a NUI that fails to render leaves nothing in the F8 console and nothing in the server log, which is why a broken interface usually presents as a blank screen and no explanation. Check this first when a UI does not appear.",
      inputSchema: {
        level: z.enum(['exception', 'error', 'warning']).optional().describe('Omit for all.'),
        resource: z.string().optional().describe('Only this resource.'),
        drain: z.boolean().optional().describe('Clear as you read, so the next call shows only what is new.'),
      },
      annotations: READ_ONLY,
    },
    async ({ level, resource, drain }) => {
      try {
        await withNui(() => undefined);

        let entries = nui.drainErrors(drain, level);

        if (resource) entries = entries.filter((entry) => entry.resource === resource);

        if (entries.length === 0) {
          return text(
            `No NUI errors recorded${resource ? ` for ${resource}` : ''}. Listening since ${new Date(nui.connectedAt ?? Date.now()).toISOString()} - errors thrown before that were never captured.`,
          );
        }

        return text(
          [
            `${entries.length} entr(ies):`,
            '',
            ...entries.map(
              (entry) => `[${entry.kind}] ${entry.resource}${entry.line !== undefined ? `:${entry.line}` : ''}\n    ${entry.text}`,
            ),
          ].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'nui_network',
    {
      title: 'What the interface sent to Lua',
      description:
        "Every RegisterNUICallback the interface has invoked since the MCP connected, with the exact JSON payload it posted and the resource that received it. nui_click presses a button; this shows what the press actually sent - which is how you learn a UI's callback names and their argument shapes without reading its source, and how you confirm a click did what it looked like it did. Callbacks are ordinary POSTs, so this reads them straight off the wire.",
      inputSchema: {
        resource: z.string().optional().describe('Only calls into this resource.'),
        callback: z.string().optional().describe('Substring of the callback name.'),
        limit: z.number().int().min(1).max(200).optional().describe('Most recent first. Default 30.'),
        drain: z.boolean().optional().describe('Clear as you read, so the next call shows only new traffic.'),
      },
      annotations: READ_ONLY,
    },
    async ({ resource, callback, limit = 30, drain }) => {
      try {
        await withNui(() => undefined);

        let entries = nui.drainRequests(drain, resource);

        if (callback) entries = entries.filter((entry) => entry.callback.toLowerCase().includes(callback.toLowerCase()));

        if (entries.length === 0) {
          return text(
            `No NUI callbacks recorded${resource ? ` for ${resource}` : ''}. Listening since ${new Date(nui.connectedAt ?? Date.now()).toISOString()} - open a menu and interact with it, then read this again.`,
          );
        }

        // Most recent first: the call you just made is the one you are asking
        // about, and it is at the end of the buffer.
        const shown = entries.slice(-limit).reverse();

        return text(
          [
            `${entries.length} callback invocation(s), showing ${shown.length} newest first:`,
            '',
            ...shown.map(
              (entry) =>
                `${entry.at.slice(11, 19)}  ${entry.resource} -> ${entry.callback}${entry.status && entry.status !== 200 ? `  [HTTP ${entry.status}]` : ''}\n` +
                `    ${entry.payload === undefined ? '(no body)' : JSON.stringify(entry.payload).slice(0, 400)}`,
            ),
          ].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'nui_screenshot',
    {
      title: 'Screenshot the interface layer alone',
      description:
        'Capture the NUI layer with no game behind it, optionally clipped to one element. Cleaner than window_capture for reviewing an interface, because nothing of the world bleeds through and the element can be framed exactly. window_capture is still the right call when the question is how the UI sits over the game.',
      inputSchema: {
        resource: z.string().optional().describe('Clip to this resource\'s frame.'),
        selector: z.string().optional().describe('Clip to this element within the resource.'),
        quality: z.number().int().min(20).max(95).optional().describe('Default 70.'),
      },
      annotations: READ_ONLY,
    },
    async ({ resource, selector, quality = 70 }) => {
      try {
        await withNui(() => undefined);

        let clip;

        if (resource) {
          const expression = selector
            ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'null';
                 const b = el.getBoundingClientRect(); return JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height }); })()`
            : `(() => { const b = document.body.getBoundingClientRect(); return JSON.stringify({ x: 0, y: 0, width: b.width, height: b.height }); })()`;

          const box = await nui.evaluate(resource, expression, { userGesture: false });

          if (box.value === 'null') return fail(`No element matched ${selector} in ${resource}.`);

          const rect = JSON.parse(box.value);

          // The rectangle is relative to the resource's own iframe, so the
          // frame's offset in the root page has to be added before clipping.
          const frame = await nui.frameFor(resource);
          const offset = await nui.evaluate(
            'monitor',
            `(() => { const f = [...document.querySelectorAll('iframe')].find((i) => i.src.includes(${JSON.stringify(frame.resource)}));
               if (!f) return 'null'; const b = f.getBoundingClientRect(); return JSON.stringify({ x: b.x, y: b.y }); })()`,
            { userGesture: false },
          ).catch(() => ({ value: 'null' }));

          const shift = offset.value === 'null' ? { x: 0, y: 0 } : JSON.parse(offset.value);

          clip = {
            x: Math.max(0, rect.x + shift.x),
            y: Math.max(0, rect.y + shift.y),
            width: Math.max(1, rect.width),
            height: Math.max(1, rect.height),
            scale: 1,
          };
        }

        const shot = await nui.send('Page.captureScreenshot', defined({ format: 'jpeg', quality, clip }));

        return {
          content: [
            { type: 'text', text: `NUI layer${resource ? ` clipped to ${resource}${selector ? ` ${selector}` : ''}` : ''} (${Math.round(shot.data.length / 1365)}KB)` },
            { type: 'image', data: shot.data, mimeType: 'image/jpeg' },
          ],
        };
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'profile',
    {
      title: 'Performance overlay and profiler',
      description:
        "Open FiveM's resource monitor on the client and photograph it - the per-resource CPU table that answers which script is costing frame time, which nothing else here can attribute. Also drives the built-in profiler for a recorded trace.",
      inputSchema: {
        action: z.enum(['resmon', 'resmon_off', 'record']).optional().describe('Default resmon.'),
        frames: z.number().int().min(10).max(500).optional().describe('record: frames to capture. Default 100.'),
        target: z.number().int().optional(),
      },
      annotations: MUTATES,
    },
    async ({ action = 'resmon', frames = 100, target }) => {
      const command =
        action === 'resmon' ? 'resmon 2' : action === 'resmon_off' ? 'resmon 0' : `profiler record ${frames}`;

      const result = await call('client.interact', defined({ action: 'command', command, target, settleMs: 1200 }), {
        timeoutMs: 25000,
      });

      if (result.isError) return result;

      if (action === 'resmon_off') return text('Resource monitor closed.');

      if (action === 'record') {
        return text(
          [
            `Profiler recording ${frames} frames.`,
            'Collect it in-game with `profiler view`, or `profiler save <name>.json` and read the file.',
            'The recorded trace is client-side; there is no bridge method that returns it.',
          ].join('\n'),
        );
      }

      return text('Resource monitor opened. Take a window_capture to read it, then profile action resmon_off.');
    },
  );
}
