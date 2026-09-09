import { z } from 'zod';

/**
 * The workflows this server is built around, shipped as MCP prompts so a
 * client can run them by name instead of rediscovering the order each time.
 * They are the recipes from CAPABILITIES.md, written as instructions.
 */

const user = (lines) => ({
  role: 'user',
  content: { type: 'text', text: lines.filter((line) => line !== null).join('\n') },
});

export function registerPrompts(server) {
  server.registerPrompt(
    'edit_test_loop',
    {
      title: 'Edit, check, reload, verify',
      description: 'The cheapest honest loop after changing a resource: syntax check, restart, error scan, then a real assertion.',
      argsSchema: {
        resource: z.string().describe('Resource name, e.g. "qbx_garages".'),
        change: z.string().optional().describe('What was changed, so the verification targets it.'),
      },
    },
    ({ resource, change }) => ({
      description: `Reload and verify ${resource}`,
      messages: [
        user([
          `Verify the edit to the FiveM resource "${resource}" using the fivem tools, in this order, and read every result - a step is not passed until its output says so.`,
          change ? `The change under test: ${change}` : null,
          '',
          '1. mark_logs_read, so the next log read holds only what this reload produces.',
          `2. lua_check on "${resource}". A syntax error here costs one second; the same error after a restart costs a resource that will not start. Fix before continuing.`,
          `3. restart_resource "${resource}". Read the after-state it reports; "started" must be present.`,
          `4. logs with only_errors=true, source=both. Then client_console read with pattern "${resource}|error|SCRIPT ERROR" when a client console is connected - client-side failures never reach the server log. Both scans must be empty of anything attributable to this resource.`,
          '5. Assert the behaviour the change promised: use batch to put the world in the test state and read it back, export_call / ox_callback / fire_event to exercise the code path directly, or window_capture when the thing changed is interface. Prefer a state read to a screenshot.',
          '6. Report PASS or FAIL per promised behaviour with the exact line, value or capture that decided it. Anything you could not observe is UNVERIFIED, not PASS.',
        ]),
      ],
    }),
  );

  server.registerPrompt(
    'test_resource',
    {
      title: 'End-to-end test of a resource',
      description:
        'From a clean restart through in-game behaviour to an evidence-backed report. Needs the server; the in-game steps need a connected client.',
      argsSchema: {
        resource: z.string().describe('Resource name.'),
        expectations: z.string().optional().describe('What must hold in-game: the scenario to run and what to observe.'),
      },
    },
    ({ resource, expectations }) => ({
      description: `Test ${resource} end to end`,
      messages: [
        user([
          `Test the FiveM resource "${resource}" end to end with the fivem tools. Work the steps in order and never assume a step passed because it did not fail loudly.`,
          '',
          '1. GROUND STATE - health, then server_info to confirm by hostname and build that this is the intended dev server; players to learn who is connected and which source is the bot.',
          `2. STATIC CHECK - lua_check "${resource}"; lint with resource="${resource}" for unregistered events, missing callbacks and missing exports. Note findings, fix nothing yet.`,
          `3. CLEAN START - mark_logs_read; restart_resource "${resource}"; watch_log for "Started resource ${resource}" with fail pattern "error|exception|failed"; then logs only_errors=true. A restart that only printed "Started" is not enough - the error scan must be empty.`,
          `4. CLIENT HALF - client_console read pattern "${resource}" (live F8 stream) or logs source=client. NUI 404s, missing client exports and script errors show up here and nowhere else. nui_errors when the resource has a ui_page.`,
          expectations
            ? `5. SCENARIO - ${expectations}. Drive it with the bridge where possible (teleport, interact, fire_event, ox_callback, export_call, batch) and with send_input / nui_click only where a real click is the only path.`
            : '5. SCENARIO - drive one representative player flow: read a baseline with state and entity_info, act through the bridge (interact, fire_event, export_call, batch), and read the state back.',
          '6. EVIDENCE - window_capture before and after the key moment when interface is involved; state, entity_info, sql or watch_poll to read what the scenario promised to change. Say plainly what no tool could see.',
          '7. REPORT - a PASS/FAIL table, one row per expectation, each citing the console line, value, row or capture that decided it. UNVERIFIED rows stay UNVERIFIED. Finish with scene restore or delete_entity for anything spawned, and restoreFocus if send_input took the desktop.',
        ]),
      ],
    }),
  );

  server.registerPrompt(
    'smoke_check',
    {
      title: 'Is anything on fire?',
      description: 'One fast sweep over server, bridge, client and window. Diagnosis only.',
      argsSchema: {},
    },
    () => ({
      description: 'Health sweep',
      messages: [
        user([
          'Run a health sweep of the FiveM setup with the fivem tools and report one line per area: OK, WARN (with the exact evidence line) or DOWN (with the tool error text). Diagnosis only - change nothing.',
          '',
          '- health: bridge, server (getinfo), rcon, client console.',
          '- server_info: which server this is and how many players.',
          '- logs only_errors=true source=both over the recent window; client_console read pattern "error|exception|crash" when the console is connected.',
          '- perf: server tick lag, entity and resource counts.',
          '- game_window and one window_capture if a window exists; nui_errors if the CDP port answers.',
          '- list_resources filter "sd-mcp" to confirm the bridge and the reloader are both started.',
        ]),
      ],
    }),
  );
}
