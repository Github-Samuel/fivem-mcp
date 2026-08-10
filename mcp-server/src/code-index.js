import fs from 'node:fs/promises';
import path from 'node:path';

import { config } from './config.js';

/**
 * A static index of every declaration a FiveM resource can expose to another
 * resource: exports, net events, ox_lib callbacks, commands, NUI callbacks,
 * statebag handlers.
 *
 * The bridge can call any of these once you know the name, and the name is the
 * hard part - it lives in someone else's source, is never documented, and is the
 * single most common reason a run stalls. Grepping for it works but costs a
 * search per question; indexing once costs one walk and answers all of them.
 */

/** Directories that are never worth reading, in rough order of how much they cost. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.github', 'dist', 'build', '.next', '.yarn', '.cache',
  'stream', 'audiodirectory', 'data', 'coverage', '.vscode', '.idea',
]);

const SOURCE_EXTENSIONS = new Set(['.lua', '.js', '.jsx', '.ts', '.tsx']);

/** Skip anything enormous: a 4MB generated file has never held an export. */
const MAX_FILE_BYTES = 768 * 1024;

/**
 * What each pattern means is more useful than what it matches, so the kinds are
 * named for the question they answer:
 *   export        - callable with export_call
 *   net_event     - triggerable with fire_event
 *   callback      - invocable with ox_callback
 *   command       - runnable with interact / run_command
 *   nui_callback  - reachable only from the NUI itself, i.e. needs real input
 */
const PATTERNS = [
  { kind: 'export', re: /\bexports\(\s*['"]([\w:.\-]+)['"]/g },
  // RegisterServerEvent is the legacy alias for RegisterNetEvent and is still
  // all over older resources. Missing it made the linter report handlers that
  // plainly existed, which is the fastest way to make a linter worthless.
  { kind: 'net_event', re: /\b(?:RegisterNetEvent|RegisterServerEvent)\(\s*['"]([^'"]+)['"]/g },
  { kind: 'event_handler', re: /\bAddEventHandler\(\s*['"]([^'"]+)['"]/g },
  { kind: 'event_trigger', re: /\bTrigger(?:Server|Client|LatentServer|LatentClient)?Event\(\s*['"]([^'"]+)['"]/g },
  { kind: 'callback', re: /\blib\.callback\.register\(\s*['"]([^'"]+)['"]/g },
  { kind: 'callback_call', re: /\blib\.callback(?:\.await)?\(\s*['"]([^'"]+)['"]/g },
  { kind: 'command', re: /\b(?:RegisterCommand|lib\.addCommand)\(\s*['"]([^'"]+)['"]/g },
  { kind: 'nui_callback', re: /\bRegisterNUICallback\(\s*['"]([^'"]+)['"]/g },
  { kind: 'statebag', re: /\bAddStateBagChangeHandler\(\s*['"]([^'"]+)['"]/g },
  // A registration whose name is not a literal - `RegisterNetEvent(prefix .. n)`
  // inside a loop over a table of suffixes. Nothing static can know what names
  // those produce, so the only honest thing is to record that the resource does
  // it and stop claiming its events are unregistered.
  // Either a bare variable, or - far more common - a literal prefix
  // concatenated with a loop variable: RegisterNetEvent('res:server:' .. name).
  { kind: 'dynamic_register', re: /\b(?:RegisterNetEvent|RegisterServerEvent|AddEventHandler)\(\s*((?:['"][^'"]*['"]\s*\.\.[^,)]{0,60})|(?:[^'"\s)][^,)]{0,60}))/g },
  // Call sites of exports, as `resource:method`. Indexed so the linter can find
  // calls to exports that no longer exist - the failure mode of a renamed
  // export, which is silent until someone walks into it in-game.
  { kind: 'export_use', re: /\bexports\[['"]([\w.\-]+)['"]\]\s*[:.]\s*(\w+)\s*\(/g, join: true },
  { kind: 'export_use', re: /\bexports\.([\w]+)\s*[:.]\s*(\w+)\s*\(/g, join: true },
  // `event = 'name'` inside an options table: ox_target, qb-target, ox_lib
  // menus and most config-driven interaction all express the thing they trigger
  // this way, so this is how you find what a target zone actually fires.
  { kind: 'option_event', re: /\b(?:event|serverEvent|onSelect)\s*=\s*['"]([^'"]+)['"]/g },
];

export const KINDS = PATTERNS.map((pattern) => pattern.kind);

/** @type {{ builtAt: number, entries: any[], resources: Map<string, string>, fileCount: number } | null} */
let cache = null;

/**
 * Walk the resources tree, recording which resource each file belongs to.
 *
 * A resource is a directory containing an fxmanifest, and resources nest
 * (`[standalone]/[sd]/sd-phone`), so the *deepest* manifest above a file wins.
 */
async function collectFiles() {
  const files = [];
  const resources = new Map();
  /** name -> every directory declaring it. More than one is a real problem. */
  const duplicates = new Map();

  async function walk(dir, resource) {
    let entries;

    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const hasManifest = entries.some((entry) => entry.isFile() && /^fxmanifest\.lua$|^__resource\.lua$/i.test(entry.name));
    const current = hasManifest ? path.basename(dir) : resource;

    if (hasManifest) {
      // FXServer picks one and warns; which one it picks is not obvious from
      // the outside, so editing the wrong copy is a classic afternoon.
      if (resources.has(current)) {
        duplicates.set(current, [...(duplicates.get(current) ?? [resources.get(current)]), dir]);
      }

      resources.set(current, dir);
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;

        await walk(full, current);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        if (!current) continue;

        files.push({ file: full, resource: current });
      }
    }
  }

  await walk(config.resourcesDir, null);

  return { files, resources, duplicates };
}

async function scanFile({ file, resource }) {
  let stat;

  try {
    stat = await fs.stat(file);
  } catch {
    return [];
  }

  if (stat.size > MAX_FILE_BYTES) return [];

  let source;

  try {
    source = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }

  const lines = source.split(/\r?\n/);
  const entries = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    // Lua and JS comments both, because a commented-out event name is a lead
    // and a false positive in roughly equal measure - but a whole commented
    // block would drown the real declarations, so they are dropped.
    if (/^\s*(--|\/\/)/.test(line)) continue;

    for (const { kind, re, join } of PATTERNS) {
      re.lastIndex = 0;

      let match;

      while ((match = re.exec(line)) !== null) {
        const name = join && match[2] ? `${match[1]}:${match[2]}` : match[1];

        if (!name || name.length > 120) continue;

        entries.push({
          kind,
          name,
          resource,
          file: path.relative(config.resourcesDir, file).replaceAll('\\', '/'),
          line: index + 1,
          snippet: line.trim().slice(0, 160),
        });
      }
    }
  }

  return entries;
}

/**
 * Build (or reuse) the index.
 *
 * @param {{ refresh?: boolean, maxAgeMs?: number }} [options]
 */
export async function buildIndex(options = {}) {
  const maxAge = options.maxAgeMs ?? 5 * 60 * 1000;

  if (cache && !options.refresh && Date.now() - cache.builtAt < maxAge) return cache;

  const { files, resources, duplicates } = await collectFiles();

  // Concurrency is bounded rather than unlimited: a few thousand simultaneous
  // reads is how you turn a fast walk into an EMFILE.
  const entries = [];
  const batchSize = 64;

  for (let index = 0; index < files.length; index += batchSize) {
    const batch = await Promise.all(files.slice(index, index + batchSize).map(scanFile));

    for (const found of batch) entries.push(...found);
  }

  cache = { builtAt: Date.now(), entries, resources, duplicates, fileCount: files.length };

  return cache;
}

/**
 * Query the index.
 *
 * @param {{ kind?: string, query?: string, resource?: string, regex?: boolean, limit?: number, refresh?: boolean }} options
 */
export async function queryIndex(options = {}) {
  const index = await buildIndex({ refresh: options.refresh });
  const limit = options.limit ?? 40;

  let matcher = null;

  if (options.query) {
    matcher = options.regex
      ? new RegExp(options.query, 'i')
      : { test: (value) => value.toLowerCase().includes(options.query.toLowerCase()) };
  }

  const seen = new Set();
  const results = [];
  let matched = 0;

  for (const entry of index.entries) {
    if (options.kind && entry.kind !== options.kind) continue;
    if (options.resource && entry.resource !== options.resource) continue;
    if (matcher && !matcher.test(entry.name)) continue;

    matched += 1;

    // The same event is registered and handled on both sides of most resources;
    // one row per declaration site is right, one per identical line is not.
    const key = `${entry.kind}:${entry.name}:${entry.file}:${entry.line}`;

    if (seen.has(key)) continue;

    seen.add(key);

    if (results.length < limit) results.push(entry);
  }

  return {
    matched,
    returned: results.length,
    indexedFiles: index.fileCount,
    indexedResources: index.resources.size,
    builtAt: new Date(index.builtAt).toISOString(),
    results,
  };
}

/** Absolute path of a resource directory, or null. */
export async function resourcePath(name) {
  const index = await buildIndex();

  return index.resources.get(name) ?? null;
}

/** Every source file of a resource, as resource-relative paths. */
export async function resourceFiles(name, extension = '.lua') {
  const root = await resourcePath(name);

  if (!root) return null;

  const out = [];

  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;

        await walk(path.join(dir, entry.name));
      } else if (!extension || path.extname(entry.name).toLowerCase() === extension) {
        out.push(path.relative(root, path.join(dir, entry.name)).replaceAll('\\', '/'));
      }
    }
  }

  await walk(root);

  return out;
}

/** Parse the handful of manifest fields worth reporting. */
export async function readManifest(name) {
  const root = await resourcePath(name);

  if (!root) return null;

  let source;

  try {
    source = await fs.readFile(path.join(root, 'fxmanifest.lua'), 'utf8');
  } catch {
    return { root, missingManifest: true };
  }

  const single = (key) => source.match(new RegExp(`^\\s*${key}\\s+['"]([^'"]+)['"]`, 'm'))?.[1] ?? null;

  const list = (key) => {
    const block = source.match(new RegExp(`${key}\\s*\\{([\\s\\S]*?)\\}`, 'm'))?.[1];

    if (!block) {
      const one = source.match(new RegExp(`^\\s*${key}\\s+['"]([^'"]+)['"]`, 'm'))?.[1];

      return one ? [one] : [];
    }

    return [...block.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
  };

  return {
    root,
    name: single('name') ?? name,
    version: single('version'),
    author: single('author'),
    description: single('description'),
    fxVersion: single('fx_version'),
    game: single('game'),
    lua54: single('lua54'),
    dependencies: list('dependencies'),
    sharedScripts: list('shared_scripts?'),
    clientScripts: list('client_scripts?'),
    serverScripts: list('server_scripts?'),
    uiPage: single('ui_page'),
  };
}
