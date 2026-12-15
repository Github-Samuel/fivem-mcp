import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The second client keeps its own kvs, cache and ROS id, but reads and writes
 * the owner's `gta5_settings.xml` and `fivem.cfg`. A GTA that finds the saved
 * display mode invalid saves its own defaults over them (on 2026-12-15 the bot
 * on the iGPU turned the owner's windowed 1920x1080 @ 240 into borderless
 * 3440x1440 @ 60). So both are read-only while the bot lives, with a copy kept
 * to put back if anything gets through anyway.
 *
 * The lock is recorded in a file, so a daemon that died mid-run can undo it on
 * its next start instead of leaving the owner unable to save settings.
 */

const SHARED = ['gta5_settings.xml', 'fivem.cfg'];
const MARKER = 'locked.json';

export function sharedFiles(env = process.env) {
  const dir = path.join(env.APPDATA ?? '', 'CitizenFX');
  return SHARED.map((name) => path.join(dir, name));
}

function hash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function writable(file) {
  return Boolean(fs.statSync(file).mode & 0o200);
}

/** @returns {{locked: string[], skipped: string[]}} */
export function lockShared(stateDir, files = sharedFiles()) {
  const backups = path.join(stateDir, 'locked');
  fs.mkdirSync(backups, { recursive: true });

  const entries = [];
  const skipped = [];

  for (const file of files) {
    if (!fs.existsSync(file)) {
      skipped.push(file);
      continue;
    }

    const backup = path.join(backups, path.basename(file));
    fs.copyFileSync(file, backup);

    const wasWritable = writable(file);
    if (wasWritable) fs.chmodSync(file, 0o444);
    entries.push({ file, backup, hash: hash(file), wasWritable });
  }

  fs.writeFileSync(path.join(stateDir, MARKER), JSON.stringify({ at: new Date().toISOString(), entries }, null, 2));
  return { locked: entries.map((e) => e.file), skipped };
}

/**
 * Writable again, and put back from the copy if it changed anyway (the
 * changed version is kept beside the copy, for a look).
 *
 * @returns {{unlocked: string[], restored: string[]}}
 */
export function unlockShared(stateDir) {
  const marker = path.join(stateDir, MARKER);
  if (!fs.existsSync(marker)) return { unlocked: [], restored: [] };

  const { entries = [] } = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const unlocked = [];
  const restored = [];

  for (const entry of entries) {
    if (!fs.existsSync(entry.file)) {
      if (fs.existsSync(entry.backup)) {
        fs.copyFileSync(entry.backup, entry.file);
        restored.push(entry.file);
      }
      continue;
    }

    fs.chmodSync(entry.file, 0o666);
    unlocked.push(entry.file);

    if (hash(entry.file) !== entry.hash && fs.existsSync(entry.backup)) {
      fs.copyFileSync(entry.file, `${entry.backup}.changed-${Date.now()}`);
      fs.copyFileSync(entry.backup, entry.file);
      restored.push(entry.file);
    }

    if (!entry.wasWritable) fs.chmodSync(entry.file, 0o444);
  }

  fs.rmSync(marker);
  return { unlocked, restored };
}
