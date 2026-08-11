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
};
