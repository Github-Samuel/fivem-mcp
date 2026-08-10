import { z } from 'zod';

import { TARGET, MUTATES, call, defined } from '../helpers.js';

/**
 * Vehicles, peds, weapons and the three ways a player actually triggers a
 * resource. One tool per subject with an `action`, rather than forty tools -
 * the surface stays small enough to hold in your head, and the actions are
 * discoverable from the enum.
 */
export function registerEntities(server) {
  server.registerTool(
    'vehicle',
    {
      title: 'Control a vehicle',
      description:
        'Inspect or manipulate a vehicle: full info dump, repair, deliberate damage, fuel, plate, mods and colours, extras, doors, locks, engine, seat, flip, freeze, forward speed. Targets the vehicle the player is in, then the last one they were in, then the nearest - or an explicit netId. Deliberate damage matters: waiting for a crash to produce the right engine health is not a test.',
      inputSchema: {
        action: z
          .enum(['info', 'repair', 'damage', 'fuel', 'plate', 'mods', 'extras', 'doors', 'lock', 'engine', 'seat', 'flip', 'freeze', 'speed'])
          .optional()
          .describe('Default info.'),
        netId: z.number().int().optional(),
        entity: z.number().int().optional(),
        searchRadius: z.number().optional().describe('How far to look for the nearest vehicle. Default 15.'),
        engine: z.number().optional().describe('damage: engine health, 0-1000.'),
        body: z.number().optional().describe('damage: body health, 0-1000.'),
        petrolTank: z.number().optional().describe('damage: tank health, 0-1000.'),
        dirt: z.number().optional().describe('damage: dirt level, 0-15.'),
        tyre: z.number().int().optional().describe('damage: burst this wheel index.'),
        window: z.number().int().optional().describe('damage: smash this window index.'),
        door: z.number().int().optional().describe('damage: break this door. With action doors: which door to open or shut.'),
        explode: z.boolean().optional().describe('damage: blow it up.'),
        fuel: z.number().optional().describe('fuel: 0-100. Written to the native, the decor and the statebag.'),
        plate: z.string().optional(),
        performance: z.literal('max').optional().describe('mods: fit the best engine, brakes, transmission, suspension, armour and turbo.'),
        mods: z.record(z.number()).optional().describe('mods: named or numeric slots, e.g. { "engine": 3, "spoiler": 1 }.'),
        colours: z
          .object({ primary: z.number(), secondary: z.number() })
          .partial()
          .optional()
          .describe('Either colour may be given alone; the other keeps its current value.'),
        livery: z.number().int().optional(),
        wheelType: z.number().int().optional(),
        windowTint: z.number().int().optional(),
        neon: z
          .object({ enabled: z.boolean(), r: z.number(), g: z.number(), b: z.number() })
          .partial()
          .optional()
          .describe('Lights on unless enabled is false, which is the only way to switch neon off.'),
        extras: z.record(z.boolean()).optional().describe('extras: { "1": true, "2": false }.'),
        open: z.boolean().optional().describe('doors: false to shut. Default open.'),
        locked: z.boolean().optional().describe('lock: default true.'),
        on: z.boolean().optional().describe('engine: default true.'),
        seat: z.number().int().optional().describe('seat: -1 is the driver. Default -1.'),
        frozen: z.boolean().optional(),
        speed: z.number().optional().describe('speed: forward speed in m/s.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.vehicle', defined(args), { timeoutMs: 25000 }),
  );

  server.registerTool(
    'ped',
    {
      title: 'Control a ped',
      description:
        'Inspect or drive any ped, defaulting to the player: play an animation or a scenario, ragdoll, clear tasks, enter or leave a vehicle, toggle invincibility or freeze, set health and armour, change model, or set clothing components. Works on spawned NPCs too, so a scene can be posed rather than waited for.',
      inputSchema: {
        action: z
          .enum(['info', 'anim', 'scenario', 'ragdoll', 'clear_tasks', 'enter_vehicle', 'exit_vehicle', 'invincible', 'freeze', 'health', 'model', 'component'])
          .optional()
          .describe('Default info.'),
        netId: z.number().int().optional().describe('Target another ped instead of the player.'),
        entity: z.number().int().optional(),
        dict: z.string().optional().describe('anim: animation dictionary, e.g. "amb@world_human_smoking@male@male_a@base".'),
        anim: z.string().optional().describe('anim: clip name.'),
        flag: z.number().int().optional().describe('anim: 1 loops, 49 loops upper body only. Default 1.'),
        duration: z.number().int().optional().describe('anim: milliseconds, -1 for indefinite. ragdoll: how long.'),
        blendIn: z.number().optional(),
        blendOut: z.number().optional(),
        scenario: z.string().optional().describe('scenario: e.g. "WORLD_HUMAN_SMOKING".'),
        immediate: z.boolean().optional().describe('clear_tasks: cut the animation instantly rather than blending out.'),
        seat: z.number().int().optional().describe('enter_vehicle: -1 is the driver.'),
        warp: z.boolean().optional().describe('enter_vehicle: skip the walk and animation.'),
        teleport: z.boolean().optional().describe('exit_vehicle: skip the get-out animation.'),
        enabled: z.boolean().optional().describe('invincible: default true.'),
        frozen: z.boolean().optional().describe('freeze: default true.'),
        health: z.number().int().optional(),
        armour: z.number().int().optional(),
        model: z.string().optional().describe('model: ped model name. An appearance resource will restore the saved skin on the next sync.'),
        components: z
          .record(z.object({ drawable: z.number(), texture: z.number().optional(), palette: z.number().optional() }))
          .optional()
          .describe('component: clothing slots keyed by component id.'),
        props: z
          .record(z.object({ drawable: z.number(), texture: z.number().optional() }))
          .optional()
          .describe('component: prop slots. drawable -1 clears one.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.ped', defined(args), { timeoutMs: 25000 }),
  );

  server.registerTool(
    'weapon',
    {
      title: 'Weapons',
      description:
        'Give, remove, reload or list weapons on the player ped. Note this is the raw game layer: ox_inventory owns the weapon list on this server, so a raw give will not appear in the inventory UI even though the ped is holding it. Useful for arming the player before a fight, not for testing the inventory.',
      inputSchema: {
        action: z.enum(['current', 'list', 'give', 'ammo', 'remove', 'remove_all']).optional().describe('Default current.'),
        weapon: z.string().optional().describe('e.g. "WEAPON_PISTOL".'),
        ammo: z.number().int().optional().describe('Default 250 on give.'),
        equip: z.boolean().optional().describe('give: put it in hand. Default true.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.weapon', defined(args), { timeoutMs: 20000 }),
  );

  server.registerTool(
    'interact',
    {
      title: 'Act as the player',
      description:
        'Do what a player does: use an inventory item by name or slot, run a client command like an emote, say something in chat, post a message into a NUI, or fire an ox_lib notification. use_item is the real path an item takes (client to server and back) and it waits out that round trip, so the result can be asserted immediately instead of reading a false negative.',
      inputSchema: {
        action: z.enum(['use_item', 'use_slot', 'command', 'chat', 'nui_message', 'notify']).optional().describe('Default use_item.'),
        item: z.string().optional().describe('use_item: item name; its slot is looked up.'),
        slot: z.number().int().optional().describe('use_slot: exact slot number.'),
        command: z.string().optional().describe('command: without a leading slash, e.g. "e dance".'),
        message: z.any().optional().describe('chat/notify: text. nui_message: the object to post.'),
        title: z.string().optional().describe('notify.'),
        type: z.string().optional().describe('notify: inform, success, error.'),
        focus: z.boolean().optional().describe('nui_message: also set NUI focus.'),
        cursor: z.boolean().optional().describe('nui_message: show the cursor with focus. Default true.'),
        settleMs: z.number().int().optional().describe('How long to wait for the effect. Default 1200 for items.'),
        target: TARGET,
      },
      annotations: MUTATES,
    },
    (args) => call('client.interact', defined(args), { timeoutMs: 30000 }),
  );
}
