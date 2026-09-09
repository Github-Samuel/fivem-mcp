import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { encodeOob, decodeOob, parseInfoResponse, OobClient, RconError } from '../src/oob.js';
import { FakeFxServer } from './helpers/fake-fxserver.js';

describe('out-of-band datagrams', () => {
  it('prefixes four 0xff bytes and separates key from payload with a newline', () => {
    const packet = encodeOob('rcon', 'secret status');

    expect(packet.subarray(0, 4)).toEqual(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    expect(packet.subarray(4).toString('utf8')).toBe('rcon\nsecret status');
  });

  it('decodes a prefixed reply to its text and rejects anything else', () => {
    expect(decodeOob(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from('print hi\n')]))).toBe('print hi\n');
    expect(decodeOob(Buffer.from('not oob'))).toBeNull();
  });

  it('parses an infoResponse into a typed object', () => {
    const info = parseInfoResponse(
      'infoResponse\n\\sv_maxclients\\48\\clients\\3\\challenge\\abc\\gamename\\CitizenFX\\protocol\\4\\hostname\\my box\\gametype\\\\mapname\\\\iv\\3258',
    );

    expect(info).toEqual({
      hostname: 'my box',
      clients: 3,
      maxClients: 48,
      protocol: 4,
      gameName: 'CitizenFX',
      gameType: '',
      mapName: '',
      build: '3258',
      challenge: 'abc',
    });
  });

  it('refuses a non-infoResponse payload', () => {
    expect(() => parseInfoResponse('print nope')).toThrow(/infoResponse/);
  });
});

describe('OobClient against a fake FXServer', () => {
  let server;
  let client;

  beforeAll(async () => {
    server = new FakeFxServer({ password: 'pw', hostname: 'fake box', clients: 2, maxClients: 64 });
    const port = await server.listen();
    client = new OobClient({ host: '127.0.0.1', port, timeoutMs: 1000 });
  });

  afterAll(async () => {
    client.close();
    await server.close();
  });

  it('getInfo returns hostname, players and build without credentials', async () => {
    const info = await client.getInfo();

    expect(info.hostname).toBe('fake box');
    expect(info.clients).toBe(2);
    expect(info.maxClients).toBe(64);
    expect(info.build).toBe('3258');
  });

  it('getInfo sends a challenge of at most 8 bytes (longer ones are dropped by the server)', async () => {
    await client.getInfo();
    const last = server.received.at(-1).subarray(4).toString('utf8');
    const challenge = last.split(/[ \n]/)[1];

    expect(challenge.length).toBeGreaterThan(0);
    expect(challenge.length).toBeLessThanOrEqual(8);
  });

  it('rcon returns the captured console output without the print prefix', async () => {
    const output = await client.rcon('pw', 'status');

    expect(output).toBe('ran status\n');
  });

  it('rcon with the wrong password throws an RconError naming the password', async () => {
    await expect(client.rcon('nope', 'status')).rejects.toThrow(RconError);
    await expect(client.rcon('nope', 'status')).rejects.toThrow(/password/i);
  });

  it('rcon against a server with no rcon_password explains what to set', async () => {
    const open = new FakeFxServer({ password: '' });
    const port = await open.listen();
    const c = new OobClient({ host: '127.0.0.1', port, timeoutMs: 1000 });

    await expect(c.rcon('x', 'status')).rejects.toThrow(/rcon_password/);

    c.close();
    await open.close();
  });

  it('times out with a clear message when nothing answers', async () => {
    const dead = new OobClient({ host: '127.0.0.1', port: 1, timeoutMs: 200 });

    await expect(dead.getInfo()).rejects.toThrow(/no reply/i);

    dead.close();
  });

  it('serialises concurrent requests so replies cannot be mismatched', async () => {
    const results = await Promise.all([client.rcon('pw', 'a'), client.rcon('pw', 'b'), client.rcon('pw', 'c')]);

    expect(results).toEqual(['ran a\n', 'ran b\n', 'ran c\n']);
  });
});
