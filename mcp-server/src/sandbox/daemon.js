#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as w from './win32.js';
import { Controller } from './controller.js';
import { setBotGpu } from './gpu.js';
import { blackShare, encodePng, scaleBgra } from './png.js';
import { lockShared, unlockShared } from './settings.js';
import { killGame, startLauncher } from '../launcher.js';

/**
 * The one process that owns the sandbox client.
 *
 * Claude sessions come and go, and each runs its own MCP server, so none of
 * them can own the bot: when one ends, the bot would run unguarded. This
 * daemon is detached and outlives them. The bot's heavy processes sit in a job
 * that dies with this process, so the bot can never outlive its guard either.
 */

export const STATE_DIR = path.join(process.env.LOCALAPPDATA ?? '.', 'fivem-sandbox');
export const PORT = Number(process.env.FIVEM_SANDBOX_PORT ?? 30199);
const IDLE_EXIT_MS = 15 * 60_000;
const MAX_BODY = 64 * 1024;

export function tokenPath() {
  return path.join(STATE_DIR, 'token');
}

/** The shared secret clients send as `x-sandbox-token`; made on first run. */
export function readOrMakeToken() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = tokenPath();

  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(24).toString('hex'));
  return fs.readFileSync(file, 'utf8').trim();
}

function logger() {
  const file = path.join(STATE_DIR, 'daemon.log');

  return (line) => {
    const stamped = `${new Date().toISOString()} ${line}\n`;
    fs.appendFile(file, stamped, () => {});
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json') {
  const payload = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(payload);
}

/** One frame of the game window as PNG, with how much of it is black. */
export function frame(ctl, maxWidth = 1280) {
  const game = ctl.gameWindow();
  if (!game) throw new Error(ctl.alive ? 'the game window is not up yet' : 'the sandbox is not running');

  const shot = w.captureWindow(game.hwnd);
  const scaled = scaleBgra(shot.bgra, shot.width, shot.height, maxWidth);

  return { png: encodePng(scaled), width: scaled.width, height: scaled.height, black: blackShare(scaled), printed: shot.printed };
}

export async function main() {
  await w.ready();

  const token = readOrMakeToken();
  const log = logger();
  const shared = { lock: () => lockShared(STATE_DIR), unlock: () => unlockShared(STATE_DIR) };
  const ctl = new Controller({ w, launcher: { startLauncher, killGame }, setGpu: setBotGpu, shared, log });
  let lastActivity = Date.now();

  const routes = {
    'GET /status': async () => ctl.status(),
    'POST /start': async (body) => ctl.start(body),
    'POST /stop': async () => ctl.stop('stopped on request'),
    'POST /peek': async (body) => ctl.setPeek(body.on),
    'POST /shutdown': async () => {
      await ctl.stop('daemon shut down');
      setTimeout(() => process.exit(0), 100);
      return { ok: true };
    },
  };

  const server = http.createServer(async (req, res) => {
    if (req.headers['x-sandbox-token'] !== token) return send(res, 401, { error: 'bad token' });

    // A status light polling in the background (Vibecoder's title bar) must not keep an idle daemon alive.
    if (req.headers['x-sandbox-passive'] !== '1') lastActivity = Date.now();
    const url = new URL(req.url, 'http://localhost');

    try {
      if (req.method === 'GET' && url.pathname === '/frame') {
        const shot = frame(ctl, Number(url.searchParams.get('max') ?? 1280));
        res.setHeader('x-frame-black', shot.black.toFixed(3));
        res.setHeader('x-frame-size', `${shot.width}x${shot.height}`);
        return send(res, 200, shot.png, 'image/png');
      }

      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(res, 404, { error: `no route ${req.method} ${url.pathname}` });

      const body = req.method === 'POST' ? await readBody(req) : {};
      return send(res, 200, await route(body));
    } catch (error) {
      return send(res, 500, { error: error.message });
    }
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      log(`port ${PORT} is taken: another daemon is running, exiting`);
      process.exit(0);
    }
    log(`server error: ${error.message}`);
  });

  // Only once the port is ours: a daemon that loses the race must not touch
  // the lock a live one holds for its bot.
  server.listen(PORT, '127.0.0.1', () => {
    log(`daemon up on 127.0.0.1:${PORT}, pid ${process.pid}`);

    const left = unlockShared(STATE_DIR);
    if (left.unlocked.length) log(`unlocked settings a previous daemon left locked: ${left.unlocked.join(', ')}${left.restored.length ? ` (put back ${left.restored.join(', ')})` : ''}`);

    process.on('exit', () => {
      try {
        unlockShared(STATE_DIR);
      } catch {}
    });
  });

  const loop = () => {
    ctl.tick();

    if (!ctl.alive && Date.now() - lastActivity > IDLE_EXIT_MS) {
      log('idle, exiting');
      process.exit(0);
    }

    setTimeout(loop, ctl.interval);
  };

  loop();

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(signal, async () => {
      await ctl.stop(`daemon got ${signal}`);
      process.exit(0);
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, 'daemon.log'), `${new Date().toISOString()} fatal: ${error.stack}\n`);
    process.exit(1);
  });
}
