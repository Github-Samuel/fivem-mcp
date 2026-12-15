import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { registerCore } from './tools/core.js';
import { registerData } from './tools/data.js';
import { registerWorld } from './tools/world.js';
import { registerEntities } from './tools/entities.js';
import { registerCode } from './tools/code.js';
import { registerDesktop } from './tools/desktop.js';
import { registerNui } from './tools/nui.js';
import { registerQuality } from './tools/quality.js';
import { registerBuild } from './tools/build.js';
import { registerConsole } from './tools/console.js';
import { registerSandbox } from './tools/sandbox.js';
import { registerPrompts } from './prompts.js';

export const VERSION = '2.1.0';

/**
 * MCP server for driving a live FiveM server and game client.
 *
 * Tools are grouped by what they need to exist, because that is what decides
 * whether a call can work at all right now:
 *
 *   core      - the bridge; most need a connected game client
 *   data      - the server only, so these work with nobody online
 *   world     - the game world, through a connected client
 *   entities  - vehicles, peds, weapons, and acting as the player
 *   code      - the source tree on disk; needs neither server nor client
 *   desktop   - the Windows game window; the only route to the NUI layer
 *   nui       - the game's CEF debugger
 *   quality   - lint, scenarios, visual diffs
 *   console   - the game port (getinfo, rcon) and the client's console
 *               socket: the routes that need nothing installed, plus
 *               starting and stopping the game itself
 *
 * Built as a factory so tests can connect over an in-memory transport.
 */
export function buildServer() {
  const server = new McpServer({ name: 'fivem', version: VERSION });

  registerCore(server);
  registerData(server);
  registerWorld(server);
  registerEntities(server);
  registerCode(server);
  registerDesktop(server);
  registerNui(server);
  registerQuality(server);
  registerBuild(server);
  registerSandbox(server);
  registerConsole(server);
  registerPrompts(server);

  return server;
}
