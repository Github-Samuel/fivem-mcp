import { z } from 'zod';

import { TARGET, READ_ONLY, MUTATES, call, defined } from '../helpers.js';

/**
 * Looking at, measuring and restyling the world: environment, cameras, debug
 * drawing, rays, and the model and KVP lookups that answer "does this name
 * actually exist on this box".
 */
export function registerWorld(server) {
  server.registerTool(
    'world',
    {
      title: 'Time, weather and the ground',
      description:
        'Set the time of day or the weather for everyone, toggle a blackout, read or set the map waypoint, probe the true ground height at a coordinate, or wait for an area to stream in. Time and weather route through the sync resource when one is running, so the change actually holds instead of being reverted a second later. The ground probe is how a coordinate gets into a config file without being a metre under the pavement.',
      inputSchema: {
        action: z
          .enum(['get', 'time', 'weather', 'blackout', 'wind', 'waypoint', 'ground', 'stream'])
          .optional()
          .describe('Default get.'),
        hour: z.number().int().min(0).max(23).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        freeze: z.boolean().optional().describe('With action time: stop the clock advancing.'),
        weather: z
          .string()
          .optional()
          .describe('EXTRASUNNY, CLEAR, NEUTRAL, SMOG, FOGGY, OVERCAST, CLOUDS, CLEARING, RAIN, THUNDER, SNOW, BLIZZARD, SNOWLIGHT, XMAS, HALLOWEEN.'),
        transitionMs: z.number().int().optional().describe('Weather blend time. Default 15000 when synced.'),
        enabled: z.boolean().optional().describe('With action blackout.'),
        speed: z.number().optional().describe('With action wind.'),
        direction: z.number().optional().describe('With action wind.'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        timeoutMs: z.number().int().optional().describe('For ground and stream. Default 6000 / 10000.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('server.world', defined(args), { timeoutMs: 30000 }),
  );

  server.registerTool(
    'camera',
    {
      title: 'Point a camera',
      description:
        'Put a scripted camera anywhere and point it at a coordinate or an entity, then screenshot through it. The only way to photograph something the player is not standing in front of - a prop on a roof, an interior, a vehicle from the front. orbit places the camera on a sphere around the subject so you can ask for "from the south east, slightly above" without doing trigonometry. Always finish with action clear to hand the view back.',
      inputSchema: {
        action: z.enum(['get', 'set', 'orbit', 'clear']).optional().describe('Default get.'),
        x: z.number().optional().describe('Camera position, for action set.'),
        y: z.number().optional(),
        z: z.number().optional(),
        rx: z.number().optional().describe('Camera pitch, when not pointing at something.'),
        ry: z.number().optional(),
        rz: z.number().optional().describe('Camera yaw.'),
        atX: z.number().optional().describe('Look at this point.'),
        atY: z.number().optional(),
        atZ: z.number().optional(),
        netId: z.number().int().optional().describe('Look at this entity instead.'),
        entity: z.number().int().optional(),
        radius: z.number().optional().describe('orbit: distance from the subject. Default 5.'),
        heading: z.number().optional().describe('orbit: compass bearing to view from, degrees.'),
        pitch: z.number().optional().describe('orbit: elevation above the subject, degrees. Default 20.'),
        fov: z.number().optional().describe('Default 50. Lower is more zoomed in.'),
        settleMs: z.number().int().optional().describe('Wait before returning so a screenshot sees the new view. Default 350.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.camera', defined(args), { timeoutMs: 25000 }),
  );

  server.registerTool(
    'marker',
    {
      title: 'Draw debug markers',
      description:
        'Drop persistent markers and blips at coordinates and label them. Coordinates in a config file cannot be checked by reading them; drawing the whole list at once turns "are these door positions right" into one screenshot. Pass points to place a whole config in a single call. Omit z and each point is dropped onto the measured ground.',
      inputSchema: {
        action: z.enum(['add', 'clear', 'list']).optional().describe('Default add.'),
        points: z
          .array(z.object({ x: z.number(), y: z.number(), z: z.number().optional(), label: z.string().optional() }))
          .optional()
          .describe('Several at once - a whole config table.'),
        x: z.number().optional().describe('Single point, instead of points.'),
        y: z.number().optional(),
        z: z.number().optional(),
        label: z.string().optional(),
        id: z.string().optional().describe('With action clear: remove just this one.'),
        colour: z
          .object({ r: z.number().optional(), g: z.number().optional(), b: z.number().optional(), a: z.number().optional() })
          .optional(),
        scale: z.number().optional().describe('Default 1.'),
        markerType: z.number().int().optional().describe('Default 1, a cylinder.'),
        drawDistance: z.number().optional().describe('Default 150.'),
        blip: z.boolean().optional().describe('Also add a map blip. Default true.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.marker', defined(args), { timeoutMs: 30000 }),
  );

  server.registerTool(
    'raycast',
    {
      title: 'What am I looking at',
      description:
        'Cast a ray down the camera (or forwards from the ped, or between two explicit points) and report what it hits: entity, model, network id, exact impact coordinate and surface normal. This is how you identify the prop under the crosshair instead of guessing its model name off a screenshot, and how you get a placement coordinate that is genuinely on a surface.',
      inputSchema: {
        from: z.enum(['camera', 'ped']).optional().describe('Default camera, i.e. under the crosshair.'),
        distance: z.number().optional().describe('Ray length in metres. Default 25.'),
        fromX: z.number().optional().describe('Explicit ray start, overrides from.'),
        fromY: z.number().optional(),
        fromZ: z.number().optional(),
        toX: z.number().optional(),
        toY: z.number().optional(),
        toZ: z.number().optional(),
        flags: z.number().int().optional().describe('Shape test flags. Default -1, everything.'),
        target: TARGET,
      },
      annotations: READ_ONLY,
    },
    (args) => call('client.raycast', defined(args), { timeoutMs: 20000 }),
  );

  server.registerTool(
    'entity_info',
    {
      title: 'Inspect an entity',
      description:
        'Everything about one entity whatever its kind: model, coords, health, owner, network id, freeze and mission flags, its statebag, plus ped or vehicle specifics. The deep read that find_entities and raycast only hint at.',
      inputSchema: {
        netId: z.number().int().optional(),
        entity: z.number().int().optional().describe('Local handle, as returned by find_entities or raycast.'),
        target: TARGET,
      },
      annotations: READ_ONLY,
    },
    (args) => call('client.entity_info', defined(args), { timeoutMs: 20000 }),
  );

  server.registerTool(
    'model_check',
    {
      title: 'Validate model names',
      description:
        'Check a list of model names against this game build in one call, and optionally prove each one streams in. A config full of prop names cannot be validated by reading it - half of them are typos or DLC-only - and the alternative is finding out one crashed spawn at a time.',
      inputSchema: {
        models: z.array(z.string()).min(1).max(60),
        load: z.boolean().optional().describe('Actually stream each one to prove it loads. Costs about a second per model.'),
        loadTimeoutMs: z.number().int().optional().describe('Default 5000.'),
        target: TARGET,
      },
      annotations: READ_ONLY,
    },
    (args) => call('client.model_check', defined(args), { timeoutMs: 90000 }),
  );

  server.registerTool(
    'kvp',
    {
      title: 'Client-side stored settings',
      description:
        "Read a resource's persisted client KVP - phone themes, UI positions, tutorial flags - which is otherwise completely invisible from outside the game. Reading another resource's keys works; enumerating them does not, because the find API is scoped to the calling resource, and writes land in sd-mcp's own namespace.",
      inputSchema: {
        action: z.enum(['get', 'set', 'delete', 'list']).optional().describe('Default get.'),
        key: z.string().optional(),
        value: z.any().optional(),
        type: z.enum(['string', 'int', 'float']).optional().describe('Default string.'),
        resource: z.string().optional().describe('Read another resource\'s key.'),
        prefix: z.string().optional().describe('With action list.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.kvp', defined(args), { timeoutMs: 20000 }),
  );
}
