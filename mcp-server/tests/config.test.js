import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readRconPasswordFromCfg } from '../src/config.js';

function cfg(contents) {
  const file = path.join(os.tmpdir(), `fivem-mcp-cfg-${process.pid}-${Math.random().toString(36).slice(2)}.cfg`);
  fs.writeFileSync(file, contents);
  return file;
}

describe('readRconPasswordFromCfg', () => {
  it('finds a quoted rcon_password', () => {
    expect(readRconPasswordFromCfg(cfg('sv_hostname "x"\nrcon_password "s3cret-one"\n'))).toBe('s3cret-one');
  });

  it('finds an unquoted rcon_password and ignores commented ones', () => {
    expect(readRconPasswordFromCfg(cfg('# rcon_password "old"\nrcon_password newer\n'))).toBe('newer');
  });

  it('treats an empty or missing password as unset', () => {
    expect(readRconPasswordFromCfg(cfg('rcon_password ""\n'))).toBe('');
    expect(readRconPasswordFromCfg(cfg('sv_hostname "x"\n'))).toBe('');
  });

  it('a missing file is simply unset', () => {
    expect(readRconPasswordFromCfg(path.join(os.tmpdir(), 'does-not-exist.cfg'))).toBe('');
  });
});
