import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { lockShared, sharedFiles, unlockShared } from '../src/sandbox/settings.js';

let root;
let state;
let files;

const writable = (file) => Boolean(fs.statSync(file).mode & 0o200);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-settings-'));
  state = path.join(root, 'state');
  const citizen = path.join(root, 'CitizenFX');
  fs.mkdirSync(citizen);
  files = sharedFiles({ APPDATA: root });
  fs.writeFileSync(files[0], '<Settings>\r\n  <ScreenWidth value="1920" />\r\n</Settings>');
  fs.writeFileSync(files[1], 'seta foo "1"\r\n');
});

afterEach(() => {
  for (const file of files) if (fs.existsSync(file)) fs.chmodSync(file, 0o666);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('shared settings lock', () => {
  it('points at the two files the second client shares', () => {
    expect(files.map((f) => path.basename(f))).toEqual(['gta5_settings.xml', 'fivem.cfg']);
  });

  it('makes both read-only and back again, leaving the content alone', () => {
    const before = files.map((f) => fs.readFileSync(f, 'utf8'));
    expect(lockShared(state, files).locked).toHaveLength(2);
    expect(files.every((f) => !writable(f))).toBe(true);
    expect(() => fs.writeFileSync(files[0], 'clobbered')).toThrow();

    expect(unlockShared(state)).toEqual({ unlocked: files, restored: [] });
    expect(files.every(writable)).toBe(true);
    expect(files.map((f) => fs.readFileSync(f, 'utf8'))).toEqual(before);
  });

  it('puts a file back when it changed anyway, keeping the changed one aside', () => {
    const original = fs.readFileSync(files[0], 'utf8');
    lockShared(state, files);
    fs.chmodSync(files[0], 0o666);
    fs.writeFileSync(files[0], '<Settings><ScreenWidth value="3440" /></Settings>');

    expect(unlockShared(state).restored).toEqual([files[0]]);
    expect(fs.readFileSync(files[0], 'utf8')).toBe(original);
    expect(fs.readdirSync(path.join(state, 'locked')).some((name) => name.includes('.changed-'))).toBe(true);
  });

  it('leaves a file the owner had made read-only read-only', () => {
    fs.chmodSync(files[1], 0o444);
    lockShared(state, files);
    unlockShared(state);
    expect(writable(files[0])).toBe(true);
    expect(writable(files[1])).toBe(false);
  });

  it('does nothing without a lock, and a second unlock is a no-op', () => {
    expect(unlockShared(state)).toEqual({ unlocked: [], restored: [] });
    lockShared(state, files);
    unlockShared(state);
    expect(unlockShared(state)).toEqual({ unlocked: [], restored: [] });
  });

  it('skips a file that does not exist', () => {
    fs.rmSync(files[1]);
    expect(lockShared(state, files)).toEqual({ locked: [files[0]], skipped: [files[1]] });
    unlockShared(state);
  });
});
