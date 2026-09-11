// Drive a sequence of fivem-mcp tool calls through ONE persistent server process.
// Stateful pairs (exec_async/job_poll, watch_events/watch_poll, snapshot save/restore,
// the CDP session, log cursors) only behave correctly inside a single process.
//
// Usage: node run-suite.mjs <suite.json> [--full]
//   suite.json = [ { "tool": "state", "args": {}, "note": "...", "expect": "substring" }, ... ]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

// Resolved from this file, not hardcoded, so a clone works wherever it lands.
const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const [, , suitePath, ...flags] = process.argv;
const FULL = flags.includes('--full');
const CAP = FULL ? 100000 : 700;

const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [ENTRY],
  stderr: 'inherit',
  // FIVEM_* overrides from the shell reach the server, as they do from .mcp.json.
  env: process.env,
});
const client = new Client({ name: 'suite', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();
const known = new Set(tools.map((t) => t.name));

let pass = 0;
let fail = 0;
const failures = [];
const vars = {};

// {{name}} in any string arg is replaced by a value captured from an earlier step,
// which is what makes exec_async -> job_poll and spawn -> delete testable in one pass.
const substitute = (value) => {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{(\w+)\}\}$/);
    if (whole) {
      const raw = vars[whole[1]];
      return /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
    }
    return value.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
  }
  return value;
};

for (const step of suite) {
  const label = step.note ? `${step.tool} [${step.note}]` : step.tool;

  if (!known.has(step.tool)) {
    console.log(`SKIP ${label} -- not registered`);
    continue;
  }

  const started = Date.now();
  let text = '';
  let isError = false;

  try {
    const result = await client.callTool({ name: step.tool, arguments: substitute(step.args ?? {}) });
    isError = Boolean(result.isError);
    text = result.content
      .map((p) => (p.type === 'text' ? p.text : `[${p.type} ${p.mimeType ?? ''} ${p.data?.length ?? 0}b64]`))
      .join('\n');
  } catch (err) {
    isError = true;
    text = `THREW: ${err.message}`;
  }

  const ms = Date.now() - started;
  let ok = !isError;
  let why = isError ? 'isError' : '';

  if (ok && step.expect && !text.includes(step.expect)) {
    ok = false;
    why = `missing expect ${JSON.stringify(step.expect)}`;
  }
  if (step.expectFail) {
    ok = isError || (step.expect ? text.includes(step.expect) : true);
    why = ok ? '' : 'expected a failure, got success';
  }

  // capture: { "varName": "regex with one group" }
  for (const [name, pattern] of Object.entries(step.capture ?? {})) {
    const m = text.match(new RegExp(pattern));
    if (m) vars[name] = m[1];
    else console.log(`     !! capture ${name} found nothing for /${pattern}/`);
  }

  const flat = text.replace(/\s+/g, ' ').trim();
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label} (${ms}ms)${why ? ` <${why}>` : ''}\n     ${flat.slice(0, CAP)}${flat.length > CAP ? ' ...' : ''}`);

  if (ok) pass++;
  else {
    fail++;
    failures.push(label);
  }

  if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
}

console.log(`\n==== ${pass} passed, ${fail} failed`);
if (failures.length) console.log(`FAILED: ${failures.join(', ')}`);

await client.close();
process.exit(0);
