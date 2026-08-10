import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { rpc } from './rpc.js';

/**
 * Saved, re-runnable test scenarios.
 *
 * Everything else here is a primitive - do this, read that. A scenario is the
 * thing you actually want afterwards: the sequence you worked out once, with the
 * assertions that made you believe it, written down so the next change can be
 * checked against it in one call instead of twenty.
 *
 * Steps are bridge methods rather than tool names, same as batch, and for the
 * same reason: a scenario is a script for the bridge, not a transcript of a
 * conversation.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO_DIR = path.join(HERE, '..', 'scenarios');

/** Read a value out of a nested result by dot path, e.g. `result.health.body`. */
function pluck(source, dotted) {
  if (!dotted) return source;

  return dotted.split('.').reduce((value, key) => {
    if (value === undefined || value === null) return undefined;

    // Array indexing without special syntax: `rows.0.plate` reads naturally and
    // is what anyone writes first.
    return value[key];
  }, source);
}

const OPERATORS = {
  eq: (actual, expected) => actual === expected || String(actual) === String(expected),
  ne: (actual, expected) => actual !== expected,
  gt: (actual, expected) => Number(actual) > Number(expected),
  gte: (actual, expected) => Number(actual) >= Number(expected),
  lt: (actual, expected) => Number(actual) < Number(expected),
  lte: (actual, expected) => Number(actual) <= Number(expected),
  contains: (actual, expected) =>
    typeof actual === 'string'
      ? actual.includes(String(expected))
      : Array.isArray(actual)
        ? actual.some((item) => item === expected || JSON.stringify(item).includes(String(expected)))
        : JSON.stringify(actual ?? null).includes(String(expected)),
  matches: (actual, expected) => new RegExp(expected, 'i').test(String(actual)),
  truthy: (actual) => Boolean(actual),
  falsy: (actual) => !actual,
  exists: (actual) => actual !== undefined && actual !== null,
  missing: (actual) => actual === undefined || actual === null,
};

async function ensureDir() {
  await fs.mkdir(SCENARIO_DIR, { recursive: true });
}

export async function listScenarios() {
  await ensureDir();

  const files = (await fs.readdir(SCENARIO_DIR)).filter((name) => name.endsWith('.json'));
  const out = [];

  for (const file of files) {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(SCENARIO_DIR, file), 'utf8'));

      out.push({
        name: parsed.name ?? path.basename(file, '.json'),
        description: parsed.description ?? null,
        steps: parsed.steps?.length ?? 0,
        file,
      });
    } catch (error) {
      out.push({ name: path.basename(file, '.json'), broken: error.message, file });
    }
  }

  return out;
}

export async function readScenario(name) {
  await ensureDir();

  const file = path.join(SCENARIO_DIR, `${name.replace(/[^\w.\-]/g, '_')}.json`);

  try {
    return { file, scenario: JSON.parse(await fs.readFile(file, 'utf8')) };
  } catch (error) {
    if (error.code === 'ENOENT') {
      const known = (await listScenarios()).map((entry) => entry.name);

      throw new Error(`No scenario named ${name}.${known.length ? ` Known: ${known.join(', ')}` : ''}`);
    }

    throw error;
  }
}

export async function saveScenario(scenario) {
  await ensureDir();

  if (!scenario?.name) throw new Error('A scenario needs a name.');
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) throw new Error('A scenario needs at least one step.');

  const file = path.join(SCENARIO_DIR, `${scenario.name.replace(/[^\w.\-]/g, '_')}.json`);

  await fs.writeFile(file, `${JSON.stringify(scenario, null, 2)}\n`, 'utf8');

  return { file, steps: scenario.steps.length };
}

/**
 * Run a scenario and report every step and assertion.
 *
 * A failed assertion does not stop the run by default: the second failure is
 * usually the one that explains the first, and stopping at the first hides it.
 */
export async function runScenario(name, options = {}) {
  const { scenario } = await readScenario(name);
  const stopOnFailure = options.stopOnFailure === true;
  const steps = [];

  let passed = 0;
  let failed = 0;

  for (const [index, step] of scenario.steps.entries()) {
    const label = step.label ?? step.method;
    const record = { index: index + 1, label, method: step.method, assertions: [] };

    if (step.waitMs) await new Promise((resolve) => setTimeout(resolve, Math.min(step.waitMs, 30000)));

    let payload;

    try {
      payload = await rpc(step.method, step.params ?? {}, { timeoutMs: step.timeoutMs ?? 25000 });
    } catch (error) {
      record.error = error.message;
      record.ok = false;
      failed += 1;
      steps.push(record);

      if (stopOnFailure) break;

      continue;
    }

    record.ok = payload.ok !== false;
    record.error = payload.error;

    if (!record.ok && !step.expectFailure) failed += 1;
    if (step.expectFailure) record.ok = payload.ok === false;

    for (const expectation of step.expect ?? []) {
      const operator = OPERATORS[expectation.op ?? 'eq'];

      if (!operator) {
        record.assertions.push({ ok: false, detail: `unknown operator ${expectation.op}` });
        failed += 1;
        continue;
      }

      const actual = pluck(payload, expectation.path ?? 'result');
      const ok = operator(actual, expectation.value);

      record.assertions.push({
        ok,
        path: expectation.path,
        op: expectation.op ?? 'eq',
        expected: expectation.value,
        actual: typeof actual === 'object' ? JSON.stringify(actual)?.slice(0, 200) : actual,
      });

      if (ok) passed += 1;
      else failed += 1;
    }

    steps.push(record);

    if (stopOnFailure && (failed > 0)) break;
  }

  return {
    scenario: scenario.name,
    description: scenario.description,
    ran: steps.length,
    of: scenario.steps.length,
    passed,
    failed,
    steps,
  };
}
