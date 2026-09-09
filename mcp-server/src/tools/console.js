import { z } from 'zod';

import { config } from '../config.js';
import { READ_ONLY, MUTATES, text, fail } from '../helpers.js';
import { oob, devcon } from '../transports.js';
import { launchGame, killGame, waitForExit, listGameProcesses, devconPortFor } from '../launcher.js';

/**
 * The server's game port and the client's console socket - the two things
 * that work with nothing installed, and the tools that start and stop the
 * game itself.
 */

const INSTANCE = z
  .enum(['bot', 'human'])
  .optional()
  .describe(`Which game client. Default ${config.clientInstance === 'human' ? 'human' : 'bot'} (FIVEM_CLIENT_INSTANCE).`);

function defaultInstance(instance) {
  return instance ?? (config.clientInstance === 'human' ? 'human' : 'bot');
}

export function formatConsoleLine(line) {
  return `seq ${line.seq}  [${line.channel}] ${line.message}`;
}

export function registerConsole(server) {
  server.registerTool(
    'server_info',
    {
      title: 'Server info over the game port',
      description:
        'Ask the FXServer who it is with a `getinfo` datagram on the game port: hostname, player count, max clients, game build. Needs no sd-mcp, no password, and works the moment the server is listening - use it to tell "server down" from "resource not started".',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const info = await oob().getInfo();

        return text(
          [
            `hostname: ${info.hostname}`,
            `players:  ${info.clients}/${info.maxClients}`,
            `build:    ${info.build} (sv_infoVersion)`,
            `protocol: ${info.protocol}`,
            `address:  ${oob().address} (getinfo, UDP)`,
          ].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'client_command',
    {
      title: 'Type into the client F8 console',
      description:
        "Run a command in the game client's own console over its devcon socket, as if typed into F8 - `connect host:port`, `disconnect`, `quit`, `cl_drawfps 1`, and anything `client_console commands` lists. Returns the lines the console printed in response. This reaches the client's console context, not chat: a RegisterCommand from a resource is not here (use `interact` action command, or `run_command` on the server). Legacy client only.",
      inputSchema: {
        command: z.string().describe('Console command text, e.g. "connect 127.0.0.1:30120".'),
        timeoutMs: z.number().int().min(100).max(60000).optional().describe('Max wait for output. Default 5000.'),
        quietMs: z.number().int().min(50).max(10000).optional().describe('Output is done after this much silence. Default 400.'),
      },
      annotations: MUTATES,
    },
    async ({ command, timeoutMs, quietMs }) => {
      try {
        const result = await devcon().command(command, { timeoutMs, quietMs });
        const lines = result.lines.map(formatConsoleLine);

        return text(
          [`sent: ${command}`, lines.length ? `printed ${lines.length} line(s):` : 'printed nothing (the console was quiet)', ...lines].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'client_console',
    {
      title: 'Live client F8 console',
      description:
        'The game client\'s console as a live stream over its devcon socket, with sequence numbers - unlike `logs`, which reads the CitizenFX_log file the client flushes late. Actions: `read` recent lines (page with afterSeq, filter by channel/contains/pattern), `wait` block until a regex matches (the assertion primitive: "did my resource print X?"; up to 60s per call, loop for longer), `commands` list the console commands the client announced (the client sends its full list only to the first connection after it starts; later connections see only commands registered since), `status` connection state and which process is on the other end. Legacy client only; Enhanced removed the socket.',
      inputSchema: {
        action: z.enum(['read', 'wait', 'commands', 'status']).optional().describe('Default read.'),
        afterSeq: z.number().int().min(0).optional().describe('Only lines after this seq, for paging. Each line reports its seq.'),
        limit: z.number().int().min(1).max(2000).optional().describe('Newest N lines. Default 200 for read.'),
        channel: z.string().optional().describe('Exact channel name, e.g. "script:my-res".'),
        contains: z.string().optional().describe('Case-insensitive substring.'),
        pattern: z.string().optional().describe('Regex against "channel: message". Required for wait.'),
        timeoutMs: z.number().int().min(100).max(60000).optional().describe('For wait. Default 10000, max 60000 - loop for longer.'),
      },
      annotations: READ_ONLY,
    },
    async ({ action = 'read', afterSeq, limit, channel, contains, pattern, timeoutMs }) => {
      try {
        const client = devcon();

        if (action === 'status') {
          const status = await client.status();
          return text(
            status.connected
              ? [
                  `client console: connected on ${status.host}:${status.port}`,
                  `process:        ${status.commandLine}`,
                  `channels:       ${status.channels.length}`,
                  `commands:       ${status.commands}`,
                  `buffered lines: ${status.lines} (latest seq ${status.latestSeq})`,
                ].join('\n')
              : `client console: disconnected\n${status.error}`,
          );
        }

        if (action === 'commands') {
          await client.ensureConnected();
          const commands = client.commands();
          return text(`${commands.length} console command(s):\n${commands.join('\n')}`);
        }

        if (action === 'wait') {
          if (!pattern) return fail('wait needs a pattern.');
          await client.ensureConnected();
          const line = await client.ring.waitFor(pattern, { timeoutMs: timeoutMs ?? 10000, afterSeq });
          return text(`matched /${pattern}/:\n${formatConsoleLine(line)}`);
        }

        await client.ensureConnected();
        const lines = client.ring.read({ afterSeq, limit: limit ?? 200, channel, contains, pattern });
        const head = `${lines.length} line(s), latest seq ${client.ring.latestSeq}${afterSeq ? ` (after ${afterSeq})` : ''}`;

        return text([head, ...lines.map(formatConsoleLine)].join('\n'));
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'launch_game',
    {
      title: 'Start the game client',
      description:
        'Start FiveM and connect it to a server. `instance: bot` starts the -cl2 second instance the automation drives (with sd_mcp_bot set so sd-mcp recognises it); `human` starts a normal client. Refuses if that instance is already running. Loading takes a while: follow with `client_console wait` for a join line, or `players` / `state` from the bridge.',
      inputSchema: {
        server: z.string().optional().describe(`host:port to connect to. Default ${config.rconAddress}. Empty string launches to the main menu.`),
        instance: INSTANCE,
      },
      annotations: MUTATES,
    },
    async ({ server: target, instance }) => {
      try {
        const chosen = defaultInstance(instance);
        const result = await launchGame({ server: target === undefined ? config.rconAddress : target || undefined, instance: chosen });

        if (!result.launched) return text(`not launched: ${result.reason}`);

        const others = (await listGameProcesses()).filter((p) => p.instance !== chosen);
        const note =
          chosen === 'bot' && others.length
            ? '\nnote: a human client is also running; only one client can own the CDP port 13172, so the nui_* tools may be pointed at it rather than the bot.'
            : '';

        return text(
          `launched ${chosen} client: ${result.exe} ${result.args.join(' ')} (pid ${result.pid})\nconsole socket will be 127.0.0.1:${result.devconPort} once the game is up.${note}`,
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'quit_game',
    {
      title: 'Close the game client',
      description:
        'Quit a game client. Graceful by default: `quit` is typed into its console over devcon and the process is watched until it exits. `force` kills the process tree instead, which is what to reach for when the client is hung or has no console socket.',
      inputSchema: {
        instance: INSTANCE,
        force: z.boolean().optional().describe('Kill the process tree. Default false.'),
      },
      annotations: { ...MUTATES, destructiveHint: true },
    },
    async ({ instance, force }) => {
      try {
        const chosen = defaultInstance(instance);
        const running = (await listGameProcesses()).filter((p) => p.instance === chosen);
        if (!running.length) return text(`no ${chosen} client is running.`);

        if (!force) {
          const port = devconPortFor(chosen);
          const client = config.devconPorts.includes(port) ? devcon() : null;

          if (client) {
            try {
              await client.command('quit', { timeoutMs: 1500, quietMs: 300 });
              if (await waitForExit(chosen, 15000)) return text(`${chosen} client quit cleanly.`);
            } catch (error) {
              // fall through to the kill, saying why
              const killed = await killGame(chosen);
              return text(`console quit failed (${error.message}); killed ${killed.killed.length} process(es) instead.`);
            }
          }
        }

        const killed = await killGame(chosen);
        return text(`killed ${killed.killed.length} ${chosen} process(es): ${killed.killed.map((p) => `${p.name} (${p.pid})`).join(', ')}`);
      } catch (error) {
        return fail(error.message);
      }
    },
  );
}
