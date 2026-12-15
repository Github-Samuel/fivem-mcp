import { z } from 'zod';

import { config } from '../config.js';
import { READ_ONLY, MUTATES, call, text, fail } from '../helpers.js';
import { ensureDaemon, sandbox } from '../sandbox/client.js';

/**
 * The sandbox client: a hidden second FiveM client Claude runs on its own
 * while the owner plays. See SANDBOX.md.
 *
 * Driving it never uses Windows input. Controls, camera, movement and commands
 * go through natives in the bot's own game via the bridge; the picture comes
 * from PrintWindow on its off-screen window.
 */

const BLANK_SHARE = 0.98;

function summary(status) {
  const lines = [`phase: ${status.phase}${status.server ? ` (${status.server})` : ''}${status.uptimeS ? `, up ${status.uptimeS}s` : ''}`];

  if (status.memory) lines.push(`PC memory: ${status.memory.availGB} GB available, ${status.memory.headroomGB} GB commit headroom`);
  if (status.jobCapGB) lines.push(`bot commit cap: ${status.jobCapGB.toFixed(1)} GB`);

  const heavy = status.processes?.filter((p) => p.commitGB > 0.2) ?? [];
  for (const p of heavy) lines.push(`  ${p.name} ${p.pid}: commit ${p.commitGB} GB, working set ${p.workingSetGB} GB${p.inJob ? '' : ' (not in job)'}`);

  if (status.window) lines.push(`window: ${status.window.width}x${status.window.height}, ${windowState(status)}`);
  if (status.focus?.steals) lines.push(`focus: bot took the foreground ${status.focus.steals}x, handed back ${status.focus.restored}x`);
  if (status.gpu?.mode) lines.push(`gpu: ${status.gpu.mode}${Object.keys(status.gpuPriority ?? {}).length ? ', scheduling below normal' : ''}${status.cpuCapPercent ? `, cpu capped at ${status.cpuCapPercent}%` : ''}`);
  if (status.settingsLocked?.length) lines.push(`owner's settings locked read-only: ${status.settingsLocked.map((f) => f.split(/[\\/]/).pop()).join(', ')}`);
  if (status.lastExit?.restored?.length) lines.push(`settings put back after the bot changed them: ${status.lastExit.restored.join(', ')}`);
  if (Object.keys(status.jobFailures ?? {}).length) lines.push(`job failures: ${JSON.stringify(status.jobFailures)}`);
  for (const warning of status.warnings ?? []) lines.push(`warning: ${warning}`);
  if (status.lastExit) lines.push(`last exit: ${status.lastExit.reason} at ${status.lastExit.at} after ${status.lastExit.uptimeS}s`);

  return lines.join('\n');
}

function windowState({ window, peeking }) {
  if (peeking) return 'peeking on the right edge';
  if (window.faded) return 'faded out (invisible, click-through) because it would not stay off screen';
  return window.onScreen ? 'ON SCREEN' : 'hidden off-screen';
}

async function guarded(action) {
  try {
    await ensureDaemon();
    return await action();
  } catch (error) {
    return fail(error.message);
  }
}

/** Lua long-bracket string, so any command text survives without escaping. */
export function luaString(value) {
  let level = '';
  while (value.includes(`]${level}]`)) level += '=';
  return `[${level}[${value}]${level}]`;
}

/** The Lua chunk for one control action, run in the bot's client. */
export function controlChunk(action) {
  switch (action.action) {
    case 'press':
      return [
        `local control, ms = ${action.control | 0}, ${Math.max(16, action.ms ?? 100) | 0}`,
        'CreateThread(function()',
        '  local stopAt = GetGameTimer() + ms',
        '  while GetGameTimer() < stopAt do',
        `    SetControlValueNextFrame(0, control, ${Number(action.value ?? 1).toFixed(3)})`,
        '    Wait(0)',
        '  end',
        'end)',
        'return ("holding control %d for %d ms"):format(control, ms)',
      ].join('\n');
    case 'look':
      return [
        `SetGameplayCamRelativeHeading(${Number(action.heading ?? 0).toFixed(2)})`,
        `SetGameplayCamRelativePitch(${Number(action.pitch ?? 0).toFixed(2)}, 1.0)`,
        'return "camera turned"',
      ].join('\n');
    case 'walk':
      return [
        'local ped = PlayerPedId()',
        `TaskFollowNavMeshToCoord(ped, ${Number(action.x).toFixed(2)}, ${Number(action.y).toFixed(2)}, ${Number(action.z).toFixed(2)}, ${Number(action.speed ?? 1).toFixed(2)}, -1, 0.5, false, 0.0)`,
        'local c = GetEntityCoords(ped)',
        'return ("walking from %.1f, %.1f, %.1f"):format(c.x, c.y, c.z)',
      ].join('\n');
    case 'halt':
      return 'ClearPedTasks(PlayerPedId())\nreturn "tasks cleared"';
    case 'command':
      return `ExecuteCommand(${luaString(action.command)})\nreturn "ran the command"`;
    default:
      throw new Error(`unknown action ${action.action}`);
  }
}

export function registerSandbox(server) {
  server.registerTool(
    'sandbox_start',
    {
      title: 'Start the hidden sandbox client',
      description:
        "Start Claude's own FiveM client (the -cl2 bot) hidden off every monitor, in a memory- and CPU-capped job at below-normal CPU and GPU priority, and connected to this server. The owner's shared GTA/FiveM settings files are read-only while it runs. It never takes focus or input, so the owner can keep playing. Refuses when the PC is short of memory, and the daemon kills it (only it) when the owner's game needs the memory. Loading takes a few minutes: poll sandbox_status until phase is running, then bot_ready.",
      inputSchema: {
        server: z.string().optional().describe(`host:port to join. Default: this MCP's server (${config.rconAddress}).`),
        gpu: z.enum(['dgpu', 'igpu', 'default']).optional().describe('Which GPU the bot renders on. Default dgpu (CPU-capped, low GPU priority). igpu costs system RAM and resets the shared display settings.'),
      },
      annotations: MUTATES,
    },
    async ({ server: target, gpu }) =>
      guarded(async () => {
        const result = await sandbox.start({ server: target ?? config.rconAddress, gpu });
        if (!result.ok) return fail(`not started: ${result.reason}`);
        return text(`started.\n${summary(result.status)}`);
      }),
  );

  server.registerTool(
    'sandbox_stop',
    {
      title: 'Stop the sandbox client',
      description: 'Close the hidden sandbox client. Never touches the owner\'s own client.',
      inputSchema: {},
      annotations: MUTATES,
    },
    async () =>
      guarded(async () => {
        const result = await sandbox.stop();
        return text(result.stopped ? 'stopped' : 'it was not running');
      }),
  );

  server.registerTool(
    'sandbox_status',
    {
      title: 'Sandbox client status',
      description: 'Phase (idle, launching, loading, running), memory of the PC and of the bot, whether its window is hidden, focus steals, warnings and why it last exited.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => guarded(async () => text(summary(await sandbox.status()))),
  );

  server.registerTool(
    'sandbox_view',
    {
      title: 'See what the sandbox client shows',
      description:
        "Photograph the sandbox client's window, world and NUI together, while it stays hidden. Use this to check a script's interface and placement without the owner's screen. A black frame means the window drew nothing, not that the scene is dark.",
      inputSchema: {
        maxWidth: z.number().int().min(320).max(1920).optional().describe('Default 1280.'),
      },
      annotations: READ_ONLY,
    },
    async ({ maxWidth }) =>
      guarded(async () => {
        const shot = await sandbox.frame(maxWidth ?? 1280);
        const note = shot.black >= BLANK_SHARE ? `\nWARNING: ${(shot.black * 100).toFixed(0)}% black - the window drew nothing.` : '';
        return {
          content: [
            { type: 'image', data: shot.bytes.toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: `${shot.size}${note}` },
          ],
        };
      }),
  );

  server.registerTool(
    'sandbox_peek',
    {
      title: "Show or hide the sandbox client on the owner's screen",
      description: "Move the sandbox client onto the right edge of the owner's desktop (without focusing it) so they can watch, or back off-screen. Only on the owner's request.",
      inputSchema: { on: z.boolean() },
      annotations: MUTATES,
    },
    async ({ on }) => guarded(async () => text((await sandbox.peek(on)).peeking ? 'showing on the right edge' : 'hidden again')),
  );

  server.registerTool(
    'sandbox_control',
    {
      title: 'Drive the sandbox client without input',
      description:
        "Act in the sandbox client through natives, never Windows input: press or hold a control (by control id, e.g. 38 = E / INPUT_PICKUP, 22 = jump, 21 = sprint, 32 = W), turn the camera, walk to a point on the navmesh, stop, or run a client command (key mappings are commands: '+name'). For NUI clicks use the nui tools; for anything else use client_lua with the bot as target.",
      inputSchema: {
        action: z.enum(['press', 'look', 'walk', 'halt', 'command']),
        control: z.number().int().min(0).max(400).optional().describe('press: control id'),
        ms: z.number().int().min(16).max(30000).optional().describe('press: how long to hold. Default 100.'),
        value: z.number().min(-1).max(1).optional().describe('press: control value, e.g. -1..1 for an axis. Default 1.'),
        heading: z.number().optional().describe('look: relative heading in degrees'),
        pitch: z.number().optional().describe('look: relative pitch in degrees'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        speed: z.number().min(0.5).max(3).optional().describe('walk: 1 walk, 2 run, 3 sprint'),
        command: z.string().max(200).optional().describe('command: the client command to run'),
      },
      annotations: MUTATES,
    },
    async (args) => {
      if (args.action === 'press' && args.control === undefined) return fail('press needs a control id');
      if (args.action === 'walk' && [args.x, args.y, args.z].some((v) => v === undefined)) return fail('walk needs x, y and z');
      if (args.action === 'command' && !args.command) return fail('command needs the command text');
      return call('client.eval', { code: controlChunk(args), target: 'bot' });
    },
  );
}
