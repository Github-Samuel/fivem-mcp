import { z } from 'zod';

import { READ_ONLY, MUTATES, text, fail, call, defined } from '../helpers.js';
import { lint, CHECKS } from '../lint.js';
import { listScenarios, readScenario, saveScenario, runScenario } from '../scenario.js';
import { saveBaseline, listBaselines, compareToBaseline } from '../visual.js';
import { readLog } from '../logs.js';

/**
 * Tools that check work rather than do it: the linter, saved scenarios, visual
 * regression, and the two lookups (schema, ACE) that turn a guess into a fact.
 */
export function registerQuality(server) {
  server.registerTool(
    'lint',
    {
      title: 'Find silent breakage across every resource',
      description:
        "Cross-check every call site on the box against every declaration and report the mismatches: events triggered but never registered, ox_lib callbacks awaited but never registered, exports called on resources that do not export them, target and menu options wired to nothing, and resources that exist in two directories. These failures are all silent - a TriggerEvent for an event nobody registered produces no error and no log line, just a feature that quietly never happens - so they cannot be found by reading logs. Needs neither the server nor the game.",
      inputSchema: {
        resource: z.string().optional().describe('Restrict to one resource. Omit to scan everything.'),
        checks: z.array(z.enum(CHECKS)).optional().describe('Only these checks.'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 40.'),
        refresh: z.boolean().optional().describe('Rebuild the index first.'),
        allResources: z.boolean().optional().describe('Include resources that are not started. Off by default - a dormant copy of another server cannot be broken today.'),
        includeShims: z.boolean().optional().describe('Include bridge/compat folders, which are supposed to call things that are not installed.'),
        includeUninstalled: z.boolean().optional().describe('Include calls into frameworks this box does not have (ESX, tgiann, lb-phone).'),
        includeDynamic: z.boolean().optional().describe('Include resources that register event names at runtime, where a static check cannot prove anything.'),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        // Which resources are actually running is the single most effective
        // filter available, so it is fetched rather than guessed - and the lint
        // still runs, less precisely, when the server is down.
        let startedResources = null;
        let liveNote = null;

        if (!args.allResources) {
          const listed = await call('server.resources', {});

          if (listed.isError) {
            liveNote = 'Server unreachable, so dormant resources could not be excluded - expect noise from anything not running.';
          } else {
            const body = listed.content[0].text;
            const parsed = JSON.parse(body.slice(body.indexOf('[')));

            startedResources = new Set(parsed.filter((entry) => entry.state === 'started').map((entry) => entry.name));
          }
        }

        const report = await lint({ ...args, startedResources });

        if (report.total === 0) {
          return text(`Clean. Scanned ${report.scanned.files} files across ${report.scanned.resources} resources.`);
        }

        const lines = [
          `${report.total} finding(s)${startedResources ? ` across ${startedResources.size} started resources` : ` across ${report.scanned.resources} resources`} (${report.scanned.files} files indexed).`,
          liveNote,
          Object.entries(report.counts).map(([check, count]) => `  ${check}: ${count}`).join('\n'),
          '',
        ].filter(Boolean);

        for (const finding of report.findings) {
          lines.push(
            `[${finding.severity}] ${finding.check}  ${finding.name}`,
            `    ${finding.resource} - ${finding.message}`,
            `    ${finding.occurrences.slice(0, 4).join(', ')}${finding.occurrences.length > 4 ? ` (+${finding.occurrences.length - 4} more)` : ''}`,
            '',
          );
        }

        if (report.truncated) lines.push(`… ${report.truncated} more, raise limit to see them.`);

        return text(lines.join('\n'));
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'scenario',
    {
      title: 'Saved, re-runnable test scenarios',
      description:
        'Record a sequence of bridge calls with assertions, save it under a name, and re-run the whole thing in one call. This is what turns ad-hoc poking into a regression suite: after any change, run the suite instead of remembering the twenty steps that proved it worked last time. Steps name raw bridge methods, as batch does.',
      inputSchema: {
        action: z.enum(['run', 'list', 'show', 'save']).optional().describe('Default run.'),
        name: z.string().optional(),
        stopOnFailure: z.boolean().optional().describe('Default false - the second failure usually explains the first.'),
        scenario: z
          .object({
            name: z.string(),
            description: z.string().optional(),
            steps: z.array(
              z.object({
                label: z.string().optional(),
                method: z.string().describe('Bridge method, e.g. "server.give_item".'),
                params: z.record(z.any()).optional(),
                waitMs: z.number().int().optional().describe('Pause before this step.'),
                timeoutMs: z.number().int().optional(),
                expectFailure: z.boolean().optional().describe('This step is supposed to fail.'),
                expect: z
                  .array(
                    z.object({
                      path: z.string().optional().describe('Dot path into the reply, e.g. "result.health.body". Arrays index numerically: "result.rows.0.plate".'),
                      op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'matches', 'truthy', 'falsy', 'exists', 'missing']).optional(),
                      value: z.any().optional(),
                    }),
                  )
                  .optional(),
              }),
            ),
          })
          .optional()
          .describe('With action save.'),
      },
      annotations: MUTATES,
    },
    async ({ action = 'run', name, stopOnFailure, scenario }) => {
      try {
        if (action === 'list') {
          const all = await listScenarios();

          if (all.length === 0) return text('No scenarios saved yet. Create one with action save.');

          return text(all.map((entry) => `  ${entry.name.padEnd(28)} ${entry.steps} steps  ${entry.description ?? ''}`).join('\n'));
        }

        if (action === 'save') {
          if (!scenario) return fail('Pass a scenario object to save.');

          const saved = await saveScenario(scenario);

          return text(`Saved ${scenario.name} (${saved.steps} steps) to ${saved.file}`);
        }

        if (!name) return fail('name is required.');

        if (action === 'show') {
          const { scenario: found, file } = await readScenario(name);

          return text(`${file}\n\n${JSON.stringify(found, null, 2)}`);
        }

        const report = await runScenario(name, { stopOnFailure });

        const lines = [
          `${report.scenario}: ${report.failed === 0 ? 'PASS' : 'FAIL'} - ${report.passed} assertion(s) passed, ${report.failed} failed, ${report.ran}/${report.of} steps ran.`,
          report.description ? `  ${report.description}` : null,
          '',
        ].filter(Boolean);

        for (const step of report.steps) {
          lines.push(`${step.ok ? ' ok ' : 'FAIL'} ${step.index}. ${step.label}${step.error ? ` - ${step.error}` : ''}`);

          for (const assertion of step.assertions) {
            // truthy/exists and friends take no operand, and printing
            // "exists undefined" reads like a bug in the runner.
            const operand = assertion.expected === undefined ? '' : ` ${JSON.stringify(assertion.expected)}`;

            lines.push(
              `       ${assertion.ok ? 'ok  ' : 'FAIL'} ${assertion.path ?? 'result'} ${assertion.op}${operand}${assertion.ok ? '' : `  (got ${JSON.stringify(assertion.actual)})`}`,
            );
          }
        }

        return text(lines.join('\n'));
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'watch_log',
    {
      title: 'Wait for a log line',
      description:
        'Poll a console until a pattern appears, then return the matching lines. The right way to wait out anything whose completion is announced rather than returned: restart a resource and wait for it to say it is ready, or for it to say it failed - instead of sleeping a guessed number of seconds and reading afterwards.',
      inputSchema: {
        pattern: z.string().describe('Case-insensitive regular expression.'),
        source: z.enum(['server', 'client']).optional().describe('Default server.'),
        timeoutMs: z.number().int().min(1000).max(120000).optional().describe('Default 20000.'),
        intervalMs: z.number().int().min(200).max(5000).optional().describe('Default 700.'),
        failPattern: z.string().optional().describe('Return early if this appears first, e.g. "SCRIPT ERROR".'),
      },
      annotations: READ_ONLY,
    },
    async ({ pattern, source = 'server', timeoutMs = 20000, intervalMs = 700, failPattern }) => {
      try {
        const wanted = new RegExp(pattern, 'i');
        const unwanted = failPattern ? new RegExp(failPattern, 'i') : null;
        const deadline = Date.now() + timeoutMs;
        const seen = [];

        // Prime the cursor so only output produced from here on is considered -
        // otherwise the pattern matches something from ten minutes ago and the
        // wait returns instantly with the wrong answer.
        await readLog(source, { mode: 'new' });

        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs));

          const chunk = await readLog(source, { mode: 'new' });
          const lines = chunk.text.split('\n').filter(Boolean);

          seen.push(...lines);

          const failed = unwanted && lines.filter((line) => unwanted.test(line));

          if (failed?.length) {
            return fail([`Fail pattern matched first:`, ...failed.slice(0, 20)].join('\n'));
          }

          const hits = lines.filter((line) => wanted.test(line));

          if (hits.length) {
            return text([`Matched after ${Math.round((timeoutMs - (deadline - Date.now())) / 1000)}s:`, '', ...hits.slice(0, 30)].join('\n'));
          }
        }

        return fail(
          [`Nothing matched /${pattern}/ in the ${source} console within ${timeoutMs}ms.`, '', 'Last lines seen:', ...seen.slice(-15)].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'db_schema',
    {
      title: 'Database schema',
      description:
        'Tables, columns and types from the live database. Stops column names being guesswork before writing a query, and shows at a glance which resource owns which tables.',
      inputSchema: {
        table: z.string().optional().describe('Columns of this table. Omit to list tables with row counts.'),
        query: z.string().optional().describe('Substring filter when listing tables.'),
      },
      annotations: READ_ONLY,
    },
    ({ table, query }) =>
      table
        ? call('server.sql', {
            query:
              'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS keyType, COLUMN_DEFAULT AS defaultValue ' +
              'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
            params: [table],
            limit: 200,
          })
        : call('server.sql', {
            query:
              'SELECT TABLE_NAME AS name, TABLE_ROWS AS approxRows FROM information_schema.TABLES ' +
              `WHERE TABLE_SCHEMA = DATABASE()${query ? ' AND TABLE_NAME LIKE ?' : ''} ORDER BY TABLE_NAME`,
            params: query ? [`%${query}%`] : [],
            limit: 300,
          }),
  );

  server.registerTool(
    'ace_check',
    {
      title: 'Check ACE permissions',
      description:
        "Ask whether a principal is allowed an ACE object. The answer to \"why is this command being denied\" - console commands run by a resource are gated by ACE, and a denial looks exactly like the command silently doing nothing. Check the resource principal (resource.sd-mcp) or a player's.",
      inputSchema: {
        principal: z.string().describe('e.g. "resource.sd-mcp", "group.admin", "identifier.license:…".'),
        objects: z.array(z.string()).min(1).max(20).describe('e.g. ["command.restart", "command.refresh"].'),
      },
      annotations: READ_ONLY,
    },
    ({ principal, objects }) =>
      call('server.eval', {
        // A Lua table constructor, not JSON: `["a","b"]` is a syntax error in
        // Lua and the chunk never compiles.
        code:
          `local out = {}\n` +
          `for _, object in ipairs({${objects.map((object) => JSON.stringify(object)).join(', ')}}) do\n` +
          `  out[object] = IsPrincipalAceAllowed(${JSON.stringify(principal)}, object) and true or false\n` +
          `end\n` +
          `return { principal = ${JSON.stringify(principal)}, allowed = out }`,
      }),
  );

  server.registerTool(
    'visual_diff',
    {
      title: 'Visual regression against a baseline',
      description:
        'Save a screenshot as a named baseline, then later compare the current screen against it and get the percentage of pixels changed, the bounding box of the change, and an image with the differences highlighted. Better than comparing two screenshots by eye, which reliably misses small shifts and reliably invents large ones.',
      inputSchema: {
        action: z.enum(['baseline', 'compare', 'list']).optional().describe('Default compare.'),
        name: z.string().optional().describe('Baseline name.'),
        tolerance: z.number().int().min(0).max(255).optional().describe('Per-pixel RGB difference that counts as changed. Default 24.'),
        stride: z.number().int().min(1).max(16).optional().describe('Sample every Nth pixel. Default 4.'),
        scale: z.number().min(0.1).max(1).optional().describe('Capture scale. Must match between baseline and compare. Default 0.5.'),
      },
      annotations: MUTATES,
    },
    async ({ action = 'compare', name, tolerance, stride, scale }) => {
      try {
        if (action === 'list') {
          const all = await listBaselines();

          if (all.length === 0) return text('No baselines saved yet.');

          return text(all.map((entry) => `  ${entry.name.padEnd(28)} ${entry.takenAt}  ${Math.round(entry.bytes / 1024)}KB`).join('\n'));
        }

        if (!name) return fail('name is required.');

        if (action === 'baseline') {
          const saved = await saveBaseline(name, { scale });

          return text(`Baseline "${name}" saved (${saved.size.width}x${saved.size.height}, via ${saved.method}).`);
        }

        const report = await compareToBaseline(name, { tolerance, stride, scale });

        return {
          content: [
            {
              type: 'text',
              text:
                `"${name}": ${report.percentChanged}% of ${report.sampled} sampled pixels changed` +
                (report.region
                  ? `, bounded by ${report.region.left},${report.region.top} to ${report.region.right},${report.region.bottom}.`
                  : ' - identical.'),
            },
            { type: 'image', data: report.data, mimeType: 'image/jpeg' },
          ],
        };
      } catch (error) {
        return fail(error.message);
      }
    },
  );
}
