import { buildIndex } from './code-index.js';

/**
 * A linter for a whole FiveM server, built on the code index.
 *
 * The failures it looks for share a shape: they are silent. A `TriggerEvent`
 * naming an event nobody registered does nothing at all - no error, no log line,
 * just a feature that quietly never happens. Same for a callback awaited but
 * never registered (which hangs until timeout) and an export that was renamed
 * out from under its callers. None of these produce a stack trace, so none of
 * them are findable by reading logs; they are only findable by comparing every
 * call site against every declaration, which is exactly what the index is.
 */

/**
 * Events the engine, the framework or a base resource raise natively.
 *
 * Anything here is triggered by C++ or by a resource whose registration the
 * index cannot see, so it must never be reported as unregistered. The list is
 * deliberately generous: a false positive here costs trust in the whole tool.
 */
const ENGINE_EVENTS = new Set([
  'playerConnecting', 'playerJoining', 'playerDropped', 'playerEnteredScope', 'playerLeftScope',
  'entityCreated', 'entityCreating', 'entityRemoved', 'gameEventTriggered', 'weaponDamageEvent',
  'explosionEvent', 'vehicleComponentControlEvent', 'clientGameTypeStart', 'ptFxEvent',
  'onResourceStart', 'onResourceStop', 'onResourceStarting', 'onResourceListRefresh',
  'onServerResourceStart', 'onServerResourceStop', 'onClientResourceStart', 'onClientResourceStop',
  'onPlayerJoining', 'onPlayerDropped', 'rconCommand', 'hostingSession', 'hostedSession',
  'HostedSession', 'playerSpawned', 'baseevents:enteredVehicle', 'baseevents:leftVehicle',
  'baseevents:onPlayerDied', 'baseevents:onPlayerKilled', 'baseevents:onPlayerWasted',
  'txAdmin:events:scheduledRestart', 'txAdmin:events:serverShuttingDown', 'txAdmin:events:playerKicked',
  'txAdmin:events:playerBanned', 'txAdmin:events:playerWarned', 'txAdmin:events:announcement',
  'txAdmin:events:healedPlayer', 'txcl:', '__cfx_internal:',
  // The cfx-default system resources talk to the engine, not to each other.
  'sessionHostResult', 'onClientGameTypeStart', 'onClientMapStart', 'onClientMapStop',
  'onMapStart', 'onMapStop', 'mapmanager:roundEnded', 'getMapDirectives',
]);

/** Prefixes whose registration is generated at runtime rather than written down. */
const DYNAMIC_PREFIXES = [
  '__ox_cb_',       // ox_lib callbacks register their reply channel per call
  '__cfx_',
  'ox_lib:',
  'esx:',           // present in compatibility shims that are usually stopped
  'QBCore:',
  'qb-',
];

function isDynamic(name) {
  if (ENGINE_EVENTS.has(name)) return true;

  return DYNAMIC_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    [...ENGINE_EVENTS].some((engine) => engine.endsWith(':') && name.startsWith(engine));
}

/**
 * Multi-framework shims, which are supposed to call things that do not exist.
 *
 * A `bridge/` folder's whole job is to speak to whichever inventory or core is
 * installed, so on any given box most of it is dead by design. Reporting that as
 * breakage is not just noise, it is wrong.
 */
const SHIM_PATH = /(^|\/)(bridge|bridges|compat|compatability|compatibility|framework|frameworks|integrations?)(\/|$)/i;

/**
 * Build sources rather than runtime code.
 *
 * ox_lib ships the TypeScript its Lua is generated from under `package/`. Those
 * files call exports that the generated Lua registers in a loop, so they look
 * like calls into nothing while being perfectly correct.
 */
const BUILD_SOURCE = /(^|\/)(package|src\/types|typings)(\/|$)/i;

/**
 * The namespace an event belongs to, by the universal `resource:side:action`
 * convention.
 *
 * This is the filter that makes the whole check usable. An unregistered
 * `esx_society:getSociety` means ESX is not installed - true, and uninteresting.
 * An unregistered `sd-bobcat:server:changeState` when sd-bobcat *is* installed
 * means that resource lost a handler, which is a real bug. Same check, and the
 * difference between them is entirely whether the namespace names something on
 * this box.
 */
function namespaceOf(name) {
  const head = name.split(':')[0];

  return head && head !== name ? head : null;
}

/**
 * Run the checks.
 *
 * @param {{ resource?: string, checks?: string[], limit?: number, refresh?: boolean }} options
 */
export async function lint(options = {}) {
  const index = await buildIndex({ refresh: options.refresh });
  const wanted = options.checks?.length ? new Set(options.checks) : null;
  const limit = options.limit ?? 40;

  const declared = {
    event: new Set(),
    callback: new Set(),
    export: new Map(),
    command: new Set(),
  };

  /** Resources that build event names at runtime, and so cannot be judged. */
  const dynamicRegistrars = new Set();

  for (const entry of index.entries) {
    if (entry.kind === 'dynamic_register') dynamicRegistrars.add(entry.resource);
    else if (entry.kind === 'net_event' || entry.kind === 'event_handler') declared.event.add(entry.name);
    else if (entry.kind === 'callback') declared.callback.add(entry.name);
    else if (entry.kind === 'command') declared.command.add(entry.name);
    else if (entry.kind === 'export') {
      if (!declared.export.has(entry.resource)) declared.export.set(entry.resource, new Set());

      declared.export.get(entry.resource).add(entry.name);
    }
  }

  const findings = [];
  const add = (check, severity, entry, message) => {
    if (wanted && !wanted.has(check)) return;

    findings.push({
      check,
      severity,
      resource: entry.resource,
      name: entry.name,
      file: entry.file,
      line: entry.line,
      message,
    });
  };

  // A resource that is not running cannot be broken in a way that matters
  // today, and this box carries a whole bundled second server under
  // [standalone]/ImmenseFiveM. Without this filter its ~400 dormant resources
  // supply most of the findings and bury the live ones.
  const live = options.startedResources ?? null;
  const includeShims = options.includeShims === true;
  const includeUninstalled = options.includeUninstalled === true;

  // When a resource exists twice, only the canonical copy counts. Otherwise a
  // dormant duplicate contributes findings under the live resource's name, and
  // every one of them points at a file the server never loads.
  const canonicalRoot = new Map();

  for (const [name, dir] of index.resources) {
    canonicalRoot.set(name, dir.replace(/^.*resources[\\/]/, '').replaceAll('\\', '/'));
  }

  const relevant = (entry) => {
    if (!includeShims && (SHIM_PATH.test(entry.file) || BUILD_SOURCE.test(entry.file))) return false;

    // The stock CFX resources are the platform, not the server's code. They
    // talk to the engine in ways no index can see, and nobody is going to fix
    // mapmanager, so linting them is pure noise.
    if (!options.allResources && entry.file.startsWith('[cfx-default]')) return false;

    const root = canonicalRoot.get(entry.resource);
    if (root && !entry.file.startsWith(root)) return false;

    if (options.resource) return entry.resource === options.resource;
    if (live && !live.has(entry.resource)) return false;

    return true;
  };

  /** True when the name points at something that exists here to be broken. */
  const installed = (name) => {
    const namespace = namespaceOf(name);

    if (!namespace) return true;
    if (!index.resources.has(namespace)) return false;

    return !live || live.has(namespace);
  };

  let suppressed = 0;

  for (const entry of index.entries) {
    if (!relevant(entry)) continue;

    const targetsSomethingHere = includeUninstalled || installed(entry.name);

    // If the resource that should own this event registers *any* of its events
    // dynamically, a static index cannot prove the name is missing. Reporting it
    // anyway is how a linter earns the reputation of crying wolf.
    if (entry.kind === 'event_trigger' || entry.kind === 'option_event') {
      const owner = namespaceOf(entry.name) ?? entry.resource;

      if (!options.includeDynamic && (dynamicRegistrars.has(owner) || dynamicRegistrars.has(entry.resource))) {
        if (!declared.event.has(entry.name) && !isDynamic(entry.name) && targetsSomethingHere) suppressed += 1;

        continue;
      }
    }

    if (entry.kind === 'event_trigger' && !declared.event.has(entry.name) && !isDynamic(entry.name) && targetsSomethingHere) {
      // Two different situations wear the same shape. `sd-phone:server:doThing`
      // fired from sd-phone is one half of a resource calling its own other
      // half, and a missing handler there is a broken feature. But
      // `ox_doorlock:stateChanged` fired from ox_doorlock is a public broadcast
      // for anyone who cares to listen, and nobody listening is normal. The
      // side marker in the name is what separates them.
      const internal = /:(server|client|sv|cl):/.test(entry.name) || namespaceOf(entry.name) !== entry.resource;

      if (internal) {
        add('unregistered-event', 'error', entry, 'triggered here, but no RegisterNetEvent or AddEventHandler anywhere declares it');
      } else {
        add('unconsumed-event', 'info', entry, 'broadcast for other resources, but nothing on this box listens for it - normal for a public API event');
      }
    }

    // A name ending in a separator is the literal half of a concatenation -
    // `lib.callback.await('res:server:' .. action)` - so the real name is
    // computed and unknowable from here.
    const truncated = /[:._-]$/.test(entry.name);

    if (entry.kind === 'callback_call' && !truncated && !declared.callback.has(entry.name) && !isDynamic(entry.name) && targetsSomethingHere) {
      add('missing-callback', 'error', entry, 'awaited here, but no lib.callback.register declares it - this call will hang until it times out');
    }

    if (entry.kind === 'option_event' && !declared.event.has(entry.name) && !isDynamic(entry.name) && targetsSomethingHere) {
      add('unregistered-option-event', 'warning', entry, 'wired to a target or menu option, but nothing registers it - selecting the option will do nothing');
    }

    if (entry.kind === 'export_use') {
      const [resource, method] = entry.name.split(':');
      const exports = declared.export.get(resource);
      const present = index.resources.has(resource) && (!live || live.has(resource));

      // Only judge resources that exist here and export something. A call into
      // an uninstalled resource is a missing dependency, not a broken export,
      // and a resource with no indexed exports at all is one whose exports are
      // built dynamically - unjudgeable either way.
      if (present && exports && exports.size > 0 && !exports.has(method)) {
        add('missing-export', 'error', entry, `calls ${resource}:${method}, which that resource does not export`);
      }
    }
  }

  if (!wanted || wanted.has('duplicate-resource')) {
    for (const [name, paths] of index.duplicates ?? []) {
      if (options.resource && name !== options.resource) continue;
      if (live && !live.has(name) && !options.resource) continue;

      findings.push({
        check: 'duplicate-resource',
        severity: 'warning',
        resource: name,
        name,
        file: paths.map((entry) => entry.replace(/^.*resources[\\/]/, '')).join('  |  '),
        line: 0,
        message: 'declared in more than one directory - FXServer picks one and editing the other does nothing',
      });
    }
  }

  // Same finding at many call sites is one problem, not thirty. Grouping by
  // name keeps a single typo from filling the whole report.
  const grouped = new Map();

  for (const finding of findings) {
    const key = `${finding.check}:${finding.name}`;

    if (!grouped.has(key)) grouped.set(key, { ...finding, occurrences: [] });

    grouped.get(key).occurrences.push(`${finding.file}:${finding.line}`);
  }

  const results = [...grouped.values()].sort(
    (a, b) =>
      ({ error: 0, warning: 1, info: 2 }[a.severity] - { error: 0, warning: 1, info: 2 }[b.severity]) ||
      b.occurrences.length - a.occurrences.length,
  );

  const counts = {};
  for (const finding of results) counts[finding.check] = (counts[finding.check] ?? 0) + 1;

  return {
    scanned: { files: index.fileCount, resources: index.resources.size },
    total: results.length,
    suppressed,
    counts,
    findings: results.slice(0, limit),
    truncated: Math.max(0, results.length - limit),
  };
}

export const CHECKS = [
  'unregistered-event',
  'unconsumed-event',
  'missing-callback',
  'unregistered-option-event',
  'missing-export',
  'duplicate-resource',
];
