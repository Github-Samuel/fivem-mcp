import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Talks to the sandbox daemon, starting it first when it is not running.
 * Used by the MCP tools here and by Vibecoder's panel.
 */

const STATE_DIR = path.join(process.env.LOCALAPPDATA ?? '.', 'fivem-sandbox');
const PORT = Number(process.env.FIVEM_SANDBOX_PORT ?? 30199);
const BASE = `http://127.0.0.1:${PORT}`;
const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.js');

function token() {
  try {
    return fs.readFileSync(path.join(STATE_DIR, 'token'), 'utf8').trim();
  } catch {
    return '';
  }
}

async function request(method, route, body, { timeoutMs = 15000, raw = false } = {}) {
  const response = await fetch(`${BASE}${route}`, {
    method,
    headers: { 'x-sandbox-token': token(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (raw && response.ok) {
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      black: Number(response.headers.get('x-frame-black')),
      size: response.headers.get('x-frame-size'),
    };
  }

  const json = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(json.error ?? `HTTP ${response.status}`);
  return json;
}

export async function isUp() {
  try {
    await request('GET', '/status', null, { timeoutMs: 1500 });
    return true;
  } catch {
    return false;
  }
}

/** Starts the daemon detached, so it outlives this session, and waits for it. */
export async function ensureDaemon() {
  if (await isUp()) return { started: false };

  const child = spawn(process.execPath, [DAEMON], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();

  for (let i = 0; i < 40; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (await isUp()) return { started: true, pid: child.pid };
  }

  throw new Error(`the sandbox daemon did not come up; see ${path.join(STATE_DIR, 'daemon.log')}`);
}

export const sandbox = {
  status: () => request('GET', '/status'),
  start: (options) => request('POST', '/start', options, { timeoutMs: 60000 }),
  stop: () => request('POST', '/stop', {}, { timeoutMs: 30000 }),
  peek: (on) => request('POST', '/peek', { on }),
  frame: (max = 1280) => request('GET', `/frame?max=${max}`, null, { raw: true, timeoutMs: 20000 }),
  shutdown: () => request('POST', '/shutdown', {}),
};
