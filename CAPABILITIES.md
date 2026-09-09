# fivem-mcp — what it can do, and how

**86 tools** over **69 bridge methods**. Nineteen of the tools are action-multiplexed
(one tool per *subject*, with an action enum), so the real surface is around 190
distinct operations.

Three pieces:

| Piece | Path | Role |
| --- | --- | --- |
| `sd-mcp` | `resources/[standalone]/sd-mcp` | HTTP bridge + client executor |
| `sd-mcp-reloader` | `resources/[standalone]/sd-mcp-reloader` | 30 lines; restarts sd-mcp from outside sd-mcp |
| `fivem-mcp` | `mcp/fivem-mcp` | Node MCP server, spoken to over stdio |

```
Claude Code ──stdio──► fivem-mcp ──HTTP──► sd-mcp (server) ──event──► sd-mcp (your game)
                           │
                           ├─ reads txData/default/logs/fxserver.log   server console
                           ├─ reads AppData/…/CitizenFX_log_*.log      client F8 console
                           ├─ indexes resources/**/*.lua               exports, events, callbacks
                           ├─ CDP ws://127.0.0.1:13172                 read and click the NUI
                           └─ PowerShell ──► the FiveM window          window capture, real input
```

---

## 1. What can work when

This is the axis that matters, because it decides whether a call can succeed *right now*.

| Group | Needs | Tools |
| --- | --- | --- |
| **Code** | nothing but the disk | 4 |
| **Data** | the server (works with nobody online) | 16 |
| **Core / World / Entities / Build** | you connected in-game | 53 |
| **NUI** | the game's CEF debugger on port 13172 | 8 |
| **Desktop** | the game window, windowed or borderless | 3 |
| **Quality** | varies — `lint` needs nothing, `scenario` needs whatever its steps need | 6 |

There is no headless FiveM client, so half the surface needs you actually connected.
`lua_check` needs the server but not the client, which makes it the cheapest thing to
run after an edit.

---

## 2. Reading the codebase — needs neither server nor client

The bridge can invoke almost anything **once it knows the name**, and the name is
nearly always the bottleneck — it lives in someone else's source and is never written
down. These three tools turn that from a search problem into a lookup.

### `code_index`

Walks ~11,900 source files across 693 resources (~9s cold, then cached for 5 minutes)
and indexes every declaration one resource can expose to another.

| Kind | What it finds | Then call it with |
| --- | --- | --- |
| `export` | `exports('name', fn)` | `export_call` |
| `net_event` | `RegisterNetEvent('name')` | `fire_event` |
| `event_handler` | `AddEventHandler('name')` | `fire_event` |
| `callback` | `lib.callback.register('name')` | `ox_callback` |
| `command` | `RegisterCommand` / `lib.addCommand` | `interact` action `command` |
| `nui_callback` | `RegisterNUICallback('name')` | nothing — only real input reaches these |
| `event_trigger` | `TriggerServerEvent('name')` etc. | nothing; call sites, for tracing |
| `callback_call` | `lib.callback.await('name')` | nothing; call sites |
| `statebag` | `AddStateBagChangeHandler('key')` | `statebag` |

```jsonc
// "what can I call in the dumpster resource?"
code_index { "kind": "callback", "query": "dumpster" }

// "who fires this event?" — call sites, not declarations
code_index { "kind": "event_trigger", "query": "sd-phone:client:open" }

// after adding a new declaration
code_index { "query": "myNewExport", "refresh": true }
```

Distinguishing a declaration from a call site is the point: it answers *who listens*
and *who triggers* as separate questions.

### `resource_info`

Manifest fields, dependencies, script lists, file counts, a breakdown of everything
the resource declares, and its live state on the server.

```jsonc
resource_info { "name": "sd-phone" }
resource_info { "name": "sd-phone", "surfaces": true }   // list every declaration
```

### `lint`

Cross-checks every call site on the box against every declaration and reports the
mismatches. What it looks for all shares one property: **it fails silently**. A
`TriggerEvent` naming an event nobody registered produces no error and no log line —
just a feature that quietly never happens. None of these are findable by reading logs.

| Check | Finds |
| --- | --- |
| `unregistered-event` | triggered, never registered |
| `missing-callback` | `lib.callback.await` on a callback nobody registers — hangs until timeout |
| `missing-export` | calls an export the resource does not have (renamed out from under callers) |
| `unregistered-option-event` | a target or menu option wired to nothing — selecting it does nothing |
| `duplicate-resource` | exists in two directories; FXServer picks one and editing the other does nothing |
| `unconsumed-event` | broadcast for others, nobody listens. Usually fine — informational |

```jsonc
lint {}                                    // everything started
lint { "resource": "sd-phone" }
lint { "checks": ["missing-export"], "limit": 100 }
```

Getting the signal-to-noise right took more work than the check itself. By default it
excludes resources that are **not started** (this box carries a dormant second server
under `ImmenseFiveM`), `bridge/` and `compat/` folders (whose whole job is calling
things that are not installed), stock `[cfx-default]` resources, build sources like
ox_lib's TypeScript `package/`, calls into frameworks you do not have, and resources
that register event names **dynamically** in a loop — where nothing static can prove
anything. Raw, that is 1124 findings; filtered, 59. Each of `allResources`,
`includeShims`, `includeUninstalled` and `includeDynamic` puts a layer back.

### `lua_check`

Compiles every Lua file of a resource **through the server's own `load()`**, reading
them server-side with `LoadResourceFile` so nothing travels over the wire. The CFX
dialect (`?.` safe navigation, the flags this server actually runs with) is judged by
the thing that will judge it for real — no `luac`, no desugaring.

```jsonc
lua_check { "resource": "sd-mcp" }
lua_check { "resource": "sd-phone", "files": ["client/main.lua"] }
```

Run it after every edit. A syntax error costs a second here; the same error found by a
restart costs a resource that will not start.

---

## 3. Data and the server — works with nobody online

### `sql`

oxmysql against the live database. Reads need nothing; anything that is not
SELECT/SHOW/DESCRIBE/EXPLAIN needs `allowWrite: true` — a typo guard, not a permission
check, because this is the real character database.

```jsonc
sql { "query": "SELECT citizenid, charinfo FROM players LIMIT 5" }
sql { "query": "SELECT * FROM player_vehicles WHERE plate = ?", "params": ["ABC1234"] }
sql { "query": "UPDATE player_vehicles SET fuel = 20 WHERE plate = ?",
      "params": ["ABC1234"], "allowWrite": true }
```

Modes: `query` (rows), `single` (one row), `scalar` (one value), `insert` (new id),
`update` (affected rows).

This is the honest way to assert persistence — that a vehicle really was inserted,
that a transaction really committed — rather than trusting what a script said it did.

### `items` and `shared_data`

Item names are per-server and unguessable. On this box `bread` does not exist,
`sandwich` does (and its label is "beer"). Look it up instead of spending a failed
`give_item` finding out.

```jsonc
items { "query": "burger" }              // 541 registered items, searchable
shared_data { "kind": "jobs", "query": "police" }    // with the full grade ladder
shared_data { "kind": "gangs" }
shared_data { "kind": "vehicles", "query": "adder" }
shared_data { "kind": "weapons" }
```

`shared_data` on jobs and gangs returns grade levels, names and pay — which is exactly
what `set_job` needs and what nothing else tells you.

### `statebag`

Read or write any statebag: an entity's, a player's, or the global one. Writing one is
often the shortest honest way to put the world into the shape a test needs — a vehicle
at 12% fuel, a player flagged as handcuffed — without reproducing the whole flow that
normally sets it.

```jsonc
statebag { "scope": "global", "key": "weather" }
statebag { "scope": "player", "key": "isDead", "value": true }
statebag { "scope": "entity", "netId": 42, "key": "fuel", "value": 12.0 }
```

The global bag **cannot be dumped** — it is a proxy, `pairs()` yields nothing. Ask it
for a key. Weathersync keys: `weather`, `currentTime`, `freezeTime`, `timeScale`,
`blackOut`, `isNight`.

### `snapshot`

Captures position, health, job, money and inventory under a name — then **diffs**
against it, or restores it.

```jsonc
snapshot { "action": "save", "name": "before-heist" }
// …do the thing…
snapshot { "action": "diff", "name": "before-heist" }     // what did that change?
snapshot { "action": "restore", "name": "before-heist" }  // put it all back
snapshot { "action": "list" }
snapshot { "action": "delete", "name": "before-heist" }
```

`diff` is the one that earns its place. "What did that action actually do" is the most
useful question in testing, and checking by hand means knowing in advance what to look
at — precisely what you do not know when something is behaving oddly. It reports
changed fields with deltas, and items gained and lost by name:

```jsonc
{ "changed": true,
  "fields": { "cash": { "before": 0, "after": 500, "delta": 500 } },
  "itemsGained": [ { "item": "water", "count": 3 } ] }
```

Items are compared by name, not by slot: an item moving slot is not a change anyone
cares about, and reporting it as one would bury the ones that matter. Position needs
to move more than a metre (`moveThreshold`) to count, or standing still reads as drift.

`restore` gives test isolation: a scenario that runs twice needs the second run to
start where the first one did, and restoring by hand is the part you forget.

Position comes from the client, not from `PlayerData` — the persisted position lags by
a save interval, and restoring to it would silently teleport you somewhere you were
minutes ago.

### The rest

| Tool | What it does |
| --- | --- |
| `convar` | Read or set a server convar; optionally replicate it to clients |
| `routing_bucket` | Move a player into a private instance, or read which one they are in |
| `watch_state` | Record statebag writes — the half of the traffic `watch_events` cannot see |
| `server_entity` | List every networked entity **with nobody connected**; move and delete them |
| `perf` | Server tick lag, entity counts, resource counts, onesync; or client frame time over 30 frames |
| `export_call` | Invoke any export by name, server or client, with real JSON arguments |
| `bridge_methods` | Every RPC method name — these are what `batch` takes |

```jsonc
export_call { "resource": "qbx_core", "method": "GetPlayer", "args": [1] }
export_call { "resource": "sd-phone", "method": "isOpen", "side": "client" }
perf { "side": "both" }
routing_bucket { "bucket": 7 }
```

`export_call` is structurally a one-line eval chunk, but arguments never get spliced
into source, a missing resource reports itself properly, and there is nothing to
mistype into something destructive.

### `watch_state` — the other half of event spying

```jsonc
watch_state { "action": "add", "key": "fuel" }
// …do the thing…
watch_state { "action": "poll", "drain": true }
// -> { "bag": "entity:41", "key": "fuel", "value": 33, "replicated": true }
```

`watch_events` records event firings; this records statebag writes. Modern resources
increasingly publish state instead of emitting events, and a statebag write is
completely invisible to an event watcher — so without this, half the traffic on a Qbox
server cannot be observed at all. `side: "server"` (the default) works with nobody
connected; `side: "client"` also catches local-only writes that never leave the machine.

Omitting both `key` and `bag` watches everything, which on a populated server is
thousands of changes a minute. Allowed — sometimes it is the only way to find what a
resource touches — but the log is capped at 120 and `dropped` is reported, so a
truncated log never reads as a quiet one.

### `server_entity` — the world without a client

```jsonc
server_entity { "action": "list", "kind": "vehicle", "x": -484, "y": -1736, "radius": 50 }
server_entity { "action": "move", "netId": 125, "x": -484, "y": -1750, "z": 18.6 }
server_entity { "action": "delete", "netId": 125 }
```

`list` is the one that earns its place: every networked entity on the box with model,
netId, coords and owner, **with nobody connected at all**. Nothing else here can see
the world without a game client.

`create` exists and is honest about not working. Server-side creation on this box makes
the entity, never gives it an owner — ownership needs a position, which it never
receives, so it sits at the `-27648` sentinel — and then culls it. The tool detects
that, deletes the corpse and tells you to use `spawn_vehicle`, `spawn_ped` or `place`
instead, which create client-side and work.

---

## 4. `batch` — the efficiency tool

Up to 25 bridge methods, in order, in **one HTTP round trip**, each seeing the effects
of the last.

Any real check is "set up, act, assert". As three tool calls that is three round trips
with gaps in which the world moves; as one batch it is one request.

```jsonc
batch { "calls": [
  { "method": "client.spawn_vehicle", "params": { "model": "sultan" } },
  { "method": "client.vehicle", "params": { "action": "mods", "performance": "max",
                                            "colours": { "primary": 38, "secondary": 0 } } },
  { "method": "client.vehicle", "params": { "action": "damage", "body": 420, "tyre": 0 } },
  { "method": "client.vehicle", "params": { "action": "fuel", "fuel": 12 } }
] }
```

Entries name **raw RPC methods** (`server.give_item`, `client.state`), not tool names.
`bridge_methods` lists them; an unknown method also returns the full list.

`stopOnError` defaults to true. Batches cannot nest.

---

## 5. Controlling the world — needs you in-game

### `world`

| Action | Does |
| --- | --- |
| `get` | Clock, weather, wind, blackout, zone, valid weather names |
| `time` | Set hour/minute for everyone, optionally freeze the clock |
| `weather` | Set weather for everyone |
| `blackout` | Kill the city lights |
| `wind` | Speed and direction |
| `waypoint` | Read the map waypoint, or set one |
| `ground` | **Probe the true ground height at x,y** |
| `stream` | Wait for an area to load in |

```jsonc
world { "action": "time", "hour": 3, "minute": 30, "freeze": true }
world { "action": "weather", "weather": "THUNDER" }
world { "action": "ground", "x": -484.31, "y": -1736.36 }
```

Time and weather route through `Renewed-Weathersync`'s GlobalState keys when it is
running. This matters: a client-side `SetWeatherTypeNow` is reverted within seconds by
the sync resource, so the naive approach appears to do nothing.

The ground probe is how a coordinate gets into a config file without being a metre
under the pavement — `GetGroundZFor_3dCoord` answers instantly and *wrongly* for
anything not already streamed, so this requests collision and retries.

### `camera`

Put a scripted camera anywhere and point it at a coordinate or an entity, then
screenshot through it. The only way to photograph something you are not standing in
front of — a prop on a roof, an interior, a vehicle from the front.

```jsonc
camera { "action": "orbit", "radius": 9, "heading": 40, "pitch": 22, "fov": 45 }
camera { "action": "set", "x": -484, "y": -1736, "z": 25, "atX": -484, "atY": -1746, "atZ": 18 }
camera { "action": "clear" }     // always finish with this
```

`orbit` places the camera on a sphere around the subject, so you can ask for "from the
south east, slightly above" without doing trigonometry.

### `marker`

Persistent debug markers and map blips with 3D labels. Coordinates in a config file
cannot be checked by reading them; drawing the whole list turns "are these door
positions right" into one screenshot.

```jsonc
marker { "action": "add", "points": [
  { "x": -484, "y": -1746, "label": "stash A" },
  { "x": -494, "y": -1736, "label": "stash B" }
], "colour": { "r": 0, "g": 200, "b": 255 }, "scale": 1.5 }

marker { "action": "list" }
marker { "action": "clear" }
```

Omit `z` on a point and it is dropped onto the measured ground automatically.

### `raycast`

Cast a ray down the camera (or forward from the ped, or between two explicit points)
and report what it hits: entity, model, network id, exact impact coordinate, surface
normal and material.

```jsonc
raycast {}                                    // what is under the crosshair
raycast { "from": "ped", "distance": 5 }
```

This is how you identify a prop's model name instead of guessing it off a screenshot,
and how you get a placement coordinate that is genuinely on a surface.

### Also here

| Tool | What it does |
| --- | --- |
| `teleport` | Move you (and your car); omit z to land on the ground |
| `goto` | Walk/run/sprint/drive there with real pathfinding, with stuck detection |
| `find_entities` | Scan objects/peds/vehicles by model, nearest first |
| `entity_info` | Deep dump of one entity: model, health, owner, netId, statebag |
| `model_check` | Validate a list of model names, optionally proving each streams |
| `spawn_vehicle` / `spawn_ped` / `delete_entity` | Put things in the world and take them out |
| `kvp` | Read another resource's persisted client settings |

```jsonc
model_check { "models": ["prop_dumpster_01a", "prop_typo_here", "adder"] }
find_entities { "kind": "object", "models": ["prop_dumpster_01a"], "radius": 100 }
goto { "x": -484, "y": -1736, "mode": "sprint" }   // async — poll with job_poll
```

`model_check` turns a config full of prop names — half of which are typos or DLC-only —
into a pass/fail table in one call, rather than one crashed spawn at a time.

---

## 6. Entities

### `vehicle` — 14 actions

Targets the vehicle you are in, then the last one you were in, then the nearest — or an
explicit `netId`.

| Action | Does |
| --- | --- |
| `info` | Full dump: model, plate, health, fuel, mods, colours, extras, doors, tyres, occupants |
| `repair` | Fixed, deformation cleared, tyres restored, dirt cleared |
| `damage` | Engine/body/tank health, dirt, burst a tyre, smash a window, break a door, explode |
| `fuel` | Written to the native, the decor **and** the statebag |
| `plate`, `mods`, `extras`, `doors`, `lock`, `engine`, `seat`, `flip`, `freeze`, `speed` | as named |

```jsonc
vehicle { "action": "info" }
vehicle { "action": "damage", "engine": 150, "body": 420, "tyre": 0 }
vehicle { "action": "mods", "performance": "max", "neon": { "r": 0, "g": 180, "b": 255 } }
vehicle { "action": "fuel", "fuel": 12 }
```

Deliberate damage is the point: waiting for a crash to produce the right engine health
is not a test, it is a hobby.

### `ped` — 12 actions

Defaults to your ped, works on any ped, so a spawned NPC can be posed rather than
waited for.

`info`, `anim`, `scenario`, `ragdoll`, `clear_tasks`, `enter_vehicle`, `exit_vehicle`,
`invincible`, `freeze`, `health`, `model`, `component`

```jsonc
ped { "action": "anim", "dict": "amb@world_human_smoking@male@male_a@base", "anim": "base", "flag": 49 }
ped { "action": "scenario", "scenario": "WORLD_HUMAN_SMOKING" }
ped { "action": "invincible", "enabled": true }
ped { "action": "component", "components": { "11": { "drawable": 5, "texture": 0 } } }
```

### `weapon` — 6 actions

`current`, `list`, `give`, `ammo`, `remove`, `remove_all`.

Note this is the raw game layer: **ox_inventory owns the weapon list on this server**,
so a raw give will not appear in the inventory UI even though the ped is holding it.
Good for arming yourself before a fight; not for testing the inventory.

### `interact` — acting as the player

| Action | Does |
| --- | --- |
| `use_item` | Use an item by name — its slot is looked up |
| `use_slot` | Use an exact slot |
| `command` | Run a client command, e.g. an emote |
| `chat` | Say something |
| `nui_message` | Post a message into a NUI, optionally taking focus |
| `notify` | Fire an ox_lib notification |

```jsonc
interact { "action": "use_item", "item": "phone_black" }
interact { "action": "command", "command": "e dance" }
interact { "action": "nui_message", "message": { "action": "open", "app": "bank" }, "focus": true }
```

`use_item` takes the real path an item takes — client → server export → client — and
**waits out that round trip**, so the result can be asserted immediately. Checking on
the next call instead reads a false negative; that has produced a wrong "the item path
is broken" conclusion before.

---

## 6b. Reading and driving the interface

FiveM's CEF exposes a **Chrome DevTools Protocol endpoint on `127.0.0.1:13172`**. The
root UI is one page and every resource's NUI is an iframe inside it — 75 on this box.
One connection reaches every interface on the server.

That is the difference between looking at the UI and querying it. Screenshots answer
"does it look right"; these answer "does the button exist, what does it say, is it
visible, what did the JavaScript throw".

| Tool | What it does |
| --- | --- |
| `nui_list` | Every loaded interface and which are actually showing |
| `nui_eval` | Run JavaScript in a resource's NUI — the counterpart to `client_lua` |
| `nui_query` | Find elements by CSS selector: text, classes, visibility, position |
| `nui_click` | Click an element by selector |
| `nui_errors` | **JavaScript errors, attributed to the resource that threw them** |
| `nui_network` | **Every callback the interface invoked, with its payload** |
| `nui_screenshot` | The NUI layer alone, optionally clipped to one element |

```jsonc
nui_list { "visibleOnly": true }
nui_query { "resource": "ox_inventory", "selector": ".hotbar-container" }
nui_click { "resource": "sd-phone", "selector": ".app-icon", "text": "Bank" }
nui_errors { "drain": true }
```

**`nui_click` is the answer to the `RegisterNUICallback` problem.** No native invokes a
NUI callback from Lua — the message path only runs the other way. Clicking the element
that fires it works, and unlike `send_input` it needs no window focus, guesses no
coordinates and does not take the mouse from whoever is at the machine. It dispatches
real pointer *and* mouse events, not just `element.click()`, because most UI frameworks
listen for the former.

**`nui_errors` sees what nothing else can.** A NUI that fails to render leaves nothing
in the F8 console and nothing in the server log, which is why a broken interface
usually presents as a blank screen and no explanation. Check it first when a UI does
not appear. It only holds errors thrown since the MCP connected.

**`nui_network` is the other half of a click.** A `RegisterNUICallback` is an ordinary
POST to `https://<resource>/<callback>`, so the payload Lua receives is right there on
the wire. That is how you learn a UI's callback names and argument shapes without
reading its source, and how you confirm a click did what it looked like it did. The
HTTP status is a free bonus: **404 means that callback is not registered in Lua**.

```jsonc
nui_click   { "resource": "sd-phone", "selector": ".app-icon", "text": "Bank" }
nui_network { "drain": true }
// -> 21:02:58  sd-phone -> sd-phone:openApp
//        {"app":"bank","source":"icon"}
```

`nui_list` measures visibility by counting elements that would actually put ink on the
screen. FiveM leaves all 75 iframes mounted at all times and most React NUIs keep a
full-viewport root div that is merely empty when closed, so "is the iframe displayed"
answers nothing — it reports every interface as visible.

## 7. Seeing the game

### `screenshot` vs `window_capture` — pick the right one

| | Sees the world | Sees the NUI |
| --- | --- | --- |
| `screenshot` | yes | **no** |
| `window_capture` | yes | **yes** |

`screenshot` captures the game's render target only. The NUI/CEF layer never appears —
not your menu, not another resource's. **A blank screenshot over an open menu is not
evidence of anything.**

`window_capture` photographs the desktop window instead, so it returns the game *and*
the whole interface: HUD, minimap, speedometer, menus, key prompts.

```jsonc
window_capture {}
window_capture { "scale": 0.45, "quality": 70 }
window_capture { "left": 800, "top": 300, "width": 900, "height": 600 }   // crop
```

It uses `PrintWindow` with `PW_RENDERFULLCONTENT`, not a screen BitBlt. This is
load-bearing: FiveM presents through DXGI flip model, which a GDI read of the desktop
cannot see, so `CopyFromScreen` returns whatever stale bitmap DWM still holds — on this
box, the *launcher page* the window showed hours earlier. That looks like a working
capture of a broken game, which is the worst possible failure. The capture samples an
8×8 grid to detect a uniform frame and reports which method produced the image.

Needs the game windowed or borderless.

### `send_input`

Real keyboard and mouse input to the game window. The only way to press a button inside
a NUI, because **no native invokes a `RegisterNUICallback`** — the message path only
runs the other way.

```jsonc
send_input { "keys": ["escape"] }
send_input { "text": "hello" }
send_input { "click": { "x": 960, "y": 540 } }      // window-relative
```

Coordinates are window-relative, so they can be read straight off a `window_capture`.

It only sends when the game is **genuinely foreground**. `SetForegroundWindow` is a
request Windows refuses from a background process under the foreground lock, and it
fails silently — so the keys would land in whatever window is actually in front, your
editor included. The tool verifies with `GetForegroundWindow` and refuses rather than
typing somewhere else. If it refuses: click the game window once and retry.

### Other observation

| Tool | What it does |
| --- | --- |
| `state` / `coords` | Cheapest orientation; `coords` returns a pasteable `vector4(...)` |
| `nui_state` | Whether NUI has focus, cursor, HUD/radar hidden, player control |
| `logs` | Both consoles, cursored — only what is new since the last read |
| `watch_events` / `watch_poll` / `watch_clear` | Record every firing of named events with their arguments |
| `inventory` / `player_data` / `players` | The player side |
| `game_window` | Position, size and owning process of the FiveM window |

```jsonc
watch_events { "names": ["sd-dumpsters:client:reward", "ox_inventory:updateInventory"] }
// …do the thing…
watch_poll { "drain": true }
```

`watch_events` turns "did this resource actually emit what it claims" into an assertion
instead of a guess. It registers them as net events too, so server→client traffic is
caught as well.

---

## 8. Running code and events

| Tool | What it does |
| --- | --- |
| `server_lua` / `client_lua` | Arbitrary Lua, `print()` captured, `return` sends a value back |
| `exec_async` | Client Lua with **no deadline** — returns a jobId |
| `job_poll` / `job_list` | Collect an async job; live progress while running |
| `wait_for` | Poll a chunk until it returns truthy (≤12s) |
| `ox_callback` | Invoke any `lib.callback.register` as the player, with a real source |
| `fire_event` | Fire an event in any of four directions |

### `fire_event` directions

- `to_client` (default) — server → player, i.e. `TriggerClientEvent`
- `on_server` — server-local `TriggerEvent`, **no `source`**
- `from_client` — player → server with a **real `source`**; the faithful way to test a
  `RegisterNetEvent`
- `on_client` — client-local `TriggerEvent`

### The async rule

Menus open, items resolve and peds arrive a beat after the call that triggered them.
Checking immediately afterwards reads a false negative.

- Under 12 seconds → `wait_for`
- Over 12 seconds → `exec_async` + `job_poll`

```jsonc
wait_for { "code": "return exports['sd-phone']:isOpen()", "timeoutMs": 5000 }
```

`ox_callback` reaches the guts of most Qbox/ox resources directly — loot rolls,
availability checks, shop transactions — without walking to a target zone or passing a
minigame.

### A footgun worth knowing

`server_lua` runs chunks under a custom env whose `print` appends to a local buffer. A
closure registered from a chunk (e.g. an `AddEventHandler`) keeps that env as an
upvalue, so when it fires later its output goes to an orphaned buffer and vanishes from
both the console and the response. Use `GlobalState` to observe deferred callbacks.

---

## 9. Lifecycle

| Tool | What it does |
| --- | --- |
| `restart_resource` | restart / start / stop / ensure, with the after-state verified |
| `list_resources` | All resources with state and version, filterable |
| `run_command` | Any server console command |
| `mark_logs_read` | Move the log cursors to the end so the next read is only new output |

### sd-mcp cannot restart itself

Stopping the resource that owns the HTTP handler tears down a Lua state the scripting
core still holds references into. Three routes were tried and **all three crash the
whole server**:

1. `StopResource(self)` then `StartResource(self)` inline — the stop ends the Lua state,
   so the next line never runs. Silently reports success and does nothing.
2. `ExecuteCommand('ensure sd-mcp')` from the request — `ExecuteCommand` is
   **synchronous**, so the stop happens while the HTTP response is still referenced.
   `Assertion failure: refIt != bookmarkRefs.resourceInsertionIterators.end()`.
3. The same command from sd-mcp's own timer — the restart *appears* to succeed, then
   SIGSEGV a second later.

`sd-mcp-reloader` exists solely to be a different resource: it takes the request, waits
a second so nothing of sd-mcp's is executing, and does the stop from its own context —
exactly what a human typing `restart sd-mcp` does.

With it running, `restart_resource sd-mcp` works. Without it the call refuses rather
than crashing, and `run_command` refuses the equivalent console command too.

---

## 9b. Building, measuring and checking

| Tool | What it does |
| --- | --- |
| `scenario` | Saved, re-runnable suites of bridge calls with assertions |
| `watch_log` | Block until a log pattern appears — or until a fail pattern does |
| `visual_diff` | Save a screenshot baseline, later compare and get % changed + a highlighted diff |
| `scene` | Record every spawned entity near you under a name; put them all back later |
| `place` | Spawn a prop, nudge it, finish, get a pasteable `vector4(...)` |
| `stress` | Spawn N vehicles/peds/props, measure the frame cost, clean up |
| `profile` | Open FiveM's resource monitor for a per-resource CPU table |
| `db_schema` | Tables and columns, so column names stop being guesswork |
| `ace_check` | Whether a principal is allowed an ACE object — why a command is denied |

### `scenario` — the regression suite

```jsonc
scenario { "action": "save", "scenario": {
  "name": "smoke",
  "description": "Bridge health, registries and a live vehicle round trip.",
  "steps": [
    { "label": "server is up", "method": "server.perf",
      "expect": [ { "path": "result.players", "op": "gte", "value": 1 } ] },
    { "label": "police job has grades", "method": "server.shared",
      "params": { "kind": "jobs", "query": "police" },
      "expect": [ { "path": "result.entries.0.grades.4.name", "op": "contains", "value": "Chief" } ] },
    { "label": "spawn a vehicle", "method": "client.spawn_vehicle", "params": { "model": "sultan" },
      "expect": [ { "path": "result.netId", "op": "exists" } ] },
    { "label": "clean up", "method": "client.delete_vehicle", "params": {},
      "expect": [ { "path": "result.deleted", "op": "truthy" } ] },
    { "label": "a bad item is refused", "method": "server.give_item",
      "params": { "name": "definitely_not_an_item" }, "expectFailure": true }
  ] } }

scenario { "name": "smoke" }        // re-run it after any change
```

Paths are dot notation into the reply and index arrays numerically
(`result.entries.0.grades.4.name`). Operators: `eq ne gt gte lt lte contains matches
truthy falsy exists missing`. `expectFailure` marks a step that is *supposed* to fail.
A failed assertion does not stop the run by default — the second failure is usually the
one that explains the first.

### `watch_log` — stop guessing at sleeps

```jsonc
watch_log { "pattern": "Started resource sd-phone", "failPattern": "SCRIPT ERROR" }
```

Primes the cursor first, so it only considers output produced from that moment on —
otherwise the pattern matches something from ten minutes ago and returns instantly with
the wrong answer.

### `place` — coordinates for a config file

```jsonc
place { "action": "start", "model": "prop_barrel_01a" }
place { "action": "move", "dx": 1.5, "dz": 0.5, "dh": 45 }   // iterative nudges
place { "action": "to_aim" }                                  // or put it where you look
place { "action": "finish", "keep": false }
// -> "vector4": "vector4(-483.55, -1738.23, 18.57, 45.00)"
```

## 10. Recipes

### The edit–test loop

```
mark_logs_read                        ignore everything already logged
  …edit a file…
lua_check    { resource }             compile-check, ~1s
lint         { resource }             did I break a call site?
restart_resource { name }             reload
watch_log    { pattern, failPattern } wait for ready, or for the error
nui_errors   { drain: true }          did the interface throw?
scenario     { name }                 re-run the suite that proved it worked
window_capture / screenshot           confirm visually
```

**Adding a *new file* to a resource needs `run_command "refresh"` before the restart.**
Otherwise the client keeps its cached file list, the new file never loads, and the
symptom is an op that exists on the server and is "unknown" on the client.

### Find a feature and trigger it without playing the game

```jsonc
code_index { "kind": "callback", "query": "dumpster" }     // 1. find the name
ox_callback { "name": "sd-dumpster:server:searchDumpster", "args": [1] }  // 2. call it
inventory {}                                                // 3. assert
```

No walking to a target zone, no minigame, no waiting on a percentage chance.

### Verify a UI actually opened — and drive it

```jsonc
interact { "action": "use_item", "item": "phone_black" }
nui_list  { "visibleOnly": true }                          // is it actually showing?
nui_errors {}                                              // or did its JS throw?
nui_query { "resource": "sd-phone", "selector": ".app-icon" }
nui_click { "resource": "sd-phone", "selector": ".app-icon", "text": "Bank" }
window_capture {}                                          // confirm visually
```

`screenshot` here would return a picture with no UI in it and tell you nothing.

### Reproduce a random ambush on demand

```jsonc
spawn_ped { "model": "a_m_m_tramp_01", "hostile": true, "weapon": "WEAPON_KNIFE" }
player_attack { "weapon": "WEAPON_BAT" }    // async — poll with job_poll
heal {}
```

Note `player_attack` **loses**: `TaskCombatPed` on a *player* ped does not dodge or
block like an NPC. Give yourself a gun or nerf the NPC when the fight is not the thing
under test.

### Validate a config file's coordinates

```jsonc
marker { "action": "add", "points": [ /* every entry in the config */ ] }
world  { "action": "ground", "x": …, "y": … }     // for any that look wrong
camera { "action": "orbit", "radius": 12, "pitch": 40 }
window_capture {}
marker { "action": "clear" }
```

### Check something actually persisted

```jsonc
sql { "query": "SELECT plate, fuel, mods FROM player_vehicles WHERE citizenid = ?",
      "params": ["ABC12345"] }
```

---

## 11. Gotchas

| Thing | Reality |
| --- | --- |
| `screenshot` and NUI | Never appears. Use `window_capture`. |
| `send_input` | Refuses unless the game is foreground — by design. Click the game and retry. |
| Restarting sd-mcp | Needs `sd-mcp-reloader`; otherwise it refuses. |
| `player_data.position` | The *persisted* position, not live. Use `state` or `coords`. |
| Item names | Server-specific. `bread` does not exist; `sandwich` does. Use `items`. |
| GlobalState | Cannot be enumerated. Ask `statebag` for a key. |
| Weather set client-side | Reverted by the sync resource within seconds. `world` handles this. |
| Async effects | Check too soon and you read a false negative. `wait_for` / `exec_async`. |
| `player_attack` | Loses fights. Heal afterwards. |
| First `logs` read | Returns a tail; cursors are per-session and in memory. |
| Changing the Node side | Restart Claude Code — the MCP process is long-lived and does not reload. |
| Adding a new file to a resource | `refresh` before restarting, or the client keeps its cached file list. |
| `lint` findings | Filtered hard by default. If a real problem is missing, put a layer back with `allResources` / `includeShims` / `includeUninstalled` / `includeDynamic`. |
| `nui_errors` | Only holds what was thrown since the MCP connected. |
| `visual_diff` | Baseline and comparison must be the same size — re-save after resizing the game window. |

---

## 12. Development

```bash
node scripts/probe.mjs                                # list every registered tool
node scripts/probe.mjs health                         # call one
node scripts/probe.mjs items '{"query":"burger"}'     # call with args
```

`probe.mjs` boots the server over stdio exactly as Claude Code does, so anything that
works there works in the editor. To hit the bridge without the MCP layer at all, POST
to `http://127.0.0.1:30120/sd-mcp/rpc` with `{ token, method, params }`.

### Layout

```
src/index.js          registers the nine tool modules; nothing else
src/helpers.js        call/render/fail, shared by every module
src/rpc.js            the HTTP client and its error messages
src/logs.js           cursored log reading
src/code-index.js     the static index of exports/events/callbacks
src/lint.js           the cross-check, and every filter that makes it usable
src/scenario.js       saved suites, assertions, the runner
src/cdp.js            the persistent DevTools session into the NUI
src/desktop.js        PowerShell: window capture and synthetic input
src/visual.js         baseline capture and pixel diffing
src/tools/*.js        core, data, world, entities, code, desktop, nui, quality, build
scenarios/*.json      saved test suites
baselines/*.jpg       saved visual baselines

resources/[standalone]/sd-mcp/
  shared/util.lua     sanitize, runChunk, small helpers — dependency-free on purpose
  client/main.lua     transport, core ops, the async job registry
  client/world.lua    environment, camera, markers, rays, models, kvp, perf
  client/entities.lua vehicles, peds, weapons, interaction, exports
  server/main.lua     HTTP surface, client dispatch, targeting
  server/verbs.lua    core verbs and every client passthrough
  server/data.lua     batch, sql, registries, statebags, snapshots, perf
```

---

## 13. Security

The bridge is a remote code execution endpoint by design. It is bound to the server's
HTTP handler and gated by the `sd_mcp_token` convar, which defaults to `sd-mcp-dev`.
`sql` additionally requires `allowWrite` on anything that is not a read.

**This belongs on a development server only.** If it ever points at a box reachable
from the internet, set a real token in `server.cfg`:

```
set sd_mcp_token "something-long-and-random"
```

and match it in `.mcp.json` under `FIVEM_MCP_TOKEN`.

## 14. The game port: `server_info` and `run_command` over rcon

Everything above goes through sd-mcp, and sd-mcp is a resource - the first thing a
restart, a broken `server.cfg` or a missing `ensure` takes away. The game port
itself answers two things with nothing installed.

### `server_info`

A `getinfo` datagram on the game port (UDP, the same port as the HTTP bridge).
Hostname, players, max clients, game build. No password.

```
server_info
→ hostname: my dev box
  players:  1/48
  build:    3258 (sv_infoVersion)
```

This is the difference between "the server is down" and "the resource is not
started": `health` prints both a `bridge:` and a `server:` line for that reason.

### `run_command` over rcon

```
run_command { "command": "status" }
→ [via rcon 127.0.0.1:30120] status
  ...the actual output...
```

With `set rcon_password "..."` in `server.cfg` (read at startup - the convar is
read-only afterwards, so a restart applies it), `run_command` uses rcon by default:
the command runs as `system.console`, and **everything it prints comes back in the
reply** - the bridge route could only ever say "read the log". Pass
`transport: "bridge"` to force the old route, `"rcon"` to insist on the new one;
`auto` falls back to the bridge when the game port does not answer.

The password is read from the `server.cfg` next to `FIVEM_RESOURCES_DIR`;
`FIVEM_RCON_PASSWORD` overrides. It cannot contain whitespace - the protocol splits
on the first space. The server rate-limits rcon to 0.2/s (burst 5) until a password
is accepted, so a wrong password shows up fast and a right one is never throttled.

## 15. The client's own console: `client_console` and `client_command`

A Legacy client listens on `127.0.0.1:29200` - `29300` for a `-cl2` second instance -
and streams its console to anyone who connects. It is the live version of the
`CitizenFX_log_*` file that `logs` reads, minus the flush delay, plus a way in.

### `client_console`

| Action | What it does |
| --- | --- |
| `read` | Recent lines, newest `limit` (default 200). Filter by `channel`, `contains`, `pattern`; page with `afterSeq` - every line carries its `seq` |
| `wait` | Block until a line matches `pattern` (regex over `channel: message`), up to `timeoutMs` (60 s max per call - loop for longer). The assertion primitive: "did my resource print X?" |
| `commands` | The console commands the client announced. The client sends its full list (about a thousand: `connect`, `disconnect`, `quit`, `cl_*`, what resources registered) only to the **first** connection after it starts; later connections see only commands registered since. Connect once, early, if the list matters |
| `status` | Connected or not, which port, and the command line of the process on the other end (`-cl2` tells the bot from the human) |

```
client_console { "action": "wait", "pattern": "script:my-res.*ready", "timeoutMs": 15000 }
→ matched /script:my-res.*ready/:
  seq 1187  [script:my-res] client ready
```

The port follows `FIVEM_CLIENT_INSTANCE`: `bot` → 29300 only, `human` → 29200 only,
`newest` → whichever answers. Pin it with `FIVEM_DEVCON_PORT`. The socket has no
authentication and binds to loopback; nothing here needs more.

### `client_command`

Types into that console with full local privileges and returns what it printed
(output is done after 400 ms of silence, `quietMs` to change).

```
client_command { "command": "connect 127.0.0.1:30120" }
client_command { "command": "disconnect" }
client_command { "command": "cl_drawfps 1" }
```

This is the console context - not chat. A `RegisterCommand` from a resource is
reached with `interact` action `command`, or server-side with `run_command`.

## 16. Starting and stopping the game: `launch_game`, `quit_game`

```
launch_game { "instance": "bot" }                 # FiveM.exe -cl2 +connect <server> +set sd_mcp_bot 1
launch_game { "instance": "human", "server": "" } # a normal client, to the main menu
quit_game   { "instance": "bot" }                 # `quit` over the console, then watch it exit
quit_game   { "force": true }                     # kill the process tree
```

`launch_game` refuses when that instance is already running, and warns when a
human client is up alongside a bot launch: only one client can own the CDP port
13172, so the `nui_*` tools follow whoever got there first. Loading takes a while -
follow with `client_console wait` for a join line, then `bot_ready`.

## 17. `send_input`, in-process

`send_input` no longer shells out to PowerShell per call. It uses Win32
`SendInput` directly (koffi, a prebuilt FFI - no compiler), which changes what it
can do:

| Field | What it does |
| --- | --- |
| `keys` | Tap in order. Scan codes, which is what GTA's raw input requires |
| `hold` / `release` | Press and leave down across calls - walk with `hold: ["w"]`, aim with `hold: ["rbutton"]`… later `release: ["w"]` or `"all"`. Held keys are released if this process exits |
| `text` | Unicode events - the path a CEF field and the F8 console read |
| `click` / `moveTo` | Window-relative, straight off a `window_capture` |
| `moveBy` | Relative motion: turns the camera in-game |
| `scroll` | Wheel clicks, positive up |
| `restoreFocus` | Give focus back to the window that had it |

The foreground rule is unchanged: the game is brought to the front and **nothing
is sent if Windows refused**, because the keystrokes would otherwise land in the
editor. `game_window` gained `focus`, `restore` and `release_keys` actions and
reports `foreground` and `held`.

## 18. Prompts

Three playbooks ship as MCP prompts, so a client can run them by name instead of
rediscovering the order:

- **`edit_test_loop(resource, change?)`** - mark logs, `lua_check`, restart, error
  scan on both consoles, then a real assertion. The loop from section 10.
- **`test_resource(resource, expectations?)`** - ground state, static check, clean
  restart, client half, scenario, evidence, PASS/FAIL table with UNVERIFIED rows
  kept honest.
- **`smoke_check`** - one sweep: bridge, server, rcon, console, logs, perf, window.
  Diagnosis only.

## 19. Tests

```
npm test
```

Offline, no GTA V: a fake FXServer game port (UDP `getinfo`/`rcon`, byte-exact),
a fake client console socket (AINF/CHAN/CVAR/PRNT/CMND framing written from the
CitizenFX source independently of the parser), the INPUT struct layout, the
launch arguments, the input planner, and the MCP surface itself over an in-memory
transport. CI runs it on Linux and Windows. The live regression suite
(`npm run regression`) still needs the real thing.
