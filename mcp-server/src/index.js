#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { registerCore } from './tools/core.js';
import { registerData } from './tools/data.js';
import { registerWorld } from './tools/world.js';
import { registerEntities } from './tools/entities.js';
import { registerCode } from './tools/code.js';
import { registerDesktop } from './tools/desktop.js';
import { registerNui } from './tools/nui.js';
import { registerQuality } from './tools/quality.js';
import { registerBuild } from './tools/build.js';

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
 */
const server = new McpServer({ name: 'fivem', version: '2.0.0' });

registerCore(server);
registerData(server);
registerWorld(server);
registerEntities(server);
registerCode(server);
registerDesktop(server);
registerNui(server);
registerQuality(server);
registerBuild(server);

const transport = new StdioServerTransport();
await server.connect(transport);
