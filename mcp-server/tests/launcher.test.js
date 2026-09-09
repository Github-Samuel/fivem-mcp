import { describe, it, expect } from 'vitest';

import { buildLaunchArgs, devconPortFor, gameProcessPattern, classifyProcess } from '../src/launcher.js';

describe('classifyProcess', () => {
  it('a cl2-prefixed name is the bot', () => {
    expect(classifyProcess({ name: 'FiveM_cl2_b3258_GTAProcess', commandLine: '' })).toBe('bot');
  });

  it('the plain launcher root is the bot when its command line says -cl2, else human', () => {
    expect(classifyProcess({ name: 'FiveM', commandLine: '"C:\\FiveM\\FiveM.exe" -cl2 +connect 127.0.0.1:30120' })).toBe('bot');
    expect(classifyProcess({ name: 'FiveM', commandLine: '"C:\\FiveM\\FiveM.exe" +connect 127.0.0.1:30120' })).toBe('human');
    expect(classifyProcess({ name: 'FiveM_b3258_GTAProcess', commandLine: null })).toBe('human');
  });
});

describe('launch arguments', () => {
  it('a plain launch connects straight to the server', () => {
    expect(buildLaunchArgs({ server: '127.0.0.1:30120' })).toEqual(['+connect', '127.0.0.1:30120']);
  });

  it('a bot launch is a -cl2 second instance that identifies itself with the sd_mcp_bot convar', () => {
    expect(buildLaunchArgs({ server: '127.0.0.1:30120', instance: 'bot' })).toEqual([
      '-cl2',
      '+connect',
      '127.0.0.1:30120',
      '+set',
      'sd_mcp_bot',
      '1',
    ]);
  });

  it('no server means launch to the main menu', () => {
    expect(buildLaunchArgs({})).toEqual([]);
  });

  it('the devcon port follows the instance: 29200 for the human client, 29300 for cl2', () => {
    expect(devconPortFor('human')).toBe(29200);
    expect(devconPortFor('bot')).toBe(29300);
  });

  it('the process name pattern tells the two instances apart', () => {
    expect(gameProcessPattern('bot').test('FiveM_cl2_b3258_GTAProcess')).toBe(true);
    expect(gameProcessPattern('bot').test('FiveM_b3258_GTAProcess')).toBe(false);
    expect(gameProcessPattern('human').test('FiveM_b3258_GTAProcess')).toBe(true);
    expect(gameProcessPattern('human').test('FiveM_cl2_b3258_GTAProcess')).toBe(false);
  });
});
