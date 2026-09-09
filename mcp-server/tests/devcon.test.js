import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { encodeCommandFrame, HANDSHAKE, FrameParser, ConsoleRing, DevconClient } from '../src/devcon.js';
import { FakeDevcon, encodeAinf, encodeChan, encodeCvar, encodePrnt, hashString } from './helpers/fake-devcon.js';

describe('frame encoding', () => {
  it('handshake is the four ASCII bytes PPCR', () => {
    expect(HANDSHAKE.toString('ascii')).toBe('PPCR');
  });

  it('a command frame is CMND, protocol 211 BE, total length BE, a zero u16, the text and a trailing newline', () => {
    const text = 'connect 127.0.0.1:30120';
    const frame = encodeCommandFrame(text);

    expect(frame.subarray(0, 4).toString('ascii')).toBe('CMND');
    expect(frame.readUInt16BE(4)).toBe(211);
    expect(frame.readUInt32BE(6)).toBe(frame.length);
    expect(frame.readUInt16BE(10)).toBe(0);
    expect(frame.subarray(12, 12 + text.length).toString('utf8')).toBe(text);
    expect(frame[frame.length - 1]).toBe(0x0a);
    expect(frame.length).toBe(12 + text.length + 1);
  });
});

describe('frame parsing', () => {
  it('decodes AINF into the process command line', () => {
    const parser = new FrameParser();
    const frames = parser.push(encodeAinf('C:\\FiveM\\FiveM.exe -cl2 +connect x'));

    expect(frames).toEqual([
      { type: 'AINF', gameName: 'CitizenFX', appName: 'CitizenFX', commandLine: 'C:\\FiveM\\FiveM.exe -cl2 +connect x' },
    ]);
  });

  it('decodes CHAN into id/name pairs', () => {
    const parser = new FrameParser();
    const [frame] = parser.push(encodeChan(['Any', 'script:sd-mcp']));

    expect(frame.type).toBe('CHAN');
    expect(frame.channels).toEqual([
      { id: hashString('Any'), name: 'Any' },
      { id: hashString('script:sd-mcp'), name: 'script:sd-mcp' },
    ]);
  });

  it('decodes CVAR into a command name', () => {
    const parser = new FrameParser();

    expect(parser.push(encodeCvar('connect'))).toEqual([{ type: 'CVAR', command: 'connect' }]);
  });

  it('decodes PRNT into channel id and message, and strips the trailing newline', () => {
    const parser = new FrameParser();

    expect(parser.push(encodePrnt('script:x', 'hello world\n'))).toEqual([
      { type: 'PRNT', channelId: hashString('script:x'), message: 'hello world' },
    ]);
  });

  it('reassembles frames split across chunks and splits chunks holding several frames', () => {
    const parser = new FrameParser();
    const whole = Buffer.concat([encodePrnt('a', 'one'), encodePrnt('a', 'two'), encodePrnt('a', 'three')]);

    const first = parser.push(whole.subarray(0, 25));
    const second = parser.push(whole.subarray(25, 70));
    const third = parser.push(whole.subarray(70));

    expect([...first, ...second, ...third].map((f) => f.message)).toEqual(['one', 'two', 'three']);
  });

  it('skips a frame with an unknown magic instead of desynchronising', () => {
    const parser = new FrameParser();
    const unknown = Buffer.alloc(14);
    unknown.write('ZZZZ', 0, 'ascii');
    unknown.writeUInt16BE(211, 4);
    unknown.writeUInt32BE(14, 6);

    const frames = parser.push(Buffer.concat([unknown, encodePrnt('a', 'after')]));

    expect(frames.map((f) => f.type)).toEqual(['PRNT']);
  });
});

describe('ConsoleRing', () => {
  it('assigns increasing seq numbers and drops the oldest lines past capacity', () => {
    const ring = new ConsoleRing(3);
    for (const message of ['a', 'b', 'c', 'd']) ring.push({ channel: 'x', message });

    expect(ring.read().map((line) => [line.seq, line.message])).toEqual([
      [2, 'b'],
      [3, 'c'],
      [4, 'd'],
    ]);
    expect(ring.latestSeq).toBe(4);
  });

  it('read filters by afterSeq, channel, contains and pattern', () => {
    const ring = new ConsoleRing(100);
    ring.push({ channel: 'script:a', message: 'Started a' });
    ring.push({ channel: 'script:b', message: 'Error in b' });
    ring.push({ channel: 'script:a', message: 'error in a' });

    expect(ring.read({ afterSeq: 1 }).map((l) => l.message)).toEqual(['Error in b', 'error in a']);
    expect(ring.read({ channel: 'script:b' }).map((l) => l.message)).toEqual(['Error in b']);
    expect(ring.read({ contains: 'ERROR' }).map((l) => l.message)).toEqual(['Error in b', 'error in a']);
    expect(ring.read({ pattern: '^script:a: error' }).map((l) => l.message)).toEqual(['error in a']);
    expect(ring.read({ limit: 1 }).map((l) => l.message)).toEqual(['error in a']);
  });

  it('waitFor resolves with the first matching line pushed after the call', async () => {
    const ring = new ConsoleRing(10);
    const waiting = ring.waitFor('Started (\\w+)', { timeoutMs: 1000 });
    ring.push({ channel: 'x', message: 'Starting foo' });
    ring.push({ channel: 'x', message: 'Started foo' });

    await expect(waiting).resolves.toMatchObject({ message: 'Started foo' });
  });

  it('waitFor rejects after the timeout', async () => {
    const ring = new ConsoleRing(10);

    await expect(ring.waitFor('never', { timeoutMs: 50 })).rejects.toThrow(/50ms/);
  });
});

describe('DevconClient against a fake client console', () => {
  let fake;
  let client;

  beforeAll(async () => {
    fake = new FakeDevcon({ commandLine: 'FiveM.exe -cl2', channels: ['Any', 'script:sd-mcp'], commands: ['connect', 'quit'] });
    const port = await fake.listen();
    client = new DevconClient({ host: '127.0.0.1', ports: [port], capacity: 100, quietMs: 60 });
    fake.onCommand = (text) => {
      if (text === 'help') {
        fake.print('Any', 'help: connect');
        fake.print('Any', 'help: quit');
      }
    };
  });

  afterAll(async () => {
    await client.close();
    await fake.close();
  });

  it('connects, handshakes, and reports process info, channels and commands', async () => {
    const status = await client.status();

    expect(status.connected).toBe(true);
    expect(status.commandLine).toBe('FiveM.exe -cl2');
    expect(status.channels).toContain('script:sd-mcp');
    expect(client.commands()).toEqual(['connect', 'quit']);
  });

  it('streams printed lines into the ring with channel names resolved', async () => {
    fake.print('script:sd-mcp', 'bridge ready');
    const line = await client.ring.waitFor('bridge ready', { timeoutMs: 1000 });

    expect(line.channel).toBe('script:sd-mcp');
  });

  it('resolves channels announced after the handshake', async () => {
    fake.print('script:new', 'first line');
    const line = await client.ring.waitFor('first line', { timeoutMs: 1000 });

    expect(line.channel).toBe('script:new');
  });

  it('command sends a CMND frame and returns the lines printed until the console goes quiet', async () => {
    const result = await client.command('help', { timeoutMs: 1000 });

    expect(fake.receivedCommands).toContain('help');
    expect(result.lines.map((l) => l.message)).toEqual(['help: connect', 'help: quit']);
  });

  it('a client for a port nobody listens on reports disconnected instead of throwing', async () => {
    const dead = new DevconClient({ host: '127.0.0.1', ports: [1], capacity: 10 });
    const status = await dead.status();

    expect(status.connected).toBe(false);
    expect(status.error).toMatch(/ECONNREFUSED|refused|no client/i);
    await dead.close();
  });
});
