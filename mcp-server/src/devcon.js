import { EventEmitter } from 'node:events';
import net from 'node:net';

/**
 * The FiveM client's console socket.
 *
 * A Legacy FiveM client listens on 127.0.0.1:29200 (29300 for a `-cl2` second
 * instance) and streams every console line - the F8 console - to anyone who
 * connects and sends `PPCR`. It also accepts `CMND` frames, which are typed
 * into that console with full local privileges: `connect`, `quit`, `disconnect`
 * and the rest of the client's own command set. This is the live feed the
 * CitizenFX_log_* file is a delayed, buffered copy of, and the only way to make
 * a client join or leave a server without a person at the keyboard.
 *
 * Layouts come from citizenfx/fivem code/components/devcon/src/DevConServer.cpp.
 * Every frame starts with a 4-byte ASCII magic, a big-endian u16 protocol (211)
 * and a big-endian u32 total length. The rest is per type:
 *
 *   AINF  process info; the NUL-terminated command line sits at offset 97
 *   CHAN  channel registry: u32 count at 10, then 58-byte entries with a
 *         little-endian id at +0 and a 30-byte name at +24
 *   CVAR  one console *command* name (64 bytes at offset 12), sent as a diff
 *   PRNT  one console line: little-endian channel id at 12, text at 40
 *   CMND  (client -> game) u16 zero at 10, the command, and one trailing byte
 *
 * Enhanced clients removed this socket, and FXServer itself does not bind its
 * own (29100) on current builds - this is client-side, Legacy-only.
 */

export const DEVCON_PROTOCOL = 211;
export const HANDSHAKE = Buffer.from('PPCR', 'ascii');

const HEADER = 10;
const MAX_FRAME = 1 << 20;

export function encodeCommandFrame(command) {
  const text = Buffer.from(command, 'utf8');
  const frame = Buffer.alloc(HEADER + 2 + text.length + 1);

  frame.write('CMND', 0, 'ascii');
  frame.writeUInt16BE(DEVCON_PROTOCOL, 4);
  frame.writeUInt32BE(frame.length, 6);
  frame.writeUInt16BE(0, 10);
  text.copy(frame, 12);
  frame[frame.length - 1] = 0x0a;

  return frame;
}

/** A NUL-terminated string at `start`, capped at `max` bytes when given. */
function cString(buffer, start, max) {
  const limit = max === undefined ? buffer.length : Math.min(buffer.length, start + max);
  const nul = buffer.indexOf(0, start);
  const end = nul === -1 || nul > limit ? limit : nul;

  return buffer.subarray(start, end).toString('utf8');
}

function decodeFrame(frame) {
  const magic = frame.toString('ascii', 0, 4);

  switch (magic) {
    case 'AINF': {
      const commandLineLength = frame.length >= 97 ? frame.readUInt32BE(93) : 0;
      return {
        type: 'AINF',
        gameName: cString(frame, 24, 32),
        appName: cString(frame, 56, 32),
        commandLine: cString(frame.subarray(0, 97 + commandLineLength), 97),
      };
    }
    case 'CHAN': {
      const count = frame.readUInt32BE(10);
      const channels = [];
      for (let i = 0; i < count; i += 1) {
        const offset = 14 + i * 58;
        if (offset + 58 > frame.length) break;
        channels.push({ id: frame.readUInt32LE(offset), name: cString(frame, offset + 24, 30) });
      }
      return { type: 'CHAN', channels };
    }
    case 'CVAR':
      return { type: 'CVAR', command: cString(frame, 12, 64) };
    case 'PRNT':
      return {
        type: 'PRNT',
        channelId: frame.readUInt32LE(12),
        message: cString(frame, 40).replace(/[\r\n]+$/, ''),
      };
    default:
      return null;
  }
}

/** Reassembles the TCP stream into frames; unknown magics are skipped whole. */
export class FrameParser {
  constructor() {
    this.pending = Buffer.alloc(0);
  }

  push(chunk) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames = [];

    while (this.pending.length >= HEADER) {
      const length = this.pending.readUInt32BE(6);

      if (length < HEADER || length > MAX_FRAME) {
        // Not a frame boundary. Nothing downstream can recover a stream that
        // lost sync, so drop what we have and let the next frame realign.
        this.pending = Buffer.alloc(0);
        break;
      }

      if (this.pending.length < length) break;

      const frame = this.pending.subarray(0, length);
      this.pending = this.pending.subarray(length);

      const decoded = decodeFrame(frame);
      if (decoded) frames.push(decoded);
    }

    return frames;
  }
}

/**
 * Console lines with a monotonic sequence number, so a reader can ask for
 * "everything since what I last saw" without missing or repeating a line.
 */
export class ConsoleRing extends EventEmitter {
  constructor(capacity = 5000) {
    super();
    this.setMaxListeners(100);
    this.capacity = capacity;
    this.lines = [];
    this.nextSeq = 1;
  }

  get latestSeq() {
    return this.nextSeq - 1;
  }

  get size() {
    return this.lines.length;
  }

  push({ channel, message }) {
    const line = { seq: this.nextSeq, at: Date.now(), channel, message };
    this.nextSeq += 1;
    this.lines.push(line);
    if (this.lines.length > this.capacity) this.lines.splice(0, this.lines.length - this.capacity);
    this.emit('line', line);

    return line;
  }

  read({ afterSeq = 0, limit, channel, contains, pattern } = {}) {
    const regex = pattern ? new RegExp(pattern, 'i') : null;
    const needle = contains?.toLowerCase();

    let matches = this.lines.filter((line) => {
      if (line.seq <= afterSeq) return false;
      if (channel && line.channel !== channel) return false;
      const rendered = `${line.channel}: ${line.message}`;
      if (needle && !rendered.toLowerCase().includes(needle)) return false;
      if (regex && !regex.test(rendered)) return false;
      return true;
    });

    if (limit !== undefined && matches.length > limit) matches = matches.slice(-limit);

    return matches;
  }

  /** Resolve with the first line matching `pattern` (against `channel: message`). */
  waitFor(pattern, { timeoutMs = 5000, afterSeq } = {}) {
    const regex = new RegExp(pattern, 'i');

    if (afterSeq !== undefined) {
      const existing = this.read({ afterSeq, pattern });
      if (existing.length) return Promise.resolve(existing[0]);
    }

    return new Promise((resolve, reject) => {
      const onLine = (line) => {
        if (!regex.test(`${line.channel}: ${line.message}`)) return;
        clearTimeout(timer);
        this.off('line', onLine);
        resolve(line);
      };
      const timer = setTimeout(() => {
        this.off('line', onLine);
        reject(new Error(`no console line matched /${pattern}/ within ${timeoutMs}ms`));
      }, timeoutMs);

      this.on('line', onLine);
    });
  }
}

export class DevconClient {
  constructor({ host = '127.0.0.1', ports = [29200], capacity = 5000, quietMs = 400, commandTimeoutMs = 5000 } = {}) {
    this.host = host;
    this.ports = ports;
    this.quietMs = quietMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.ring = new ConsoleRing(capacity);
    this.channels = new Map();
    this.commandSet = new Set();
    this.info = null;
    this.socket = null;
    this.port = null;
    this.connecting = null;
    this.lastError = null;
    this.lastFrameAt = 0;
  }

  get connected() {
    return Boolean(this.socket && !this.socket.destroyed && this.info);
  }

  /** Resolve once no frame has arrived for `quietMs`, or after `maxMs`. */
  settle(quietMs, maxMs) {
    const start = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        if (Date.now() - this.lastFrameAt >= quietMs || Date.now() - start >= maxMs) return resolve();
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  handle(frame) {
    this.lastFrameAt = Date.now();
    switch (frame.type) {
      case 'AINF':
        this.info = frame;
        break;
      case 'CHAN':
        for (const { id, name } of frame.channels) this.channels.set(id, name);
        break;
      case 'CVAR':
        this.commandSet.add(frame.command);
        break;
      case 'PRNT':
        this.ring.push({ channel: this.channels.get(frame.channelId) ?? `#${frame.channelId}`, message: frame.message });
        break;
      default:
    }
  }

  connectTo(port) {
    return new Promise((resolve, reject) => {
      const parser = new FrameParser();
      const socket = net.connect({ host: this.host, port });
      let settled = false;

      const fail = (error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(error);
      };

      const timer = setTimeout(() => fail(new Error(`no handshake from ${this.host}:${port} within 2000ms`)), 2000);

      socket.on('connect', () => socket.write(HANDSHAKE));
      socket.on('data', (chunk) => {
        for (const frame of parser.push(chunk)) {
          this.handle(frame);
          if (frame.type === 'AINF' && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(socket);
          }
        }
      });
      socket.on('error', (error) => {
        this.lastError = error;
        clearTimeout(timer);
        fail(error);
      });
      socket.on('close', () => {
        clearTimeout(timer);
        if (this.socket === socket) {
          this.socket = null;
          this.info = null;
        }
        fail(new Error(`${this.host}:${port} closed the connection`));
      });
    });
  }

  async ensureConnected() {
    if (this.connected) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const failures = [];

      for (const port of this.ports) {
        try {
          this.socket = await this.connectTo(port);
          this.port = port;
          this.socket.unref();
          // The channel and command registries follow the AINF in separate
          // writes - a real client announces a thousand commands, one 93-byte
          // frame each - so wait until that stream has been quiet for a beat.
          await this.settle(200, 2000);
          return;
        } catch (error) {
          failures.push(`${port}: ${error.code ?? error.message}`);
        }
      }

      throw new Error(
        `no client console reachable on ${this.host} (${failures.join('; ')}). Is a Legacy FiveM client running? Enhanced clients have no devcon socket, and the port is 29200 for a normal client, 29300 for -cl2.`,
      );
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  async status() {
    try {
      await this.ensureConnected();
    } catch (error) {
      return { connected: false, host: this.host, ports: this.ports, error: error.message };
    }

    return {
      connected: true,
      host: this.host,
      port: this.port,
      commandLine: this.info.commandLine,
      gameName: this.info.gameName,
      channels: [...this.channels.values()],
      commands: this.commandSet.size,
      lines: this.ring.size,
      latestSeq: this.ring.latestSeq,
    };
  }

  commands() {
    return [...this.commandSet];
  }

  /**
   * Type a command into the console and collect what it prints. Output has no
   * terminator, so "done" means the console has been quiet for `quietMs`.
   */
  async command(text, { quietMs = this.quietMs, timeoutMs = this.commandTimeoutMs } = {}) {
    await this.ensureConnected();

    const startSeq = this.ring.latestSeq;
    this.socket.write(encodeCommandFrame(text));

    await new Promise((resolve) => {
      let quiet;
      const done = () => {
        clearTimeout(quiet);
        clearTimeout(hard);
        this.ring.off('line', onLine);
        resolve();
      };
      const onLine = () => {
        clearTimeout(quiet);
        quiet = setTimeout(done, quietMs);
      };
      const hard = setTimeout(done, timeoutMs);

      quiet = setTimeout(done, quietMs);
      this.ring.on('line', onLine);
    });

    return { command: text, lines: this.ring.read({ afterSeq: startSeq }), afterSeq: startSeq };
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.info = null;

    return new Promise((resolve) => {
      if (!socket || socket.destroyed) return resolve();
      socket.once('close', () => resolve());
      socket.destroy();
    });
  }
}
