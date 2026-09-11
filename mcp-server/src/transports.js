import { config } from './config.js';
import { OobClient } from './oob.js';
import { DevconClient } from './devcon.js';

/**
 * The two connections that exist besides the sd-mcp bridge: the game port's
 * out-of-band UDP protocol, and the game client's console socket. Both are
 * created on first use and shared, because the console stream only has
 * history if one connection is kept open for the life of the process.
 */

let oobClient = null;
let devconClient = null;

function splitAddress(address, defaultPort) {
  const match = String(address).match(/^\[?([^\]]+?)\]?(?::(\d+))?$/);
  return { host: match?.[1] ?? '127.0.0.1', port: match?.[2] ? Number(match[2]) : defaultPort };
}

export function oob() {
  if (!oobClient) {
    const { host, port } = splitAddress(config.rconAddress, 30120);
    oobClient = new OobClient({ host, port, timeoutMs: config.oobTimeoutMs });
  }

  return oobClient;
}

export function devcon() {
  if (!devconClient) {
    devconClient = new DevconClient({
      host: config.devconHost,
      ports: config.devconPorts,
      capacity: config.consoleCapacity,
      quietMs: config.consoleQuietMs,
      commandTimeoutMs: config.consoleCommandTimeoutMs,
    });
  }

  return devconClient;
}

export async function closeTransports() {
  oobClient?.close();
  oobClient = null;
  await devconClient?.close();
  devconClient = null;
}
