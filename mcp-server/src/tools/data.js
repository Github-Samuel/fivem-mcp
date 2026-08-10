import { z } from 'zod';

import { TARGET, READ_ONLY, MUTATES, call, defined } from '../helpers.js';

/**
 * Server-side tools: the database, the registries a server-specific name has to
 * be looked up in, statebags, snapshots and batching.
 *
 * Everything here works with nobody connected, which matters more than it
 * sounds - half of any edit-test loop happens while the game is still loading.
 */
export function registerData(server) {
  server.registerTool(
    'batch',
    {
      title: 'Several calls, one round trip',
      description:
        'Run up to 25 bridge methods in order inside a single request, each seeing the effects of the last. Use this whenever a check is really "set up, act, assert" - three separate tool calls cost three round trips and leave gaps in which the world moves. Entries name raw RPC methods (server.give_item, client.state), not tool names; call bridge_methods to list them.',
      inputSchema: {
        calls: z
          .array(
            z.object({
              method: z.string().describe('Bridge method, e.g. "server.give_item".'),
              params: z.record(z.any()).optional(),
            }),
          )
          .min(1)
          .max(25),
        stopOnError: z.boolean().optional().describe('Abandon the rest when one call fails. Default true.'),
      },
      annotations: MUTATES,
    },
    ({ calls, stopOnError }) => call('server.batch', defined({ calls, stopOnError }), { timeoutMs: 60000 }),
  );

  server.registerTool(
    'bridge_methods',
    {
      title: 'List bridge methods',
      description: 'Every RPC method the bridge answers to. These are the names batch takes.',
      inputSchema: { query: z.string().optional().describe('Case-insensitive substring filter.') },
      annotations: READ_ONLY,
    },
    ({ query }) => call('server.methods', defined({ query })),
  );

  server.registerTool(
    'sql',
    {
      title: 'Query the database',
      description:
        'Run SQL through oxmysql against the live database. Reads need nothing extra; anything that writes needs allowWrite, which is a typo guard rather than a permission check. The honest way to assert persistence - that a vehicle really was inserted, that a transaction really committed - as opposed to trusting what a script said it did.',
      inputSchema: {
        query: z.string().describe('SQL. Use ? placeholders and pass params rather than interpolating.'),
        params: z.array(z.any()).optional(),
        mode: z
          .enum(['query', 'single', 'scalar', 'insert', 'update'])
          .optional()
          .describe('query: rows (default). single: one row. scalar: one value. insert: new id. update: affected rows.'),
        limit: z.number().int().min(1).max(500).optional().describe('Rows returned. Default 50.'),
        allowWrite: z.boolean().optional().describe('Required for anything that is not SELECT/SHOW/DESCRIBE/EXPLAIN.'),
      },
      annotations: MUTATES,
    },
    (args) => call('server.sql', defined(args), { timeoutMs: 30000 }),
  );

  server.registerTool(
    'items',
    {
      title: 'Search the item registry',
      description:
        'Search ox_inventory items by name or label. Item names are per-server and unguessable - on this box "bread" does not exist and "sandwich" does - so look the name up here instead of spending a failed give_item finding out.',
      inputSchema: {
        query: z.string().optional().describe('Substring of the name or label. Omit to page through everything.'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 40.'),
      },
      annotations: READ_ONLY,
    },
    ({ query, limit }) => call('server.items', defined({ query, limit })),
  );

  server.registerTool(
    'shared_data',
    {
      title: 'Search jobs, gangs, vehicles, weapons',
      description:
        'The qbx_core shared registries, searchable. Jobs and gangs come back with their grade ladders, which is exactly what set_job needs and what nothing else tells you.',
      inputSchema: {
        kind: z.enum(['jobs', 'gangs', 'vehicles', 'weapons']).optional().describe('Default jobs.'),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional().describe('Default 40.'),
      },
      annotations: READ_ONLY,
    },
    ({ kind, query, limit }) => call('server.shared', defined({ kind, query, limit })),
  );

  server.registerTool(
    'convar',
    {
      title: 'Read or set a convar',
      description: 'Read a server convar, or set one. Setting is live and lasts until the server restarts.',
      inputSchema: {
        name: z.string(),
        value: z.string().optional().describe('Omit to read.'),
        replicated: z.boolean().optional().describe('Also push the value to clients.'),
      },
      annotations: MUTATES,
    },
    (args) => call('server.convar', defined(args)),
  );

  server.registerTool(
    'statebag',
    {
      title: 'Read or write a statebag',
      description:
        "Read or write any statebag - an entity's, a player's, or the global one. Writing one is often the shortest honest way to put the world into the shape a test needs (a vehicle at 12% fuel, a player flagged as cuffed) without reproducing the whole flow that normally sets it. The global bag cannot be dumped; ask it for a key.",
      inputSchema: {
        scope: z.enum(['player', 'entity', 'global']).optional().describe('Default player.'),
        key: z.string().optional().describe('Omit when reading a player or entity bag to dump the whole thing.'),
        value: z.any().optional().describe('Present means write.'),
        replicated: z.boolean().optional().describe('Default true. An unreplicated write is invisible to the client.'),
        netId: z.number().int().optional().describe('Required for scope entity.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('server.statebag', defined(args)),
  );

  server.registerTool(
    'routing_bucket',
    {
      title: 'Read or set a routing bucket',
      description:
        'Move a player into a routing bucket, or read which one they are in. Bucket 0 is the shared world; anything else is a private instance, which is how you test an instanced job without a second player seeing it.',
      inputSchema: {
        bucket: z.number().int().min(0).optional().describe('Omit to read.'),
        entityLockdown: z.enum(['strict', 'relaxed', 'inactive']).optional(),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('server.bucket', defined(args)),
  );

  server.registerTool(
    'snapshot',
    {
      title: 'Save, diff or restore player state',
      description:
        'Capture position, health, job, money and inventory under a name; then diff against it to see exactly what an action changed, or restore it to put everything back. The diff is the point: "what did that actually do" is the most useful question in testing and nothing else here answers it, because checking by hand means knowing in advance what to look at. Restore gives test isolation - a scenario that runs twice needs the second run to start where the first did.',
      inputSchema: {
        action: z.enum(['save', 'diff', 'restore', 'list', 'delete']).optional().describe('Default save.'),
        name: z.string().optional().describe('Default "default".'),
        items: z.boolean().optional().describe('Restore the inventory too. Default true.'),
        position: z.boolean().optional().describe('Teleport back on restore. Default true.'),
        moveThreshold: z.number().optional().describe('diff: metres of drift that count as having moved. Default 1.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('server.snapshot', defined(args), { timeoutMs: 40000 }),
  );

  server.registerTool(
    'perf',
    {
      title: 'Performance snapshot',
      description:
        'Server tick lag, entity counts, resource counts and onesync state; with side "client", frame time sampled over 30 frames plus local entity counts. The measurement to take before and after a change that could be expensive.',
      inputSchema: {
        side: z.enum(['server', 'client', 'both']).optional().describe('Default server - it needs no game client.'),
        target: TARGET,
      },
      annotations: READ_ONLY,
    },
    async ({ side = 'server', target }) => {
      if (side === 'client') return call('client.perf', defined({ target }), { timeoutMs: 20000 });

      const serverResult = await call('server.perf');

      if (side === 'server') return serverResult;

      const clientResult = await call('client.perf', defined({ target }), { timeoutMs: 20000 });

      return {
        content: [
          { type: 'text', text: `===== server =====\n${serverResult.content[0].text}` },
          { type: 'text', text: `===== client =====\n${clientResult.content[0].text}` },
        ],
      };
    },
  );

  server.registerTool(
    'watch_state',
    {
      title: 'Watch statebag changes',
      description:
        'Record every statebag write matching a key or bag, with its value and whether it replicated. The counterpart to watch_events: modern resources increasingly publish state rather than emit events, and a statebag write is completely invisible to an event watcher - so without this, half the traffic on a Qbox server cannot be observed at all. Server side sees replicated changes with nobody connected; client side also sees local-only writes that never leave the machine.',
      inputSchema: {
        action: z.enum(['add', 'poll', 'clear']).optional().describe('Default add.'),
        key: z.string().optional().describe('Statebag key to watch, e.g. "fuel". Omit for every key - noisy.'),
        bag: z.string().optional().describe('Bag to watch, e.g. "player:1", "entity:42", "global". Omit for every bag.'),
        drain: z.boolean().optional().describe('With poll: clear the log as you read it.'),
        side: z.enum(['server', 'client']).optional().describe('Default server, which needs nobody connected.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    ({ side = 'server', target, ...args }) =>
      side === 'client'
        ? call('client.watch_state', defined({ ...args, target }), { timeoutMs: 20000 })
        : call('server.watch_state', defined(args)),
  );

  server.registerTool(
    'server_entity',
    {
      title: 'Server-side entity list, move and delete',
      description:
        "List, move and delete vehicles, peds and objects from the server. list is the valuable one: it enumerates every networked entity on the box with model, netId, coords and owner, and works with nobody connected at all - no other tool here can see the world without a client. create exists but is unreliable on this server: the entity is made, never gets an owner (which needs a position it never receives), and is culled. It reports that honestly rather than handing back a dead handle - use spawn_vehicle, spawn_ped or place instead, which create client-side and work.",
      inputSchema: {
        action: z.enum(['create', 'delete', 'move', 'list']).optional().describe('Default list.'),
        kind: z.enum(['vehicle', 'ped', 'object']).optional().describe('create: default object. list: filter.'),
        model: z.string().optional().describe('create: model name.'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        heading: z.number().optional(),
        frozen: z.boolean().optional().describe('create: freeze it in place.'),
        state: z.record(z.any()).optional().describe('create: statebag keys to set, replicated.'),
        pedType: z.number().int().optional().describe('create ped: default 4 (civmale).'),
        netId: z.number().int().optional().describe('delete/move: which entity.'),
        entity: z.number().int().optional(),
        radius: z.number().optional().describe('list: only within this distance of x,y,z.'),
        limit: z.number().int().min(1).max(300).optional().describe('list: default 40.'),
      },
      annotations: MUTATES,
    },
    (args) => call('server.entity', defined(args), { timeoutMs: 30000 }),
  );

  server.registerTool(
    'export_call',
    {
      title: 'Call a resource export',
      description:
        "Invoke any resource export by name, on the server or on a client, with real JSON arguments. Structurally the same as a one-line eval chunk, but the arguments never get spliced into source, a missing resource reports itself properly, and there is nothing to mistype into something destructive. Find export names with code_index.",
      inputSchema: {
        resource: z.string(),
        method: z.string().describe('Export name as registered, e.g. "GetPlayer".'),
        args: z.array(z.any()).optional().describe('Positional arguments, in order.'),
        side: z.enum(['server', 'client']).optional().describe('Default server.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    ({ resource, method, args, side = 'server', target }) =>
      side === 'client'
        ? call('client.export_call', defined({ resource, method, args, target }), { timeoutMs: 25000 })
        : call('server.export_call', defined({ resource, method, args })),
  );
}
