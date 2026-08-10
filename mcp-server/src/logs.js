import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

const CHANNELS = {
  server: {
    dir: () => config.serverLogDir,
    prefix: () => config.serverLogPrefix,
    label: 'server console',
  },
  client: {
    dir: () => config.clientLogDir,
    prefix: () => 'CitizenFX_log_',
    label: 'client (F8) console',
  },
};

/**
 * Byte offset per channel, so a read returns only what appeared since the last
 * one. Held in memory: the cursor is only meaningful within a session, and a
 * fresh process should start from a tail rather than resurrect a stale offset.
 *
 * @type {Map<string, { file: string, offset: number }>}
 */
const cursors = new Map();

/** Anything that means "a script broke", across both log dialects. */
const ERROR_PATTERNS = [/\[\s*error\s*\]/i, /SCRIPT ERROR/i, /\bunhandled\b/i, /stack traceback/i];
const WARNING_PATTERNS = [/\[\s*warning\s*\]/i];

/**
 * Stack frames that belong to the error above them. FiveM prints these as
 * `> fn (@resource/file.lua:12)`, either at the start of the line or after the
 * log prefix - without capturing them an error arrives with no location.
 */
const CONTINUATION = /(^\s*>|\]\s*>\s)/;

async function newestLogFile(dir, prefix) {
  let entries;

  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    throw new Error(`Cannot read log directory ${dir} (${error.code ?? error.message})`);
  }

  const matches = entries.filter((name) => name.startsWith(prefix) && name.endsWith('.log'));

  if (matches.length === 0) {
    throw new Error(`No ${prefix}*.log files in ${dir}`);
  }

  const stats = await Promise.all(
    matches.map(async (name) => {
      const file = path.join(dir, name);
      const stat = await fs.stat(file);

      return { file, name, mtimeMs: stat.mtimeMs, size: stat.size };
    }),
  );

  stats.sort((a, b) => b.mtimeMs - a.mtimeMs);

  return stats[0];
}

/** Read a byte range as UTF-8. */
async function readRange(file, start, end) {
  if (end <= start) return '';

  const handle = await fs.open(file, 'r');

  try {
    const length = end - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);

    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Keep only error lines and the stack frames hanging off them.
 */
function keepErrors(lines, includeWarnings) {
  const patterns = includeWarnings ? [...ERROR_PATTERNS, ...WARNING_PATTERNS] : ERROR_PATTERNS;
  const kept = [];

  let trailing = false;

  for (const line of lines) {
    if (patterns.some((pattern) => pattern.test(line))) {
      kept.push(line);
      trailing = true;
    } else if (trailing && CONTINUATION.test(line)) {
      kept.push(line);
    } else {
      trailing = false;
    }
  }

  return kept;
}

/**
 * Read a console log.
 *
 * @param {'server'|'client'} channel
 * @param {{ mode?: 'new'|'tail', lines?: number, onlyErrors?: boolean, includeWarnings?: boolean, filter?: string }} options
 */
export async function readLog(channel, options = {}) {
  const { mode = 'new', lines = 200, onlyErrors = false, includeWarnings = false, filter } = options;

  const spec = CHANNELS[channel];
  if (!spec) throw new Error(`Unknown log channel: ${channel}`);

  const newest = await newestLogFile(spec.dir(), spec.prefix());
  const cursor = cursors.get(channel);

  let start = 0;
  let note = null;

  if (mode === 'tail') {
    // Bounded window off the end - enough for any plausible `lines` value
    // without paging in a multi-megabyte file.
    start = Math.max(0, newest.size - 512 * 1024);
  } else if (!cursor) {
    start = Math.max(0, newest.size - 64 * 1024);
    note = 'First read of this session - showing the tail. Later reads return only new output.';
  } else if (cursor.file !== newest.file) {
    // A new log file means FXServer (or the game) restarted since we last
    // looked, which is itself information worth surfacing.
    start = 0;
    note = `New log file detected (${path.basename(newest.file)}) - the ${channel} restarted since the last read.`;
  } else if (newest.size < cursor.offset) {
    start = 0;
    note = 'Log file shrank (rotated or truncated) - reading from the top.';
  } else {
    start = cursor.offset;
  }

  const raw = await readRange(newest.file, start, newest.size);

  cursors.set(channel, { file: newest.file, offset: newest.size });

  let content = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);

  if (onlyErrors) content = keepErrors(content, includeWarnings);
  if (filter) {
    const needle = filter.toLowerCase();
    content = content.filter((line) => line.toLowerCase().includes(needle));
  }
  if (mode === 'tail') content = content.slice(-lines);

  let text = content.join('\n');
  let truncated = false;

  if (text.length > config.maxLogChars) {
    // Keep the end: the most recent output is what the current change caused.
    text = text.slice(-config.maxLogChars);
    truncated = true;
  }

  return {
    channel,
    label: spec.label,
    file: path.basename(newest.file),
    lineCount: content.length,
    bytesScanned: newest.size - start,
    note,
    truncated,
    text,
  };
}

/** Move a channel's cursor to the end without returning anything. */
export async function markLogRead(channel) {
  const spec = CHANNELS[channel];
  if (!spec) throw new Error(`Unknown log channel: ${channel}`);

  const newest = await newestLogFile(spec.dir(), spec.prefix());
  cursors.set(channel, { file: newest.file, offset: newest.size });

  return { channel, file: path.basename(newest.file), offset: newest.size };
}
