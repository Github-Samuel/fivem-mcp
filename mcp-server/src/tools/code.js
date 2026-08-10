import { z } from 'zod';

import { READ_ONLY, text, fail, call } from '../helpers.js';
import { rpc } from '../rpc.js';
import { queryIndex, readManifest, resourceFiles, buildIndex } from '../code-index.js';

/**
 * Reading the codebase rather than the game.
 *
 * The bridge can invoke any export, event or callback on the box once it knows
 * the name - and the name is always the bottleneck, because it lives in someone
 * else's source and is never written down. These three tools turn that from a
 * search problem into a lookup.
 */
export function registerCode(server) {
  server.registerTool(
    'code_index',
    {
      title: 'Find exports, events and callbacks',
      description:
        "Search every resource on the box for the names other resources can call: exports (use with export_call), net events (fire_event), ox_lib callbacks (ox_callback), commands, NUI callbacks and statebag handlers. This is the fastest route from \"I need to trigger this feature\" to the exact name and file:line that declares it - and it distinguishes a declaration from a call site, so you can see who triggers an event as well as who listens for it.",
      inputSchema: {
        kind: z
          .enum(['export', 'net_event', 'event_handler', 'event_trigger', 'callback', 'callback_call', 'command', 'nui_callback', 'statebag'])
          .optional()
          .describe('Omit to search every kind at once.'),
        query: z.string().optional().describe('Substring of the declared name, e.g. "dumpster".'),
        regex: z.boolean().optional().describe('Treat query as a regular expression.'),
        resource: z.string().optional().describe('Restrict to one resource.'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 40.'),
        refresh: z.boolean().optional().describe('Rebuild the index instead of reusing it. Needed after you add a declaration.'),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        const result = await queryIndex(args);

        if (result.results.length === 0) {
          return text(
            `No match. Indexed ${result.indexedFiles} files across ${result.indexedResources} resources at ${result.builtAt}.\n` +
              'If the declaration is new, pass refresh: true.',
          );
        }

        const lines = result.results.map(
          (entry) => `${entry.kind.padEnd(14)} ${entry.name}\n${' '.repeat(15)}${entry.resource} - ${entry.file}:${entry.line}\n${' '.repeat(15)}${entry.snippet}`,
        );

        return text(
          [
            `${result.matched} match(es), showing ${result.returned}. Index: ${result.indexedFiles} files, ${result.indexedResources} resources, built ${result.builtAt}.`,
            '',
            ...lines,
          ].join('\n'),
        );
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'resource_info',
    {
      title: 'Everything about one resource',
      description:
        'Manifest fields, dependencies, script lists, file counts and its live state on the server, plus a breakdown of every export, event, callback and command it declares. The orientation call before touching an unfamiliar resource.',
      inputSchema: {
        name: z.string().describe('Resource folder name, e.g. "sd-phone".'),
        surfaces: z.boolean().optional().describe('Include the full declaration list, not just counts. Default false.'),
      },
      annotations: READ_ONLY,
    },
    async ({ name, surfaces = false }) => {
      try {
        const manifest = await readManifest(name);

        if (!manifest) {
          const index = await buildIndex();
          const near = [...index.resources.keys()].filter((key) => key.toLowerCase().includes(name.toLowerCase())).slice(0, 10);

          return fail(
            `No resource named ${name} under the resources directory.` +
              (near.length ? `\nDid you mean: ${near.join(', ')}` : ''),
          );
        }

        const declared = await queryIndex({ resource: name, limit: surfaces ? 200 : 0 });
        const byKind = {};

        for (const entry of (await queryIndex({ resource: name, limit: 100000 })).results) {
          byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1;
        }

        const files = (await resourceFiles(name, '.lua')) ?? [];

        const lines = [
          `${manifest.name}${manifest.version ? ` v${manifest.version}` : ''}`,
          manifest.description ? `  ${manifest.description}` : null,
          `  path:         ${manifest.root}`,
          manifest.author ? `  author:       ${manifest.author}` : null,
          `  lua54:        ${manifest.lua54 ?? 'no'}`,
          manifest.dependencies?.length ? `  dependencies: ${manifest.dependencies.join(', ')}` : null,
          manifest.uiPage ? `  ui_page:      ${manifest.uiPage}` : null,
          `  lua files:    ${files.length}`,
          '',
          'declares:',
          ...Object.entries(byKind).map(([kind, count]) => `  ${kind.padEnd(15)} ${count}`),
        ].filter(Boolean);

        if (surfaces && declared.results.length) {
          lines.push('', 'declarations:');

          for (const entry of declared.results) {
            lines.push(`  ${entry.kind.padEnd(14)} ${entry.name}  (${entry.file}:${entry.line})`);
          }
        }

        // Live state is worth having next to the static picture: a resource that
        // declares everything correctly and is stopped explains a lot of silence.
        const state = await call('server.resources', { filter: name });

        lines.push('', 'server state:', state.content[0].text.split('\n').slice(0, 20).join('\n'));

        return text(lines.join('\n'));
      } catch (error) {
        return fail(error.message);
      }
    },
  );

  server.registerTool(
    'lua_check',
    {
      title: 'Compile-check a resource',
      description:
        "Compile every Lua file of a resource without running it, using the server's own loader - so the CFX dialect (safe navigation, the flags this server actually runs with) is judged by the thing that will judge it for real. Run this after editing and before restarting: a syntax error found here costs a second, and the same error found by a restart costs a resource that will not start.",
      inputSchema: {
        resource: z.string(),
        files: z.array(z.string()).optional().describe('Specific resource-relative paths. Omit to check every .lua file.'),
      },
      annotations: READ_ONLY,
    },
    async ({ resource, files }) => {
      try {
        const list = files ?? (await resourceFiles(resource, '.lua'));

        if (!list) return fail(`No resource named ${resource} under the resources directory.`);
        if (list.length === 0) return text(`${resource} has no .lua files.`);

        // Chunked: the server compiles synchronously inside one request, and a
        // 200-file resource would otherwise blow the dispatch deadline.
        const chunks = [];

        for (let index = 0; index < list.length; index += 40) chunks.push(list.slice(index, index + 40));

        const failures = [];
        let checked = 0;

        for (const chunk of chunks) {
          // rpc rather than call(): a failed compile comes back as ok:false, and
          // the rendered failure would drop the per-file detail that is the
          // entire point of running this.
          const payload = await rpc('server.lua_check', { resource, files: chunk }, { timeoutMs: 30000 });

          if (!payload.result) return fail(payload.error ?? 'lua_check returned nothing');

          checked += payload.result.checked;

          for (const file of payload.result.files) {
            if (!file.ok) failures.push(`  ${file.file}: ${file.error}`);
          }
        }

        if (failures.length === 0) return text(`${resource}: all ${checked} Lua files compile.`);

        return fail([`${resource}: ${failures.length} of ${checked} files failed to compile.`, ...failures].join('\n'));
      } catch (error) {
        return fail(error.message);
      }
    },
  );
}
