import { z } from 'zod';

import { TARGET, MUTATES, call, defined } from '../helpers.js';

/**
 * Putting things in the world and finding out what they cost: reproducible
 * scenes, prop placement that ends in a pasteable coordinate, and load testing.
 */
export function registerBuild(server) {
  server.registerTool(
    'scene',
    {
      title: 'Save and restore a set of entities',
      description:
        'Record every spawned entity near the player - props, vehicles, peds - under a name, and put them all back later. Setting up a test often means placing things just so, and then the resource under test deletes them or a restart does. Only mission entities are recorded by default; ambient traffic and world props are skipped, since restoring those would spawn a second copy of the map.',
      inputSchema: {
        action: z.enum(['save', 'restore', 'list', 'delete']).optional().describe('Default save.'),
        name: z.string().optional().describe('Default "default".'),
        radius: z.number().optional().describe('How far around the player to record. Default 50.'),
        kinds: z
          .object({ object: z.boolean().optional(), vehicle: z.boolean().optional(), ped: z.boolean().optional() })
          .optional()
          .describe('Limit which pools are recorded. Omit for all three.'),
        allEntities: z.boolean().optional().describe('Include ambient world entities too. Usually far too many.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.scene', defined(args), { timeoutMs: 60000 }),
  );

  server.registerTool(
    'place',
    {
      title: 'Place a prop and read off its coordinates',
      description:
        "Spawn a prop, nudge it into position with deltas or by looking at where it should go, then finish and get back a `vector4(...)` literal ready to paste into a config. Getting a prop's coordinates right by hand is the reason placement resources exist; this is the headless version of one.",
      inputSchema: {
        action: z.enum(['start', 'move', 'to_aim', 'get', 'finish']).optional().describe('Default start.'),
        model: z.string().optional().describe('start: prop model name.'),
        distance: z.number().optional().describe('start: metres in front of the player. to_aim: ray length. Default 2 / 15.'),
        dx: z.number().optional().describe('move: nudge east/west.'),
        dy: z.number().optional().describe('move: nudge north/south.'),
        dz: z.number().optional().describe('move: nudge up/down.'),
        dh: z.number().optional().describe('move: turn by this many degrees.'),
        x: z.number().optional().describe('move: absolute position instead of a nudge.'),
        y: z.number().optional(),
        z: z.number().optional(),
        heading: z.number().optional(),
        rotate: z.boolean().optional().describe('move: apply rx/ry/rz as a full rotation.'),
        rx: z.number().optional(),
        ry: z.number().optional(),
        rz: z.number().optional(),
        snapToGround: z.boolean().optional().describe('Drop it onto the surface below. Default true on start.'),
        keep: z.boolean().optional().describe('finish: leave the prop in the world. Default true.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.place', defined(args), { timeoutMs: 30000 }),
  );

  server.registerTool(
    'stress',
    {
      title: 'Load test with entities',
      description:
        'Spawn a lot of vehicles, peds or props in a ring around the player, measure frame rate before and during, then clean up. Answers "will this fall over at scale" before a live server answers it for you, and reports an approximate per-entity frame cost.',
      inputSchema: {
        kind: z.enum(['vehicle', 'ped', 'object']).optional().describe('Default vehicle.'),
        model: z.string().optional().describe('Defaults per kind: blista / a_m_m_tramp_01 / prop_barrel_01a.'),
        count: z.number().int().min(1).max(150).optional().describe('Default 20.'),
        radius: z.number().optional().describe('Ring radius. Default 25.'),
        settleMs: z.number().int().optional().describe('Let the engine settle before measuring. Default 2000.'),
        cleanup: z.boolean().optional().describe('Delete them afterwards. Default true - leave them only on purpose.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.stress', defined(args), { timeoutMs: 120000 }),
  );
}
