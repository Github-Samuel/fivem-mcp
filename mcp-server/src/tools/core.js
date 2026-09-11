import { z } from 'zod';

import { config } from '../config.js';
import { rpc, health } from '../rpc.js';
import { readLog, markLogRead } from '../logs.js';
import { TARGET, READ_ONLY, MUTATES, text, fail, call } from '../helpers.js';
import { oob, devcon } from '../transports.js';
import { RconError } from '../oob.js';

/**
 * The original tool set: connection, execution, world control, inventory,
 * events, resource lifecycle, logs, async jobs and event spying.
 */
export function registerCore(server) {
// -----------------------------------------------------------------------------
// Connection and orientation
// -----------------------------------------------------------------------------

server.registerTool(
  'health',
  {
    title: 'Health of every connection',
    description:
      'One call that tells the layers apart: is the FXServer up (getinfo on the game port, no bridge needed), is sd-mcp started and reachable, does rcon accept our password, is a game client console connected. Call this first when anything else fails - each line names the fix.',
    inputSchema: {},
    annotations: READ_ONLY,
  },
  async () => {
    const lines = [];

    try {
      const body = await health();
      lines.push(
        `bridge:   up (${config.rpcUrl})`,
        `resource: ${body.resource} v${body.version}, uptime ${body.uptimeSeconds}s, ${body.methods} methods`,
        `players:  ${body.players}`,
      );
    } catch (error) {
      lines.push(`bridge:   down - ${error.message}`);
    }

    try {
      const info = await oob().getInfo();
      lines.push(`server:   up - "${info.hostname}" ${info.clients}/${info.maxClients} players, build ${info.build} (getinfo ${oob().address})`);
    } catch (error) {
      lines.push(`server:   down - ${error.message}`);
    }

    if (!config.rconPassword) {
      lines.push('rcon:     not configured (add rcon_password to server.cfg, or set FIVEM_RCON_PASSWORD; run_command then returns output and works without sd-mcp)');
    } else {
      try {
        await oob().rcon(config.rconPassword, 'version');
        lines.push(`rcon:     ok (password from ${config.rconPasswordSource})`);
      } catch (error) {
        lines.push(`rcon:     failed - ${error.message}`);
      }
    }

    const console = await devcon().status();
    lines.push(
      console.connected
        ? `client console: connected on ${console.host}:${console.port} (${console.commandLine})`
        : `client console: disconnected - ${console.error}`,
    );

    return text(lines.join('\n'));
  },
);

server.registerTool(
  'players',
  {
    title: 'List players',
    description:
      'Connected players with server id, character name, job, gang and money. Use this to find a target id when more than one player is connected.',
    inputSchema: {},
    annotations: READ_ONLY,
  },
  () => call('server.players'),
);

server.registerTool(
  'state',
  {
    title: 'Player world state',
    description:
      "Snapshot of a player's ped: coords, heading, health, armour, zone, street, current vehicle and weapon. The cheapest way to orient before or after an action - prefer it over a screenshot when you only need facts.",
    inputSchema: { target: TARGET },
    annotations: READ_ONLY,
  },
  ({ target }) => call('client.state', { target }),
);

server.registerTool(
  'coords',
  {
    title: 'Get coordinates',
    description:
      "Current coords and heading, plus a preformatted vector4(...) literal ready to paste into a config file.",
    inputSchema: { target: TARGET },
    annotations: READ_ONLY,
  },
  ({ target }) => call('client.coords', { target }),
);

// -----------------------------------------------------------------------------
// Arbitrary execution
// -----------------------------------------------------------------------------

server.registerTool(
  'server_lua',
  {
    title: 'Run Lua on the server',
    description:
      'Execute a Lua chunk in the server context. Has access to every server native and export. print() output is captured and returned alongside the return value. This is the escape hatch for anything the named verbs do not cover.',
    inputSchema: {
      code: z
        .string()
        .describe('Lua source. Use `return x` to get a value back; print() also works and is captured.'),
    },
    annotations: MUTATES,
  },
  ({ code }) => call('server.eval', { code }),
);

server.registerTool(
  'client_lua',
  {
    title: 'Run Lua on a game client',
    description:
      "Execute a Lua chunk on a player's game client. Has access to every client native (entities, NUI, streaming, controls). print() output is captured. Use for anything requiring the game world that no verb covers.",
    inputSchema: {
      code: z.string().describe('Lua source, run on the client. `return x` sends a value back.'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  ({ code, target }) => call('client.eval', { code, target }),
);

server.registerTool(
  'screenshot',
  {
    title: 'Screenshot the game',
    description:
      "Capture the game's render target and return it as an image: the world, props, vehicles, the ped, positioning. It does NOT contain the NUI layer - no menu, phone, inventory or HUD appears in it, so a blank frame over an open menu is not evidence of anything. For interface, use window_capture instead, which photographs the whole window.",
    inputSchema: {
      target: TARGET,
      maxWidth: z.number().int().min(320).max(2560).optional().describe('Default 1280.'),
      maxHeight: z.number().int().min(180).max(1440).optional().describe('Default 720.'),
    },
    annotations: READ_ONLY,
  },
  async ({ target, maxWidth, maxHeight }) => {
    try {
      // Capture involves a client round trip plus an NUI encode, so it needs a
      // longer leash than a normal verb.
      const payload = await rpc(
        'server.screenshot',
        { target, maxWidth, maxHeight, encoding: 'jpg' },
        { timeoutMs: 30000 },
      );

      if (!payload.ok) return fail(payload.error ?? 'screenshot failed');

      let data = payload.result?.data;
      if (typeof data !== 'string' || data.length === 0) {
        return fail('screencapture returned an empty image');
      }

      // Depending on encoding path the payload may arrive as a data: URI.
      if (data.startsWith('data:')) data = data.slice(data.indexOf(',') + 1);

      return { content: [{ type: 'image', data, mimeType: 'image/jpeg' }] };
    } catch (error) {
      return fail(error.message);
    }
  },
);

// -----------------------------------------------------------------------------
// World control
// -----------------------------------------------------------------------------

server.registerTool(
  'teleport',
  {
    title: 'Teleport the player',
    description:
      'Move a player (and their vehicle, if they are driving) to coordinates. Omit z to drop them on the ground automatically once the area streams in.',
    inputSchema: {
      x: z.number(),
      y: z.number(),
      z: z.number().optional().describe('Omit to land on the ground at x,y.'),
      heading: z.number().optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  ({ x, y, z: height, heading, target }) =>
    // Ground probing waits on streaming, so allow well past the default.
    call('client.teleport', { x, y, z: height, heading, target }, { timeoutMs: 30000 }),
);

server.registerTool(
  'spawn_vehicle',
  {
    title: 'Spawn a vehicle',
    description: 'Spawn a vehicle on the player and warp them into the driver seat by default.',
    inputSchema: {
      model: z.string().describe('Spawn name, e.g. "adder".'),
      warp: z.boolean().optional().describe('Put the player in the driver seat. Default true.'),
      heading: z.number().optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('client.spawn_vehicle', args, { timeoutMs: 30000 }),
);

server.registerTool(
  'delete_vehicle',
  {
    title: 'Delete a vehicle',
    description: "Delete a vehicle by network id, or the one the player is currently sitting in.",
    inputSchema: { netId: z.number().int().optional(), target: TARGET },
    annotations: MUTATES,
  },
  (args) => call('client.delete_vehicle', args),
);

server.registerTool(
  'heal',
  {
    title: 'Heal / revive',
    description: 'Restore health and armour, and revive the player if they are dead. Useful to reset between test runs.',
    inputSchema: { target: TARGET },
    annotations: MUTATES,
  },
  ({ target }) => call('client.heal', { target }),
);

// -----------------------------------------------------------------------------
// Player and inventory
// -----------------------------------------------------------------------------

server.registerTool(
  'give_item',
  {
    title: 'Give an item',
    description: 'Add an item to a player inventory via ox_inventory.',
    inputSchema: {
      name: z.string().describe('Item name as registered in ox_inventory.'),
      count: z.number().int().min(1).optional().describe('Default 1.'),
      metadata: z.record(z.any()).optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('server.give_item', args),
);

server.registerTool(
  'remove_item',
  {
    title: 'Remove an item',
    description: 'Remove an item from a player inventory via ox_inventory.',
    inputSchema: {
      name: z.string(),
      count: z.number().int().min(1).optional().describe('Default 1.'),
      metadata: z.record(z.any()).optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('server.remove_item', args),
);

server.registerTool(
  'inventory',
  {
    title: 'Read inventory',
    description: 'List a player inventory as name/count/slot. Use to assert that a script actually gave or took what it claims.',
    inputSchema: { target: TARGET },
    annotations: READ_ONLY,
  },
  ({ target }) => call('server.inventory', { target }),
);

server.registerTool(
  'clear_inventory',
  {
    title: 'Clear inventory',
    description: 'Empty a player inventory, optionally keeping named items. Use to get a clean slate before a test.',
    inputSchema: {
      keep: z.array(z.string()).optional().describe('Item names to preserve.'),
      target: TARGET,
    },
    annotations: { ...MUTATES, destructiveHint: true },
  },
  (args) => call('server.clear_inventory', args),
);

server.registerTool(
  'set_job',
  {
    title: 'Set job',
    description: 'Set a player job and grade via qbx_core. Essential for testing job-gated features without relogging.',
    inputSchema: {
      name: z.string().describe('Job name, e.g. "police".'),
      grade: z.number().int().min(0).optional().describe('Default 0.'),
      duty: z.boolean().optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('server.set_job', args),
);

server.registerTool(
  'set_money',
  {
    title: 'Set money',
    description: 'Set, add or remove player money via qbx_core. Reports the before and after balance.',
    inputSchema: {
      amount: z.number(),
      moneyType: z.enum(['cash', 'bank', 'crypto']).optional().describe('Default cash.'),
      action: z.enum(['set', 'add', 'remove']).optional().describe('Default set.'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('server.set_money', args),
);

server.registerTool(
  'player_data',
  {
    title: 'Full player data',
    description: 'The complete qbx_core PlayerData table: identifiers, charinfo, job, gang, metadata. Verbose - prefer `state` or `players` unless you need a specific field.',
    inputSchema: { target: TARGET },
    annotations: READ_ONLY,
  },
  ({ target }) => call('server.player_data', { target }),
);

server.registerTool(
  'entity_state',
  {
    title: 'Read a statebag',
    description: "Read a player or entity statebag. The reliable way to confirm a resource applied the state it says it did.",
    inputSchema: {
      key: z.string().optional().describe('Omit to dump the whole bag.'),
      netId: z.number().int().optional().describe('Entity network id. Omit for the local player bag.'),
      target: TARGET,
    },
    annotations: READ_ONLY,
  },
  (args) => call('client.get_state', args),
);

// -----------------------------------------------------------------------------
// Events
// -----------------------------------------------------------------------------

server.registerTool(
  'fire_event',
  {
    title: 'Fire an event',
    description:
      'Trigger a FiveM event in any direction. Use direction "from_client" to test a server RegisterNetEvent with a genuine source, which is what a real player would produce.',
    inputSchema: {
      name: z.string().describe('Event name.'),
      args: z.array(z.any()).optional().describe('Positional arguments.'),
      direction: z
        .enum(['to_client', 'on_server', 'from_client', 'on_client'])
        .optional()
        .describe(
          'to_client: server -> player (default). on_server: server-local, no source. from_client: player -> server, with a real source. on_client: client-local.',
        ),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  ({ name, args, direction = 'to_client', target }) => {
    switch (direction) {
      case 'on_server':
        return call('server.fire_event', { name, args });
      case 'from_client':
        return call('client.fire_server_event', { name, args, target });
      case 'on_client':
        return call('client.fire_event', { name, args, target });
      default:
        return call('server.fire_event', { name, args, target: target ?? 'auto' });
    }
  },
);

// -----------------------------------------------------------------------------
// Resource lifecycle
// -----------------------------------------------------------------------------

server.registerTool(
  'restart_resource',
  {
    title: 'Restart a resource',
    description:
      'restart / start / stop / ensure a resource and report its state afterwards. The core of the edit-test loop: change a file, lua_check it, restart, then read the logs. Restarting sd-mcp itself is handed to sd-mcp-reloader, because a resource that stops itself crashes this server build; if that resource is stopped the call refuses rather than trying.',
    inputSchema: {
      name: z.string(),
      action: z.enum(['restart', 'start', 'stop', 'ensure']).optional().describe('Default restart.'),
    },
    annotations: MUTATES,
  },
  (args) => call('server.resource', args),
);

server.registerTool(
  'list_resources',
  {
    title: 'List resources',
    description: 'All resources with their state and version. Filter by substring to check whether something started cleanly.',
    inputSchema: { filter: z.string().optional().describe('Case-sensitive substring, e.g. "sd-".') },
    annotations: READ_ONLY,
  },
  (args) => call('server.resources', args),
);

server.registerTool(
  'run_command',
  {
    title: 'Run a server console command',
    description:
      'Execute a server console command. Over rcon (the default whenever FIVEM_RCON_PASSWORD is set) the command runs as system.console on the game port, needs no sd-mcp, and everything it prints comes back in the reply. Over the bridge nothing is returned and the output has to be read with `logs`. `auto` uses rcon when configured and falls back to the bridge if the game port does not answer.',
    inputSchema: {
      command: z.string(),
      transport: z.enum(['auto', 'rcon', 'bridge']).optional().describe('Default auto.'),
    },
    annotations: MUTATES,
  },
  async ({ command, transport = 'auto' }) => {
    const viaRcon = transport === 'rcon' || (transport === 'auto' && Boolean(config.rconPassword));
    let rconNote = '';

    if (viaRcon) {
      try {
        const output = await oob().rcon(config.rconPassword, command);
        const body = output.replace(/\s+$/, '');
        return text(`[via rcon ${oob().address}] ${command}\n${body || '(printed nothing)'}`);
      } catch (error) {
        if (transport === 'rcon') return fail(error.message);
        // auto: rcon is a bonus, not a gate - the bridge gets its turn, and the
        // reason rcon did not work is reported so it can be fixed.
        rconNote = `rcon unavailable (${error instanceof RconError ? error.message : `no reply from ${oob().address}`}); `;
      }
    }

    const result = await call('server.command', { command });
    if (!result.isError) result.content[0].text = `[${rconNote}via bridge; output goes to the server log - read it with logs]\n${result.content[0].text}`;
    return result;
  },
);

// -----------------------------------------------------------------------------
// Logs
// -----------------------------------------------------------------------------

server.registerTool(
  'logs',
  {
    title: 'Read consoles',
    description:
      'Read the server console and/or the client F8 console. By default returns only output that is new since the last read, so it stays cheap to call after every change. Set only_errors to cut straight to failures.',
    inputSchema: {
      source: z.enum(['server', 'client', 'both']).optional().describe('Default both.'),
      mode: z
        .enum(['new', 'tail'])
        .optional()
        .describe('new: only output since the last read (default). tail: the last N lines regardless.'),
      lines: z.number().int().min(1).max(2000).optional().describe('Line count for tail mode. Default 200.'),
      only_errors: z.boolean().optional().describe('Keep only errors and their stack frames.'),
      include_warnings: z.boolean().optional().describe('With only_errors, also keep warnings.'),
      filter: z.string().optional().describe('Case-insensitive substring, e.g. a resource name.'),
    },
    annotations: READ_ONLY,
  },
  async ({ source = 'both', mode, lines, only_errors, include_warnings, filter }) => {
    const channels = source === 'both' ? ['server', 'client'] : [source];
    const options = { mode, lines, onlyErrors: only_errors, includeWarnings: include_warnings, filter };
    const sections = [];

    for (const channel of channels) {
      try {
        const result = await readLog(channel, options);
        const header = `===== ${result.label} (${result.file}) =====`;
        const meta = [];

        if (result.note) meta.push(`note: ${result.note}`);
        if (result.truncated) meta.push('note: output truncated, showing the most recent lines');

        sections.push(
          [
            header,
            ...meta,
            result.text.length > 0 ? result.text : '(nothing new)',
          ].join('\n'),
        );
      } catch (error) {
        // One unreadable channel must not hide the other - a missing client log
        // just means the game is not running, which is normal and worth saying.
        sections.push(`===== ${channel} =====\nunavailable: ${error.message}`);
      }
    }

    return text(sections.join('\n\n'));
  },
);

server.registerTool(
  'mark_logs_read',
  {
    title: 'Skip past existing log output',
    description:
      'Move the log cursors to the end without returning anything. Call before an action so the next `logs` read contains only what that action produced.',
    inputSchema: { source: z.enum(['server', 'client', 'both']).optional().describe('Default both.') },
    annotations: READ_ONLY,
  },
  async ({ source = 'both' }) => {
    const channels = source === 'both' ? ['server', 'client'] : [source];
    const results = [];

    for (const channel of channels) {
      try {
        const marked = await markLogRead(channel);
        results.push(`${channel}: cursor at ${marked.offset} in ${marked.file}`);
      } catch (error) {
        results.push(`${channel}: unavailable (${error.message})`);
      }
    }

    return text(results.join('\n'));
  },
);

// -----------------------------------------------------------------------------
// Long-running work
//
// Every tool above answers inside one dispatch deadline. Anything that plays
// out over time - walking, driving, fighting - hands back a jobId instead and
// is collected with job_poll, so the socket is never held open across it.
// -----------------------------------------------------------------------------

server.registerTool(
  'exec_async',
  {
    title: 'Client Lua without a deadline',
    description:
      'Run a Lua chunk on the game client with no response deadline, returning a jobId immediately. Use this instead of client_lua whenever the chunk needs to Wait() for more than about ten seconds - long sequences, multi-step routines, anything that watches the world change. Collect the result with job_poll.',
    inputSchema: {
      code: z.string().describe('Lua source, run on the client. `return x` sends a value back; print() is captured.'),
      label: z.string().optional().describe('Short name shown in job_list, e.g. "dumpster run".'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  ({ code, label, target }) => call('client.exec_async', { code, label, target }),
);

server.registerTool(
  'job_poll',
  {
    title: 'Collect an async job',
    description:
      'Read the status of a job started by exec_async, goto or player_attack. While running it reports live progress; once finished it carries the return value, any error, and captured print output.',
    inputSchema: {
      jobId: z.string().describe('Job id returned by exec_async / goto / player_attack.'),
      forget: z.boolean().optional().describe('Drop the job after reading it. Default false.'),
      target: TARGET,
    },
    annotations: READ_ONLY,
  },
  ({ jobId, forget, target }) => call('client.job_poll', { jobId, forget, target }),
);

server.registerTool(
  'job_list',
  {
    title: 'List async jobs',
    description: 'Every job this session, running and finished, with live progress. Use to find a jobId you lost.',
    inputSchema: { target: TARGET },
    annotations: READ_ONLY,
  },
  ({ target }) => call('client.job_list', { target }),
);

server.registerTool(
  'wait_for',
  {
    title: 'Wait for a condition',
    description:
      'Poll a Lua chunk on the client until it returns something truthy, then return that value. The fix for async false negatives: menus open, peds arrive and resources respond a beat after the call that triggered them, so checking once immediately afterwards reads a false negative. For waits longer than ~12s use exec_async instead.',
    inputSchema: {
      code: z.string().describe('Lua that returns truthy when the condition holds, e.g. `return exports["sd-phone"]:isOpen()`.'),
      timeoutMs: z.number().int().min(100).max(12000).optional().describe('Give up after this long. Default 10000, hard capped at 12000 by the dispatch deadline.'),
      intervalMs: z.number().int().min(50).max(5000).optional().describe('Poll interval. Default 200.'),
      target: TARGET,
    },
    annotations: READ_ONLY,
  },
  ({ code, timeoutMs, intervalMs, target }) => call('client.wait_for', { code, timeoutMs, intervalMs, target }),
);

server.registerTool(
  'goto',
  {
    title: 'Walk or drive somewhere',
    description:
      "Move the player to coordinates using the game's own pathfinding, on foot or driving, and report arrival. Async - returns a jobId, poll it with job_poll. Detects being wedged on geometry rather than burning the whole timeout.",
    inputSchema: {
      x: z.number(),
      y: z.number(),
      z: z.number().optional().describe("Omit to use the ped's current height, which is usually right on foot."),
      mode: z.enum(['walk', 'run', 'sprint', 'drive']).optional().describe('Default run. drive requires the player to already be in the driver seat.'),
      radius: z.number().optional().describe('How close counts as arrived. Default 2m on foot, 25m driving.'),
      speed: z.number().optional().describe('Drive mode only, m/s. Default 20.'),
      timeoutMs: z.number().int().optional().describe('Default 90000.'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  ({ x, y, z, mode, radius, speed, timeoutMs, target }) =>
    call('client.goto_coord', { x, y, z, mode, radius, speed, timeoutMs, target }),
);

// -----------------------------------------------------------------------------
// World
// -----------------------------------------------------------------------------

server.registerTool(
  'find_entities',
  {
    title: 'Scan the world',
    description:
      'Find objects, peds or vehicles near a point, optionally filtered by model name, sorted nearest first with coords and network ids. This is how you locate the props a resource targets - dumpsters, bins, tents, shop peds - without knowing where they are in advance.',
    inputSchema: {
      kind: z.enum(['object', 'ped', 'vehicle']).optional().describe('Default object.'),
      models: z.array(z.string()).optional().describe('Model names to keep, e.g. ["prop_dumpster_01a"]. Omit for everything in range.'),
      radius: z.number().optional().describe('Default 100.'),
      limit: z.number().int().min(1).max(200).optional().describe('Default 25.'),
      x: z.number().optional().describe('Scan around this point instead of the player.'),
      y: z.number().optional(),
      z: z.number().optional(),
      target: TARGET,
    },
    annotations: READ_ONLY,
  },
  ({ kind, models, radius, limit, x, y, z, target }) =>
    call('client.find_entities', { kind, models, radius, limit, x, y, z, target }),
);

server.registerTool(
  'spawn_ped',
  {
    title: 'Spawn a ped',
    description:
      'Create a ped near the player, optionally armed and hostile. Use it to reproduce a random ambush on demand instead of repeating an action twenty times waiting for a percentage chance to land.',
    inputSchema: {
      model: z.string().describe('Ped model, e.g. "a_m_m_tramp_01".'),
      hostile: z.boolean().optional().describe('Attack the player immediately. Default false.'),
      weapon: z.string().optional().describe('Weapon name to arm it with, e.g. "WEAPON_KNIFE".'),
      distance: z.number().optional().describe('Metres in front of the player. Default 4.'),
      health: z.number().int().optional(),
      armour: z.number().int().optional(),
      accuracy: z.number().int().min(0).max(100).optional().describe('Default 40.'),
      x: z.number().optional(),
      y: z.number().optional(),
      z: z.number().optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('client.spawn_ped', args),
);

server.registerTool(
  'player_attack',
  {
    title: 'Fight',
    description:
      'Make the player ped fight - a specific entity, or every hostile ped in range if none is named. Async: returns a jobId and reports kills, damage taken and whether the player went down. Poll with job_poll.',
    inputSchema: {
      netId: z.number().int().optional().describe('Target network id.'),
      entity: z.number().int().optional().describe('Target local entity handle, as returned by find_entities.'),
      radius: z.number().optional().describe('With no explicit target, engage every ped within this range. Default 25.'),
      weapon: z.string().optional().describe('Equip this weapon first, e.g. "WEAPON_BAT".'),
      timeoutMs: z.number().int().optional().describe('Default 45000.'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('client.player_attack', args),
);

server.registerTool(
  'delete_entity',
  {
    title: 'Delete an entity',
    description: 'Remove any entity by network id or local handle - peds and props, not just vehicles. Cleanup after a test.',
    inputSchema: {
      netId: z.number().int().optional(),
      entity: z.number().int().optional(),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('client.delete_entity', args),
);

// -----------------------------------------------------------------------------
// Interface and callbacks
// -----------------------------------------------------------------------------

server.registerTool(
  'nui_state',
  {
    title: 'Interface state',
    description:
      'Whether NUI has focus, the cursor is up, HUD or radar are hidden, and whether the player has control. Screenshots cannot see the NUI layer at all, so this is the only way to assert that a menu actually opened.',
    inputSchema: { target: TARGET },
    annotations: READ_ONLY,
  },
  ({ target }) => call('client.nui_state', { target }),
);

server.registerTool(
  'ox_callback',
  {
    title: 'Invoke an ox_lib callback',
    description:
      "Call any ox_lib server callback (lib.callback.register) as the player, with a real source. This reaches the guts of most Qbox/ox resources directly - loot rolls, availability checks, shop transactions - without walking to a target zone or passing a minigame. Find names by grepping for lib.callback.register.",
    inputSchema: {
      name: z.string().describe("Callback name, e.g. 'sd-dumpster:server:searchDumpster'."),
      args: z.array(z.any()).optional().describe('Positional arguments, in order.'),
      timeoutMs: z.number().int().min(100).max(12000).optional().describe('Default 8000.'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  (args) => call('client.ox_callback', args),
);

// -----------------------------------------------------------------------------
// Event spying
// -----------------------------------------------------------------------------

server.registerTool(
  'watch_events',
  {
    title: 'Watch events',
    description:
      'Start recording every firing of the named client events, with their arguments and timestamps. Turns "did this resource actually emit what it claims" into an assertion. Registers them as net events too, so server-to-client traffic is caught as well.',
    inputSchema: {
      names: z.array(z.string()).min(1).describe('Event names to watch.'),
      target: TARGET,
    },
    annotations: MUTATES,
  },
  ({ names, target }) => call('client.watch_events', { names, target }),
);

server.registerTool(
  'watch_poll',
  {
    title: 'Read watched events',
    description: 'Every recorded firing of the watched events, with arguments. Set drain to clear the log as you read it.',
    inputSchema: {
      name: z.string().optional().describe('Only this event. Omit for all of them.'),
      drain: z.boolean().optional().describe('Clear the recorded firings after reading. Default false.'),
      target: TARGET,
    },
    annotations: READ_ONLY,
  },
  ({ name, drain, target }) => call('client.watch_poll', { name, drain, target }),
);

server.registerTool(
  'watch_clear',
  {
    title: 'Stop watching events',
    description: 'Remove every event watcher and discard what they recorded.',
    inputSchema: { target: TARGET },
    annotations: MUTATES,
  },
  ({ target }) => call('client.watch_clear', { target }),
);

}
