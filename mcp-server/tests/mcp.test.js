import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { FakeFxServer } from './helpers/fake-fxserver.js';
import { FakeDevcon } from './helpers/fake-devcon.js';

let client;
let fxserver;
let devcon;
let transports;

const textOf = (result) => result.content.map((c) => (c.type === 'text' ? c.text : `<${c.type}>`)).join('\n');
const call = (name, args = {}) => client.callTool({ name, arguments: args });

beforeAll(async () => {
  fxserver = new FakeFxServer({ password: 'pw', hostname: 'unit box', clients: 1, maxClients: 48, build: '3258' });
  const gamePort = await fxserver.listen();

  devcon = new FakeDevcon({ commandLine: 'FiveM.exe -cl2 +connect 127.0.0.1:30120', channels: ['Any'], commands: ['connect', 'quit', 'disconnect'] });
  const devconPort = await devcon.listen();
  devcon.onCommand = (text) => {
    if (text === 'help') devcon.print('Any', 'commands: connect quit');
    if (text.startsWith('connect')) devcon.print('glue', `Connecting to ${text.slice(8)}`);
  };

  // A dead bridge on purpose: health must still report the server via getinfo.
  process.env.FIVEM_MCP_URL = 'http://127.0.0.1:1/sd-mcp';
  process.env.FIVEM_RCON_ADDRESS = `127.0.0.1:${gamePort}`;
  process.env.FIVEM_RCON_PASSWORD = 'pw';
  process.env.FIVEM_DEVCON_PORT = String(devconPort);
  process.env.FIVEM_CLIENT_INSTANCE = 'bot';

  const { buildServer } = await import('../src/server.js');
  transports = await import('../src/transports.js');

  const server = buildServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);

  client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} });
  await client.connect(clientSide);
});

afterAll(async () => {
  await client.close();
  await transports.closeTransports();
  await devcon.close();
  await fxserver.close();
});

describe('tool and prompt surface', () => {
  it('registers the server-side and client-console tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    for (const expected of ['server_info', 'run_command', 'client_command', 'client_console', 'launch_game', 'quit_game', 'health', 'send_input', 'game_window']) {
      expect(names).toContain(expected);
    }
  });

  it('ships the playbooks as prompts', async () => {
    const { prompts } = await client.listPrompts();
    const names = prompts.map((p) => p.name);

    expect(names).toEqual(expect.arrayContaining(['edit_test_loop', 'test_resource', 'smoke_check']));
  });

  it('test_resource interpolates the resource name into the playbook', async () => {
    const prompt = await client.getPrompt({ name: 'test_resource', arguments: { resource: 'my-res', expectations: 'the menu opens' } });
    const body = prompt.messages.map((m) => m.content.text).join('\n');

    expect(body).toContain('my-res');
    expect(body).toContain('the menu opens');
    expect(body).toMatch(/lua_check/);
  });
});

describe('server-side tools over the game port', () => {
  it('server_info answers with hostname, players and build, no bridge needed', async () => {
    const result = await call('server_info');
    const body = textOf(result);

    expect(result.isError).toBeFalsy();
    expect(body).toContain('unit box');
    expect(body).toMatch(/players:\s+1\/48/);
    expect(body).toContain('3258');
  });

  it('run_command over rcon returns the captured console output', async () => {
    const result = await call('run_command', { command: 'status', transport: 'rcon' });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('ran status');
  });

  it('run_command in auto mode falls back to rcon when the bridge is down', async () => {
    const result = await call('run_command', { command: 'refresh' });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('ran refresh');
    expect(textOf(result)).toMatch(/rcon/);
  });

  it('health still reports the server when the bridge is unreachable', async () => {
    const body = textOf(await call('health'));

    expect(body).toMatch(/bridge:\s+down/);
    expect(body).toMatch(/server:\s+up/);
    expect(body).toContain('unit box');
    expect(body).toMatch(/rcon:\s+ok/);
    expect(body).toMatch(/client console:\s+connected/);
  });
});

describe('client console tools over devcon', () => {
  it('client_console status shows the connected process command line', async () => {
    const body = textOf(await call('client_console', { action: 'status' }));

    expect(body).toContain('connected');
    expect(body).toContain('-cl2');
  });

  it('client_console commands lists what the client console knows', async () => {
    const body = textOf(await call('client_console', { action: 'commands' }));

    expect(body).toContain('connect');
    expect(body).toContain('disconnect');
  });

  it('client_command types into the console and returns what it printed', async () => {
    const result = await call('client_command', { command: 'help' });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('commands: connect quit');
    expect(devcon.receivedCommands).toContain('help');
  });

  it('client_console read pages with afterSeq and filters with pattern', async () => {
    devcon.print('script:test', 'alpha one');
    devcon.print('script:test', 'beta two');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const all = textOf(await call('client_console', { action: 'read', pattern: 'alpha|beta' }));
    expect(all).toContain('alpha one');
    expect(all).toContain('beta two');

    const seq = Number(all.match(/seq (\d+)[^\n]*beta two/)?.[1]);
    expect(seq).toBeGreaterThan(0);
    const after = textOf(await call('client_console', { action: 'read', afterSeq: seq }));
    expect(after).not.toContain('beta two');
  });

  it('client_console wait blocks until a matching line arrives', async () => {
    const waiting = call('client_console', { action: 'wait', pattern: 'gamma (\\d+)', timeoutMs: 2000 });
    setTimeout(() => devcon.print('script:test', 'gamma 42'), 50);

    const body = textOf(await waiting);
    expect(body).toContain('gamma 42');
  });

  it('client_console wait reports a timeout as a failure, not a crash', async () => {
    const result = await call('client_console', { action: 'wait', pattern: 'never-printed', timeoutMs: 100 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/100ms/);
  });
});
