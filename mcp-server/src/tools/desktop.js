import { z } from 'zod';

import { READ_ONLY, MUTATES, text, fail } from '../helpers.js';
import { captureWindow, sendInput, findWindow } from '../desktop.js';

/**
 * The two tools that see and touch the NUI layer.
 *
 * Everything else in this server works through the game. These work through
 * Windows, because the game cannot photograph its own interface and has no
 * native that presses a button in it.
 */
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
      title: 'Type and click into the game',
      description:
        'Send real keyboard and mouse input to the FiveM window. This is the only way to press a button inside a NUI, because no native invokes a RegisterNUICallback - the message path only runs the other way. Coordinates are window-relative, so they can be read straight off a window_capture. Last resort by design: it is genuine OS input, whatever has focus receives it, and it steals the mouse from whoever is at the machine.',
      inputSchema: {
        keys: z
          .array(z.string())
          .optional()
          .describe('Pressed in order, e.g. ["escape"] or ["e"]. Letters, digits, f1-f12, escape, enter, tab, space, backspace, delete, arrows, home, end, pageup, pagedown.'),
        text: z.string().optional().describe('Typed as characters - for NUI text fields.'),
        click: z
          .object({ x: z.number(), y: z.number() })
          .optional()
          .describe('Click at this window-relative point. Needs NUI focus for the cursor to exist.'),
        button: z.enum(['left', 'right']).optional().describe('Default left.'),
        moveTo: z.object({ x: z.number(), y: z.number() }).optional().describe('Move the cursor without clicking.'),
        holdMs: z.number().int().min(20).max(2000).optional().describe('How long each key is held. Default 60.'),
        focus: z.boolean().optional().describe('Bring the game to the foreground first. Default true, and required for input to land.'),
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
      title: 'Find the game window',
      description:
        'Position, size, title and owning process of the FiveM window. Call it to confirm the game is actually running and to convert between window-relative and screen coordinates before sending input.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return text(JSON.stringify(await findWindow(), null, 2));
      } catch (error) {
        return fail(error.message);
      }
    },
  );
}
