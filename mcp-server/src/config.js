import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Every value is overridable by env so the same server can point at a second
 * box or a different txData profile, but the defaults are the live setup - the
 * common case should need no configuration at all.
 */
const DEFAULT_BASE = 'C:\\txData\\Qbox_6CE7D0.base';

/**
 * The txAdmin *profile* directory, which is not the server data directory.
 *
 * This box runs FXServer under txAdmin, and txAdmin captures the child's stdout
 * and writes it to `<profile>/logs/fxserver.log`. The `cfx-server-*.log` files
 * under the data directory are left over from a direct launch and stop being
 * written the moment txAdmin takes over - reading them looks like a healthy,
 * silent server forever.
 */
const DEFAULT_TXADMIN_PROFILE = 'C:\\txData\\default';

export const config = {
  /** Root of the sd-mcp HTTP handler. FiveM serves resource handlers at /<resource>. */
  rpcUrl: process.env.FIVEM_MCP_URL ?? 'http://127.0.0.1:30120/sd-mcp',

  /** Must match the sd_mcp_token convar on the server. */
  token: process.env.FIVEM_MCP_TOKEN ?? 'sd-mcp-dev',

  /** Where the live server console is written. See DEFAULT_TXADMIN_PROFILE. */
  serverLogDir: process.env.FIVEM_SERVER_LOG_DIR ?? path.join(DEFAULT_TXADMIN_PROFILE, 'logs'),

  /**
   * Filename prefix for the server console log. `fxserver` under txAdmin
   * (fxserver.log plus rotated fxserver_<date>_N.log), `cfx-server-` when
   * FXServer is launched directly. Newest matching file wins either way.
   */
  serverLogPrefix: process.env.FIVEM_SERVER_LOG_PREFIX ?? 'fxserver',

  /** Where the game client writes CitizenFX_log_*.log - this is the F8 console. */
  clientLogDir:
    process.env.FIVEM_CLIENT_LOG_DIR ??
    path.join(os.homedir(), 'AppData', 'Local', 'FiveM', 'FiveM.app', 'logs'),

  /**
   * Which game client the client-side reads should mean: `bot`, `human`, or
   * `newest`.
   *
   * Both instances run out of one installation and write into the same `logs`
   * directory - FiveM partitions caches per instance (`server-cache-priv-cl2`)
   * but not logs, and there is no `logs-cl2`. So "the newest log file" flips
   * between the two clients while both are running, which is worse than an
   * error: it silently attributes the human's F8 output to the bot.
   *
   * `bot` is the default because that is the client automation drives.
   */
  clientInstance: process.env.FIVEM_CLIENT_INSTANCE ?? 'bot',

  /** Resources root, used to resolve resource names to paths. */
  resourcesDir: process.env.FIVEM_RESOURCES_DIR ?? path.join(DEFAULT_BASE, 'resources'),

  /**
   * FiveM's CEF remote debugging endpoint - the game's, not the server's.
   *
   * Every resource's NUI is an iframe inside the one page this exposes, which
   * makes it the only way to read or click an interface rather than photograph
   * it. The port is fixed by the client build.
   */
  nuiDebugUrl: process.env.FIVEM_NUI_DEBUG_URL ?? 'http://127.0.0.1:13172',

  /**
   * Client-side ops can legitimately take a while (model streaming, ground
   * probing on a teleport), so this sits above the server's own 15s ceiling -
   * we want the server's specific timeout message, not a generic abort.
   */
  requestTimeoutMs: Number(process.env.FIVEM_MCP_TIMEOUT ?? 20000),

  /** Hard cap on characters returned from a single log read. */
  maxLogChars: Number(process.env.FIVEM_MCP_MAX_LOG_CHARS ?? 20000),

  /**
   * The game port, for the out-of-band UDP protocol (`getinfo`, `rcon`).
   *
   * sd-mcp's HTTP handler is served by the same listener as the game port, so
   * by default this is simply the host and port of the bridge URL. It is what
   * keeps `health`, `server_info` and `run_command` working while sd-mcp is
   * stopped, restarting, or not yet ensured.
   */
  rconAddress: process.env.FIVEM_RCON_ADDRESS ?? gamePortOf(process.env.FIVEM_MCP_URL ?? 'http://127.0.0.1:30120/sd-mcp'),

  /**
   * Matches `rcon_password` in server.cfg. Without it rcon is off and the
   * bridge is the only route. When the env var is unset the password is read
   * from the server.cfg next to the resources directory, so the common case -
   * this MCP and the server on one box - needs no configuration.
   */
  rconPassword:
    process.env.FIVEM_RCON_PASSWORD ??
    readRconPasswordFromCfg(
      process.env.FIVEM_SERVER_CFG ?? path.join(process.env.FIVEM_RESOURCES_DIR ?? path.join(DEFAULT_BASE, 'resources'), '..', 'server.cfg'),
    ),

  rconPasswordSource: process.env.FIVEM_RCON_PASSWORD ? 'FIVEM_RCON_PASSWORD' : 'server.cfg',

  /** How long to wait for a UDP reply from the game port. */
  oobTimeoutMs: Number(process.env.FIVEM_OOB_TIMEOUT_MS ?? 3000),

  /**
   * The game client's console socket (devcon): the live F8 console as a
   * stream, and a way to type `connect` / `quit` into it. Legacy clients only.
   * A normal client listens on 29200, a `-cl2` second instance on 29300, so
   * the port follows `clientInstance` unless pinned with FIVEM_DEVCON_PORT.
   */
  devconHost: process.env.FIVEM_DEVCON_HOST ?? '127.0.0.1',
  devconPorts: devconPortsFor(process.env.FIVEM_DEVCON_PORT, process.env.FIVEM_CLIENT_INSTANCE ?? 'bot'),

  /** Console lines kept in memory for `client_console`. */
  consoleCapacity: Number(process.env.FIVEM_CONSOLE_CAPACITY ?? 5000),

  /** A client command's output is "done" after this much silence. */
  consoleQuietMs: Number(process.env.FIVEM_CONSOLE_QUIET_MS ?? 400),

  /** Upper bound on waiting for a client command's output. */
  consoleCommandTimeoutMs: Number(process.env.FIVEM_CONSOLE_COMMAND_TIMEOUT_MS ?? 5000),
};

/** The value of `rcon_password` in a server.cfg, or '' when unset, empty or unreadable. */
export function readRconPasswordFromCfg(file) {
  let contents;

  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }

  let password = '';

  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    const match = line.match(/^(?:sets?\s+)?rcon_password\s+(?:"([^"]*)"|(\S+))/);
    if (match) password = match[1] ?? match[2] ?? '';
  }

  return password;
}

function gamePortOf(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || 30120}`;
  } catch {
    return '127.0.0.1:30120';
  }
}

function devconPortsFor(pinned, instance) {
  if (pinned) return [Number(pinned)];
  if (instance === 'bot') return [29300];
  if (instance === 'human') return [29200];
  return [29200, 29300];
}
