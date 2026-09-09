import { z } from 'zod';

import { READ_ONLY, MUTATES, text, fail } from '../helpers.js';
import { captureWindow, sendInput, findWindow, focusWindow, restoreFocus, foregroundWindow, heldKeys, releaseAllKeys } from '../desktop.js';

/**
 * The tools that see and touch the game through Windows.
 *
 * Everything else in this server works through the game. These work through
 * the desktop, because the game cannot photograph its own interface and has
 * no native that presses a button in it - and because walking, driving and
 * aiming are input, not natives.
 */

const INSTANCE = z.enum(['bot', 'human']).optional().describe('Which client window, when two are running. Default: the largest FiveM window.');
const POINT = z.object({ x: z.number(), y: z.number() });

export function registerDesktop(server) {
  server.registerTool(
    'window_capture',
    {
      title: 'Screenshot the game window, NUI included',
      description:
        'Capture the FiveM window from the desktop, which unlike the screenshot tool DOES include the whole NUI layer - menus, phone, inventory, HUD. Use this whenever the thing being checked is interface; use screenshot when it is world. Requires the game to be windowed or borderless: true exclusive fullscreen can capture black, and that is reported rather than passed off as a picture.',
      inputSchema: {
        scale: z.number().min(0.1).max(1).optional().describe('Fraction of native resolution. Default 0.6 - readable and a quarter the tokens.'),
        quality: z.number().int().min(20).max(95).optional().describe('JPEG quality. Default 70.'),
        left: z
          .number()
          .int()
          .optional()
          .describe('Crop to a region instead of the whole window. Window-relative, same as send_input, so 0,0 is the top-left of the game window. Clamped to the window.'),
        top: z.number().int().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        const capture = await captureWindow(args);

        return {
          content: [
            {
              type: 'text',
              text: `${capture.window.title || capture.window.process} - ${capture.window.width}x${capture.window.height} at ${capture.window.left},${capture.window.top}, sent as ${capture.captured.scaledTo.width}x${capture.captured.scaledTo.height} (${Math.round(capture.bytes / 1024)}KB)`,
            },
            { type: 'image', data: capture.data, mimeType: 'image/jpeg' },
          ],
        };
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'send_input',
    {
      title: 'Type, click, hold and move in the game',
      description:
        'Send real keyboard and mouse input to the FiveM window, in-process through Win32 SendInput with hardware scan codes (the only kind GTA\'s raw input accepts). Presses keys, holds them across calls (walk with `hold: ["w"]`, later `release: ["w"]`), types text as Unicode into a NUI or the F8 console, clicks at window-relative points read off a window_capture, moves the mouse relatively to turn the camera, and scrolls. It is genuine OS input: the game is brought to the foreground first and nothing is sent if that fails. Held keys are released automatically if this process exits.',
      inputSchema: {
        keys: z
          .array(z.string())
          .optional()
          .describe('Tapped in order, e.g. ["escape"] or ["e"]. Letters, digits, f1-f12, escape, enter, tab, space, backspace, delete, arrows, home, end, pageup, pagedown, shift, control, alt, numpad0-9.'),
        hold: z.array(z.string()).optional().describe('Pressed and left down until released - movement keys, aim.'),
        release: z.union([z.array(z.string()), z.literal('all')]).optional().describe('Keys to release, or "all".'),
        text: z.string().optional().describe('Typed as characters - for NUI text fields and the F8 console.'),
        click: POINT.optional().describe('Click at this window-relative point. Needs NUI focus for the cursor to exist.'),
        button: z.enum(['left', 'right', 'middle']).optional().describe('Default left.'),
        moveTo: POINT.optional().describe('Place the cursor at a window-relative point without clicking.'),
        moveBy: z.object({ dx: z.number(), dy: z.number() }).optional().describe('Relative mouse motion in mickeys - turns the camera in-game.'),
        scroll: z.number().int().min(-50).max(50).optional().describe('Wheel clicks: positive up, negative down.'),
        holdMs: z.number().int().min(20).max(2000).optional().describe('How long each tapped key is held. Default 60.'),
        focus: z.boolean().optional().describe('Bring the game to the foreground first. Default true, and required for input to land.'),
        restoreFocus: z.boolean().optional().describe('Give focus back to whatever had it when done. Default false.'),
        instance: INSTANCE,
      },
      annotations: MUTATES,
    },
    async (args) => {
      try {
        const result = await sendInput(args);

        return text(JSON.stringify(result, null, 2));
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'game_window',
    {
      title: 'Find, focus or release the game window',
      description:
        'Position, size, title and owning process of the FiveM window, plus whether it is in the foreground and which keys send_input is still holding. `focus` brings it to the front and reports whether Windows allowed it; `restore` hands focus back to the window that had it before the last focus; `release_keys` lets go of everything send_input is holding. Call `find` to confirm the game is running and to convert between window-relative and screen coordinates.',
      inputSchema: {
        action: z.enum(['find', 'focus', 'restore', 'release_keys']).optional().describe('Default find.'),
        instance: INSTANCE,
      },
      annotations: READ_ONLY,
    },
    async ({ action = 'find', instance }) => {
      try {
        if (action === 'release_keys') {
          const released = await releaseAllKeys();
          return text(released.length ? `released: ${released.join(', ')}` : 'nothing was held');
        }

        if (action === 'restore') {
          const ok = await restoreFocus(lastPrevious);
          return text(ok ? 'focus restored' : 'nothing to restore focus to (no earlier focus, or that window is gone)');
        }

        const window = await findWindow({ instance });
        const foreground = await foregroundWindow();

        if (action === 'focus') {
          const result = await focusWindow(window.handle);
          if (result.focused && result.previous !== window.handle) lastPrevious = result.previous;
          return text(
            result.focused
              ? `focused ${window.title || window.process} (${result.method})`
              : 'Windows refused to bring the game to the foreground. Click the game window once and retry.',
          );
        }

        return text(JSON.stringify({ ...window, foreground: foreground === window.handle, held: heldKeys() }, null, 2));
      } catch (error) {
        return fail(error.message);
      }
    },
  );
}

/** The window that had focus before game_window focus took it, for restore. */
let lastPrevious = null;
