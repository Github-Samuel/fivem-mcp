import dgram from 'node:dgram';
import crypto from 'node:crypto';

/**
 * FXServer's out-of-band UDP protocol on the game port.
 *
 * The game port answers a handful of "keyed" datagrams that need no session:
 * a packet whose first four bytes are 0xFFFFFFFF, followed by a key
 * (`getinfo`, `rcon`, ...), a separator and the key's payload. Replies come
 * back on the same socket with the same prefix. This is how the server can be
 * asked "who are you" and told "run this" with nothing installed on it -
 * which makes it the fallback for every moment sd-mcp is down, mid-restart,
 * or not yet ensured.
 *
 * Wire behaviour, from citizenfx/fivem (decorators/WithOutOfBand.h and the
 * outofbandhandlers/*.h handlers):
 *
 *   getinfo <challenge>   challenge is echoed back; more than 8 bytes and the
 *                         packet is dropped silently. Reply: `infoResponse\n`
 *                         then `\key\value` pairs. No credentials.
 *   rcon <password> <cmd> split on the first whitespace, so the password can
 *                         contain none. Runs `cmd` as system.console and
 *                         returns everything it printed as `print <text>`.
 *                         Rate-limited to 0.2/s (burst 5) until a password
 *                         is accepted.
 */

const PREFIX = Buffer.from([0xff, 0xff, 0xff, 0xff]);

/** rcon said no: wrong password, or the server has none. */
export class RconError extends Error {}

export function encodeOob(key, payload = '') {
  return Buffer.concat([PREFIX, Buffer.from(`${key}\n${payload}`, 'utf8')]);
}

/** The text of a prefixed reply, or null for anything that is not one. */
export function decodeOob(datagram) {
  if (datagram.length < 4 || datagram.readInt32LE(0) !== -1) return null;

  return datagram.subarray(4).toString('utf8');
}

export function parseInfoResponse(text) {
  const newline = text.indexOf('\n');
  const head = newline === -1 ? text : text.slice(0, newline);

  if (head.trim() !== 'infoResponse') {
    throw new Error(`expected an infoResponse, got: ${text.slice(0, 80)}`);
  }

  // `\key\value\key\value` - an empty value is simply two separators in a row.
  const parts = text.slice(newline + 1).split('\\');
  parts.shift();

  const fields = {};
  for (let i = 0; i < parts.length; i += 2) fields[parts[i]] = parts[i + 1] ?? '';

  return {
    hostname: fields.hostname ?? '',
    clients: Number(fields.clients ?? 0),
    maxClients: Number(fields.sv_maxclients ?? 0),
    protocol: Number(fields.protocol ?? 0),
    gameName: fields.gamename ?? '',
    gameType: fields.gametype ?? '',
    mapName: fields.mapname ?? '',
    build: fields.iv ?? '',
    challenge: fields.challenge ?? '',
  };
}

export class OobClient {
  constructor({ host = '127.0.0.1', port = 30120, timeoutMs = 3000 } = {}) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.pending = null;
    // Replies carry no request id, so requests go out one at a time and each
    // reply is matched to the request in flight.
    this.queue = Promise.resolve();
  }

  get address() {
    return `${this.host}:${this.port}`;
  }

  ensureSocket() {
    if (this.socket) return this.socket;

    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (message) => {
      const text = decodeOob(message);
      if (text !== null) this.pending?.resolve(text);
    });
    // On Windows an ICMP port-unreachable surfaces as ECONNRESET on the socket.
    this.socket.on('error', (error) => this.pending?.reject(error));
    this.socket.unref();

    return this.socket;
  }

  request(packet) {
    const run = () => this.exchange(packet);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});

    return result;
  }

  exchange(packet) {
    const socket = this.ensureSocket();

    return new Promise((resolve, reject) => {
      const finish = (callback) => (value) => {
        clearTimeout(timer);
        this.pending = null;
        callback(value);
      };

      const timer = setTimeout(
        () =>
          finish(reject)(
            new Error(
              `no reply from ${this.address} within ${this.timeoutMs}ms. Is the FXServer up, and is that its game port (endpoint_add_udp)?`,
            ),
          ),
        this.timeoutMs,
      );

      this.pending = {
        resolve: finish(resolve),
        reject: (error) => finish(reject)(new Error(`no reply from ${this.address} (${error.code ?? error.message})`)),
      };

      socket.send(packet, this.port, this.host, (error) => {
        if (error) this.pending?.reject(error);
      });
    });
  }

  /** `getinfo`: hostname, player count, build. Needs no password. */
  async getInfo() {
    const challenge = crypto.randomBytes(3).toString('hex');
    const text = await this.request(encodeOob('getinfo', challenge));

    return parseInfoResponse(text);
  }

  /** Run a console command as `system.console` and return what it printed. */
  async rcon(password, command) {
    if (!password) {
      throw new RconError('no rcon password configured. Set FIVEM_RCON_PASSWORD to match rcon_password in server.cfg.');
    }

    if (/\s/.test(password)) {
      throw new RconError('rcon passwords cannot contain whitespace: the server splits the packet on the first space.');
    }

    const text = await this.request(encodeOob('rcon', `${password} ${command}`));
    const body = text.startsWith('print ') ? text.slice(6) : text;

    if (/^Invalid password\.?\s*$/i.test(body)) {
      throw new RconError('rcon rejected the password. FIVEM_RCON_PASSWORD must match rcon_password in server.cfg.');
    }

    if (/must set rcon_password/i.test(body)) {
      throw new RconError(
        'the server has no rcon_password. Add `rcon_password "<something-long>"` to server.cfg (or run it in the txAdmin console) and set FIVEM_RCON_PASSWORD to match.',
      );
    }

    return body;
  }

  close() {
    this.socket?.close();
    this.socket = null;
  }
}
