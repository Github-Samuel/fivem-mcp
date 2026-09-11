// A fake FiveM client console socket. Encodes AINF / CHAN / CVAR / PRNT frames
// from the layouts in citizenfx/fivem code/components/devcon/src/DevConServer.cpp
// (written independently here so the parser under test is checked against the
// spec, not against itself) and understands PPCR and CMND.
import net from 'node:net';

const PROTOCOL = 211;

/** Jenkins one-at-a-time over the lowercased bytes - CitizenFX's HashString. */
export function hashString(name) {
  let hash = 0;
  for (const byte of Buffer.from(name.toLowerCase(), 'utf8')) {
    hash = (hash + byte) >>> 0;
    hash = (hash + (hash << 10)) >>> 0;
    hash = (hash ^ (hash >>> 6)) >>> 0;
  }
  hash = (hash + (hash << 3)) >>> 0;
  hash = (hash ^ (hash >>> 11)) >>> 0;
  hash = (hash + (hash << 15)) >>> 0;
  return hash;
}

function header(magic, totalLength) {
  const buf = Buffer.alloc(10);
  buf.write(magic, 0, 'ascii');
  buf.writeUInt16BE(PROTOCOL, 4);
  buf.writeUInt32BE(totalLength, 6);
  return buf;
}

export function encodeAinf(commandLine) {
  const cmd = Buffer.from(`${commandLine}\0`, 'utf8');
  const body = Buffer.alloc(87);
  body.writeUInt16LE(0, 0);
  body.writeUInt32LE(0x0eff8a1a, 2);
  body.writeUInt32LE(0, 6);
  body.writeUInt32LE(0x321f0c00, 10);
  body.write('CitizenFX', 14, 'ascii');
  body.write('CitizenFX', 46, 'ascii');
  body.writeUInt8(0xff, 78);
  body.writeUInt32BE(8, 79);
  body.writeUInt32BE(cmd.length, 83);
  return Buffer.concat([header('AINF', cmd.length + 97), body, cmd]);
}

export function encodeChan(names) {
  const entries = names.map((name) => {
    const entry = Buffer.alloc(58);
    entry.writeUInt32LE(hashString(name), 0);
    entry.writeUInt32BE(2, 12);
    entry.writeUInt32BE(2, 16);
    entry.write(name.slice(0, 29), 24, 'utf8');
    entry.writeUInt32BE(1, 54);
    return entry;
  });
  const count = Buffer.alloc(4);
  count.writeUInt32BE(names.length, 0);
  return Buffer.concat([header('CHAN', 14 + names.length * 58), count, ...entries]);
}

export function encodeCvar(command) {
  const body = Buffer.alloc(83);
  body.write(command.slice(0, 63), 2, 'utf8');
  body.writeUInt8(0x11, 82);
  return Buffer.concat([header('CVAR', 93), body]);
}

export function encodePrnt(channel, message) {
  const msg = Buffer.from(`${message}\0`, 'utf8');
  const body = Buffer.alloc(30);
  body.writeUInt32LE(hashString(channel), 2);
  return Buffer.concat([header('PRNT', 40 + msg.length), body, msg]);
}

export class FakeDevcon {
  constructor({ commandLine = 'C:\\FiveM\\FiveM.exe -cl2', channels = ['Any'], commands = ['connect', 'quit'] } = {}) {
    this.commandLine = commandLine;
    this.channels = channels;
    this.commands = commands;
    this.streams = new Set();
    this.receivedCommands = [];
    this.onCommand = null;
    this.server = net.createServer((socket) => this.accept(socket));
  }

  listen() {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port));
    });
  }

  close() {
    for (const stream of this.streams) stream.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  accept(socket) {
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const magic = pending.subarray(0, 4).toString('ascii');
        if (magic === 'PPCR') {
          pending = pending.subarray(4);
          socket.write(encodeAinf(this.commandLine));
          socket.write(encodeChan(this.channels));
          for (const command of this.commands) socket.write(encodeCvar(command));
          this.streams.add(socket);
        } else if (magic === 'CMND') {
          if (pending.length < 10) return;
          const length = pending.readUInt32BE(6);
          if (pending.length < length) return;
          const text = pending.subarray(12, length - 1).toString('utf8');
          pending = pending.subarray(length);
          this.receivedCommands.push(text);
          this.onCommand?.(text);
        } else {
          socket.destroy();
          return;
        }
      }
    });
    socket.on('close', () => this.streams.delete(socket));
    socket.on('error', () => {});
  }

  /** Print a console line to every handshaken client, announcing new channels first. */
  print(channel, message) {
    if (!this.channels.includes(channel)) {
      this.channels.push(channel);
      for (const stream of this.streams) stream.write(encodeChan(this.channels));
    }
    for (const stream of this.streams) stream.write(encodePrnt(channel, message));
  }
}
