# fivem-mcp

THIS IS VIBE CODED TEEHEE

An MCP server that lets **Claude Code drive a live FiveM server and a running game
client**. It can run Lua on either side, query and write the database, spawn and
pose entities, move players, change jobs, items and money, read and click in-game
menus, take screenshots, send real keyboard and mouse input, start and quit the
game, and read both consoles. On top of that it adds code search, linting and
saved test scenarios, so Claude can edit a resource, reload it and prove it works.

**91 tools · 3 prompts · 70 bridge methods.** Deep-dive reference with examples:
[CAPABILITIES.md](CAPABILITIES.md). Unattended game client: [BOT-CLIENT.md](BOT-CLIENT.md).

> [!WARNING]
> The bridge is a **remote code execution endpoint by design**. Anyone holding its
> token can run any Lua on your server and every connected client and write your
> database. Run it on a **development server only**, and set your own token
> ([Security](#security)).

## Contents

- [What it can do](#what-it-can-do)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Tool reference (all 97)](#tool-reference)
- [Prompts](#prompts)
- [Bridge methods (for batch and scenario)](#bridge-methods)
- [Working with it](#working-with-it)
- [Configuration](#configuration)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [Development](#development)

## What it can do

| Area | In plain terms |
| --- | --- |
| **Run code** | Execute Lua on the server or on a player's client, JavaScript inside any resource's NUI, and call any export with real JSON arguments |
| **Database** | Run SQL against the live database through oxmysql, browse tables and columns, and snapshot a player to diff exactly what an action changed |
| **Players** | Give and remove items, clear inventories, set jobs and money, heal and revive, teleport, walk or drive somewhere by pathfinding, move between routing buckets |
| **World & entities** | Spawn vehicles, peds and props; fight, damage, repair, refuel, mod and explode vehicles; animate and dress peds; set time, weather and blackout; place props and get `vector4` coordinates back |
| **Events & state** | Fire events in any direction with a real `source`, call ox_lib callbacks as a player, read and write statebags, convars and client KVP, and record every event or statebag write as it happens |
| **Server control** | Start, stop, restart and ensure resources; run console commands (with output over rcon); check ACE permissions; read server and client logs |
| **In-game UI (NUI)** | List loaded interfaces, query elements by CSS selector, click them, read what they posted back to Lua, and catch JavaScript errors that never reach a log |
| **Seeing the game** | Screenshot the world, capture the whole window including menus and HUD, point a scripted camera anywhere, drop labelled markers, and pixel-diff against a saved baseline |
| **Real input** | Send keyboard and mouse input to the game window: tap, hold and release keys, type text, click and scroll |
| **Game process** | Launch FiveM connected to your server, type into its F8 console and read it live, and quit it |
| **Code quality** | Index every export, event, callback and command on the box; lint for events nobody listens to and exports that don't exist; compile-check Lua with the server's own loader |
| **Testing** | Batch up to 25 steps in one request, save and re-run scenarios with assertions, save and restore entity scenes, and stress-test frame rate with 150 spawned entities |
| **Bot client** | Run a second, unattended game client that Claude drives, so client-side tools work with nobody at the keyboard ([BOT-CLIENT.md](BOT-CLIENT.md)) |

## How it works

```
Claude Code ──stdio──► fivem-mcp (Node) ──HTTP──► sd-mcp (server resource) ──event──► sd-mcp (game client)
                          │
                          ├─ UDP getinfo / rcon on the game port ──► FXServer console (works with sd-mcp stopped)
                          ├─ TCP 127.0.0.1:29200 / 29300 (devcon) ──► the client's F8 console
                          ├─ Chrome DevTools 127.0.0.1:13172 ──► the game's NUI (CEF)
                          ├─ Win32 SendInput + PrintWindow ──► the game window (input, capture)
                          └─ disk ──► server log, client logs, every resource's source
```

Three pieces:

| Piece | In this repo | Goes where | Role |
| --- | --- | --- | --- |
| `sd-mcp` | `resources/sd-mcp` | your server's `resources/` | FiveM resource: the HTTP endpoint (`/sd-mcp/rpc`) plus the client-side executor |
| `sd-mcp-reloader` | `resources/sd-mcp-reloader` | your server's `resources/` | About 30 lines. Restarts sd-mcp from outside, because a resource that stops itself crashes the server |
| `fivem-mcp` | `mcp-server/` | the PC running Claude Code | The Node MCP server Claude Code talks to over stdio |

### What each tool needs to work

| Needs | Tools |
| --- | --- |
| **Nothing but the disk** | `code_index`, `resource_info`, `lint` |
| **The FXServer running** (no resource) | `server_info`, `run_command` over rcon |
| **sd-mcp started** | server-side tools: `sql`, `items`, `shared_data`, `convar`, `statebag`, `server_entity`, `restart_resource`, `lua_check`, `perf`, … |
| **A game client connected** | client-side tools: `state`, `teleport`, `vehicle`, `ped`, `raycast`, `camera`, `client_lua`, … |
| **The game's CEF debugger (port 13172)** | `nui_list`, `nui_eval`, `nui_query`, `nui_click`, `nui_errors`, `nui_network`, `nui_screenshot` |
| **The game window, windowed or borderless** | `window_capture`, `visual_diff`, `send_input`, `game_window` |
| **A Legacy client's console socket** | `client_console`, `client_command`, graceful `quit_game` |

Client-side tools need a real game client, which is either **you** in-game or the
**bot client**. No headless FiveM client exists, because these tools need a process
that hosts client Lua and owns entities, not just a network peer.

## Requirements

| Requirement | Notes |
| --- | --- |
| **Windows 10/11** | Input, window capture, visual diff and the launcher use Win32 and PowerShell. The server-side tools work wherever Node runs. |
| **Node.js 22 or newer** | `package.json` says `>=20`, but the NUI tools use the global `WebSocket` that arrived in Node 22. |
| **Claude Code** | Or any MCP client that speaks stdio |
| **FXServer** | Built and tested on game build 3258 |
| **FiveM client** | The Legacy client for `client_console`/`client_command` (Enhanced removed the console socket). Windowed or borderless for capture and input. |
| **Qbox stack** for the player verbs | `qbx_core` (jobs, money, player data), `ox_inventory` (items), `ox_lib` (callbacks, notifications), `oxmysql` (`sql`, `db_schema`) |
| **Optional resources** | `screencapture` (needed by `screenshot`), `Renewed-Weathersync` (lets `world` time and weather stick) |

The world, entity, code, NUI, desktop and both `*_lua` tools don't depend on any
framework. When a required resource is stopped, the tool names it and fails; it
doesn't crash.

## Installation

### 1. Get the code

```powershell
git clone https://github.com/Github-Samuel/fivem-mcp.git
cd fivem-mcp
```

The repository is private. Accept the collaborator invite first
(`https://github.com/Github-Samuel/fivem-mcp/invitations`).

### 2. Install the two resources

Copy both folders into your server's resources, for example under `[standalone]`:

```powershell
Copy-Item -Recurse resources\sd-mcp, resources\sd-mcp-reloader "C:\txData\YourServer.base\resources\[standalone]\"
```

If your `server.cfg` already has `ensure [standalone]`, that covers both. Otherwise add:

```cfg
ensure sd-mcp
ensure sd-mcp-reloader
```

**One-time bootstrap** in the txAdmin live console (or the server console):

```
refresh
ensure sd-mcp
ensure sd-mcp-reloader
```

You should see `[sd-mcp] bridge up on /sd-mcp/rpc`. From now on both start with every server restart.

### 3. Set a token (do not skip)

The bridge falls back to the default token `sd-mcp-dev`, which is published in this
README. Pick a long random value and add it to `server.cfg`:

```cfg
set sd_mcp_token "replace-with-a-long-random-string"
```

Generate one in PowerShell:
`-join ((48..57)+(97..122) | Get-Random -Count 40 | % {[char]$_})`. The token is read
when sd-mcp starts, so restart it (`restart sd-mcp`) after changing it.

### 4. Optional: enable rcon

With rcon, `run_command` returns the command's output and keeps working while sd-mcp
is stopped:

```cfg
set rcon_password "another-long-random-string-without-spaces"
```

It's read at server startup, so restart the server. The MCP server finds the password
in `server.cfg` automatically; `FIVEM_RCON_PASSWORD` overrides it.

### 5. Install the MCP server

```powershell
cd mcp-server
npm install
```

### 6. Register it with Claude Code

**Option A: project `.mcp.json`.** Copy `.mcp.json.example` into your project and
edit the paths and token:

```json
{
  "mcpServers": {
    "fivem": {
      "command": "node",
      "args": ["C:\\path\\to\\fivem-mcp\\mcp-server\\src\\index.js"],
      "env": {
        "FIVEM_MCP_URL": "http://127.0.0.1:30120/sd-mcp",
        "FIVEM_MCP_TOKEN": "the same value as sd_mcp_token",
        "FIVEM_RESOURCES_DIR": "C:\\txData\\YourServer.base\\resources",
        "FIVEM_SERVER_LOG_DIR": "C:\\txData\\default\\logs",
        "FIVEM_CLIENT_INSTANCE": "bot"
      }
    }
  }
}
```

**Option B: one command, for every project.**

```powershell
claude mcp add fivem -s user `
  -e FIVEM_MCP_TOKEN=the-same-value-as-sd_mcp_token `
  -e FIVEM_RESOURCES_DIR=C:\txData\YourServer.base\resources `
  -e FIVEM_SERVER_LOG_DIR=C:\txData\default\logs `
  -- node C:\path\to\fivem-mcp\mcp-server\src\index.js
```

Set `FIVEM_CLIENT_INSTANCE=human` if you'll be driving your own client, not the bot.
Every other setting is listed in [Configuration](#configuration).

### 7. Check it works

Restart Claude Code, then ask it to call **`health`**. That one call checks every
layer (server, bridge, rcon, client console) and names the fix for anything that
fails. The `smoke_check` prompt runs a fuller sweep.

### 8. Optional: the bot client

For client-side tools with nobody playing, start a second FiveM instance
(`-cl2`) that identifies itself as the bot:

```powershell
.\scripts\launch-bot.ps1                              # or ask Claude: launch_game
.\scripts\launch-bot.ps1 -Server 127.0.0.1:30130 -Clean
```

Then log it into a character and spawn it with one idempotent call, the
`server.bot_ready` bridge method (through `batch`). Setup details, the convars and
FiveM's quirks (shared CEF port, Rockstar session auth) are all in
[BOT-CLIENT.md](BOT-CLIENT.md).

### Updating

```powershell
git pull
cd mcp-server; npm install
```

Copy the two resource folders over your server's copies again, restart sd-mcp
(`restart_resource sd-mcp` works while the reloader runs), then restart Claude Code.

<a id="tool-reference"></a>
## Tool reference (all 97)

`target` is a player server id on every client-side tool. If you leave it out, the
bot client is used when one is connected, otherwise the first connected player.
Parameters marked `*` are required; `a|b|c` lists the allowed values.

### Status & diagnostics (6)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `health` | Checks every layer in one call: FXServer up (getinfo), sd-mcp reachable, rcon password accepted, client console connected. Each failure names its fix. | — |
| `server_info` | Asks the server itself over UDP `getinfo`: hostname, players, max clients, game build. Needs no sd-mcp and no password. | — |
| `players` | Connected players with server id, character name, job, gang and money | — |
| `state` | A player's ped: coords, heading, health, armour, zone, street, vehicle, weapon | `target` |
| `coords` | Coords and heading plus a ready-to-paste `vector4(...)` | `target` |
| `perf` | Server tick lag, entity and resource counts, onesync; client frame time over 30 frames | `side: server\|client\|both`, `target` |

### Running code (9)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `server_lua` | Runs a Lua chunk on the server with every native and export; returns the value and `print()` output | `*code` |
| `client_lua` | Runs a Lua chunk on a player's client with every client native | `*code`, `target` |
| `exec_async` | Runs client Lua with no deadline and returns a job id right away, for anything that waits more than about 10s | `*code`, `label`, `target` |
| `job_poll` | Status, live progress, result and output of an `exec_async`, `goto` or `player_attack` job | `*jobId`, `forget`, `target` |
| `job_list` | Every job this session, running and finished | `target` |
| `wait_for` | Polls client Lua until it returns truthy (up to 12s), to avoid false negatives from checking too early | `*code`, `timeoutMs`, `intervalMs`, `target` |
| `export_call` | Calls any resource export on the server or a client with JSON arguments | `*resource`, `*method`, `args`, `side: server\|client`, `target` |
| `batch` | Runs up to 25 bridge methods in order in one request, each seeing the last one's effects | `*calls[{method, params}]`, `stopOnError` |
| `bridge_methods` | Lists every bridge method name `batch` and `scenario` accept | `query` |

### Server & resources (5)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `restart_resource` | Restarts, starts, stops or ensures a resource and reports its state. Restarting sd-mcp itself goes through the reloader. | `*name`, `action: restart\|start\|stop\|ensure` |
| `list_resources` | Every resource with state and version | `filter` |
| `run_command` | Runs a server console command, over rcon (output returned, works without sd-mcp) or through the bridge | `*command`, `transport: auto\|rcon\|bridge` |
| `convar` | Reads or sets a server convar, optionally replicated to clients | `*name`, `value`, `replicated` |
| `ace_check` | Checks whether a principal is allowed an ACE object ("why is my command silently denied?") | `*principal`, `*objects` |

### Logs & consoles (5)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `logs` | Reads the server console and/or the client F8 log. By default returns only what's new since the last read. | `source: server\|client\|both`, `mode: new\|tail`, `lines`, `only_errors`, `include_warnings`, `filter` |
| `mark_logs_read` | Moves the log cursors to the end, so the next `logs` shows only what your action produced | `source: server\|client\|both` |
| `watch_log` | Waits until a regex appears in a console (or a fail pattern appears first) | `*pattern`, `source: server\|client`, `timeoutMs`, `intervalMs`, `failPattern` |
| `client_console` | The client's live console stream: read lines, wait for a regex, list console commands, connection status | `action: read\|wait\|commands\|status`, `afterSeq`, `limit`, `channel`, `contains`, `pattern`, `timeoutMs` |
| `client_command` | Types a command into the client's F8 console (`connect`, `disconnect`, `quit`, `cl_drawfps 1`, …) and returns what it printed | `*command`, `timeoutMs`, `quietMs` |

### Database & framework data (4)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `sql` | Runs SQL through oxmysql on the live database. Anything but SELECT/SHOW/DESCRIBE/EXPLAIN needs `allowWrite`. | `*query`, `params`, `mode: query\|single\|scalar\|insert\|update`, `limit`, `allowWrite` |
| `db_schema` | Tables with row counts, or the columns and types of one table | `table`, `query` |
| `items` | Searches ox_inventory items by name or label (item names differ on every server) | `query`, `limit` |
| `shared_data` | qbx_core jobs and gangs (with grade ladders), vehicles and weapons | `kind: jobs\|gangs\|vehicles\|weapons`, `query`, `limit` |

### Players & inventory (9)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `give_item` | Adds an item to a player's ox_inventory | `*name`, `count`, `metadata`, `target` |
| `remove_item` | Removes an item from a player's inventory | `*name`, `count`, `metadata`, `target` |
| `inventory` | Lists a player's inventory as name, count and slot | `target` |
| `clear_inventory` | Empties an inventory, optionally keeping named items | `keep`, `target` |
| `set_job` | Sets a qbx_core job, grade and duty | `*name`, `grade`, `duty`, `target` |
| `set_money` | Sets, adds or removes cash, bank or crypto, and reports before and after | `*amount`, `moneyType: cash\|bank\|crypto`, `action: set\|add\|remove`, `target` |
| `player_data` | The full qbx_core PlayerData table | `target` |
| `heal` | Restores health and armour and revives if dead | `target` |
| `snapshot` | Saves position, health, job, money and inventory under a name, then diffs against it or restores it | `action: save\|diff\|restore\|list\|delete`, `name`, `items`, `position`, `moveThreshold`, `target` |

### Movement & world (8)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `teleport` | Moves a player (and the vehicle they're driving) to coordinates; with no z, lands them on the ground | `*x`, `*y`, `z`, `heading`, `target` |
| `goto` | Walks, runs, sprints or drives there by pathfinding, detects getting stuck, returns a job id | `*x`, `*y`, `z`, `mode: walk\|run\|sprint\|drive`, `radius`, `speed`, `timeoutMs`, `target` |
| `world` | Time, weather, blackout, wind, map waypoint, true ground height, wait for an area to stream in | `action: get\|time\|weather\|blackout\|wind\|waypoint\|ground\|stream`, `hour`, `minute`, `freeze`, `weather`, `transitionMs`, `enabled`, `speed`, `direction`, `x`, `y`, `z`, `timeoutMs`, `target` |
| `routing_bucket` | Moves a player into a routing bucket (private instance) or reads their current one | `bucket`, `entityLockdown: strict\|relaxed\|inactive`, `target` |
| `camera` | Scripted camera at a position, looking at a point or entity, or orbiting it; `clear` hands the view back | `action: get\|set\|orbit\|clear`, `x`, `y`, `z`, `rx`, `ry`, `rz`, `atX`, `atY`, `atZ`, `netId`, `entity`, `radius`, `heading`, `pitch`, `fov`, `settleMs`, `target` |
| `marker` | Draws labelled markers and blips; takes a whole config's worth of points in one call | `action: add\|clear\|list`, `points`, `x`, `y`, `z`, `label`, `id`, `colour`, `scale`, `markerType`, `drawDistance`, `blip`, `target` |
| `raycast` | What's under the crosshair (or in front of the ped, or between two points): entity, model, net id, hit point, surface normal | `from: camera\|ped`, `distance`, `fromX/Y/Z`, `toX/Y/Z`, `flags`, `target` |
| `find_entities` | Objects, peds or vehicles near a point, filtered by model, nearest first | `kind: object\|ped\|vehicle`, `models`, `radius`, `limit`, `x`, `y`, `z`, `target` |

### Entities (11)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `spawn_vehicle` | Spawns a vehicle and puts the player in the driver seat | `*model`, `warp`, `heading`, `target` |
| `delete_vehicle` | Deletes a vehicle by net id, or the one the player is in | `netId`, `target` |
| `spawn_ped` | Spawns a ped near the player, optionally armed and hostile | `*model`, `hostile`, `weapon`, `distance`, `health`, `armour`, `accuracy`, `x`, `y`, `z`, `target` |
| `delete_entity` | Removes any entity by net id or local handle | `netId`, `entity`, `target` |
| `player_attack` | Makes the player fight one entity or every hostile in range; reports kills and damage; returns a job id | `netId`, `entity`, `radius`, `weapon`, `timeoutMs`, `target` |
| `vehicle` | Info, repair, damage (engine, body, tank, tyres, windows, doors, explode), fuel, plate, mods and colours, extras, doors, lock, engine, seat, flip, freeze, speed | `action: info\|repair\|damage\|fuel\|plate\|mods\|extras\|doors\|lock\|engine\|seat\|flip\|freeze\|speed`, `netId`, `entity`, plus the settings for that action |
| `ped` | Info, animation, scenario, ragdoll, clear tasks, enter or exit a vehicle, invincible, freeze, health, model, clothing and props | `action: info\|anim\|scenario\|ragdoll\|clear_tasks\|enter_vehicle\|exit_vehicle\|invincible\|freeze\|health\|model\|component`, `netId`, `entity`, plus the settings for that action |
| `weapon` | Current, list, give, ammo, remove, remove all (game layer only; doesn't show in ox_inventory) | `action: current\|list\|give\|ammo\|remove\|remove_all`, `weapon`, `ammo`, `equip`, `target` |
| `entity_info` | Everything about one entity: model, coords, health, owner, net id, flags, plus ped or vehicle details | `netId`, `entity`, `target` |
| `server_entity` | Lists every networked entity from the server, with nobody connected; also moves and deletes (create is unreliable) | `action: create\|delete\|move\|list`, `kind: vehicle\|ped\|object`, `model`, `x`, `y`, `z`, `heading`, `frozen`, `state`, `pedType`, `netId`, `entity`, `radius`, `limit` |
| `model_check` | Checks a list of model names exist in this build, and optionally that each one streams in | `*models`, `load`, `loadTimeoutMs`, `target` |

### Events, callbacks & state (10)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `fire_event` | Triggers an event: server→client, server-local, client→server with a real `source`, or client-local | `*name`, `args`, `direction: to_client\|on_server\|from_client\|on_client`, `target` |
| `ox_callback` | Calls any `lib.callback.register` server callback as the player | `*name`, `args`, `timeoutMs`, `target` |
| `interact` | Does what a player does: use an item (by name or slot), run a client command, chat, post a NUI message, show a notification | `action: use_item\|use_slot\|command\|chat\|nui_message\|notify`, `item`, `slot`, `command`, `message`, `title`, `type`, `focus`, `cursor`, `settleMs`, `target` |
| `entity_state` | Reads a player or entity statebag from the client | `key`, `netId`, `target` |
| `statebag` | Reads or writes a player, entity or global statebag from the server | `scope: player\|entity\|global`, `key`, `value`, `replicated`, `netId`, `target` |
| `watch_events` | Records every firing of the named client events, with arguments | `*names`, `target` |
| `watch_poll` | Returns what `watch_events` recorded | `name`, `drain`, `target` |
| `watch_clear` | Removes every event watcher and its recordings | `target` |
| `watch_state` | Records every statebag write matching a key or bag, on the server or client | `action: add\|poll\|clear`, `key`, `bag`, `drain`, `side: server\|client`, `target` |
| `kvp` | Reads any resource's client KVP, and writes sd-mcp's own | `action: get\|set\|delete\|list`, `key`, `value`, `type: string\|int\|float`, `resource`, `prefix`, `target` |

### In-game UI / NUI (8)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `nui_state` | NUI focus, cursor, HUD and radar hidden, player control, all read in-game | `target` |
| `nui_list` | Every loaded resource NUI and which are actually showing | `visibleOnly` |
| `nui_eval` | Runs JavaScript in a resource's NUI with full DOM access | `*resource`, `*code`, `timeoutMs` |
| `nui_query` | Finds elements by CSS selector: text, classes, visibility, window-relative position | `*resource`, `*selector`, `limit`, `text` |
| `nui_click` | Clicks an element by selector with real pointer events; no window focus or coordinates needed | `*resource`, `*selector`, `index`, `text`, `settleMs` |
| `nui_errors` | Every JavaScript error, exception and warning from any NUI, labelled by resource | `level: exception\|error\|warning`, `resource`, `drain` |
| `nui_network` | Every NUI callback invoked, with the JSON it posted | `resource`, `callback`, `limit`, `drain` |
| `nui_screenshot` | Captures the NUI layer with no game behind it, optionally cropped to an element | `resource`, `selector`, `quality` |

### Screen & input (5)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `screenshot` | The game's render target: world, props, peds. **No NUI.** Needs the `screencapture` resource. | `maxWidth`, `maxHeight`, `target` |
| `window_capture` | The whole game window from the desktop, **including** menus and HUD; can crop | `scale`, `quality`, `left`, `top`, `width`, `height` |
| `visual_diff` | Saves a baseline screenshot, then reports the % of pixels changed, the changed area and a highlighted image | `action: baseline\|compare\|list`, `name`, `tolerance`, `stride`, `scale` |
| `send_input` | Real keyboard and mouse input to the game window: tap, hold and release keys, type text, click, move, scroll | `keys`, `hold`, `release`, `text`, `click`, `button: left\|right\|middle`, `moveTo`, `moveBy`, `scroll`, `holdMs`, `focus`, `restoreFocus`, `instance: bot\|human` |
| `game_window` | Finds, focuses or restores the game window, and releases held keys | `action: find\|focus\|restore\|release_keys`, `instance: bot\|human` |

### Code analysis (4)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `code_index` | Searches every resource for exports, net events, handlers, triggers, callbacks, commands, NUI callbacks and statebag handlers, with file:line | `kind: export\|net_event\|event_handler\|event_trigger\|callback\|callback_call\|command\|nui_callback\|statebag`, `query`, `regex`, `resource`, `limit`, `refresh` |
| `resource_info` | A resource's manifest, dependencies, files and live state, plus everything it declares | `*name`, `surfaces` |
| `lua_check` | Compiles every Lua file of a resource with the server's own loader, without running it | `*resource`, `files` |
| `lint` | Finds silent wiring bugs: unregistered events, missing callbacks and exports, dead menu options, duplicate resources. Needs no server. | `resource`, `checks: unregistered-event\|unconsumed-event\|missing-callback\|unregistered-option-event\|missing-export\|duplicate-resource`, `limit`, `refresh`, `allResources`, `includeShims`, `includeUninstalled`, `includeDynamic` |

### Testing & building (5)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `scenario` | Saves a sequence of bridge calls with assertions and re-runs it as a regression suite | `action: run\|list\|show\|save`, `name`, `stopOnFailure`, `scenario{name, description, steps[]}` |
| `scene` | Records the spawned entities near the player under a name and puts them back later | `action: save\|restore\|list\|delete`, `name`, `radius`, `kinds`, `allEntities`, `target` |
| `place` | Spawns a prop, nudges it into place, and returns a `vector4(...)` for your config | `action: start\|move\|to_aim\|get\|finish`, `model`, `distance`, `dx`, `dy`, `dz`, `dh`, `x`, `y`, `z`, `heading`, `rotate`, `rx`, `ry`, `rz`, `snapToGround`, `keep`, `target` |
| `stress` | Spawns many vehicles, peds or props in a ring, measures FPS before and during, then cleans up | `kind: vehicle\|ped\|object`, `model`, `count`, `radius`, `settleMs`, `cleanup`, `target` |
| `profile` | Opens FiveM's resource monitor and screenshots it, or records a profiler trace | `action: resmon\|resmon_off\|record`, `frames`, `target` |

### Game process (2)

| Tool | What it does | Parameters |
| --- | --- | --- |
| `launch_game` | Starts FiveM connected to a server, as the `-cl2` bot or a normal client; refuses if already running | `server`, `instance: bot\|human` |
| `quit_game` | Quits a client gracefully (types `quit`), or kills its process tree with `force` | `instance: bot\|human`, `force` |

### Sandbox client (6)

A hidden, guarded bot client that runs while you play on the same PC. See [SANDBOX.md](SANDBOX.md).

| Tool | What it does | Parameters |
| --- | --- | --- |
| `sandbox_start` | Starts the hidden bot (memory, CPU and GPU capped) connected to a server; refuses when the PC is short of memory | `server`, `gpu: dgpu\|igpu\|default` |
| `sandbox_stop` | Kills the bot's process tree | |
| `sandbox_status` | Phase, memory, the bot's processes, window state, focus steals, throttles, last exit | |
| `sandbox_view` | A frame of the bot's game window, captured off-screen | `maxWidth` |
| `sandbox_peek` | Shows the bot's window on the right screen edge, or hides it again | `on*` |
| `sandbox_control` | Drives the bot through natives, never Windows input | `action*: press\|look\|walk\|halt\|command`, `control`, `ms`, `heading`, `pitch`, `x`, `y`, `command` |

## Prompts

Ready-made playbooks Claude can run by name:

| Prompt | What it does | Arguments |
| --- | --- | --- |
| `edit_test_loop` | After changing a resource: syntax check, restart, error scan, then a real assertion | `*resource`, `change` |
| `test_resource` | From a clean restart through in-game behaviour to a report with evidence | `*resource`, `expectations` |
| `smoke_check` | One quick sweep over server, bridge, client and window. Diagnosis only. | — |

<a id="bridge-methods"></a>
## Bridge methods (for `batch` and `scenario`)

`batch` and `scenario` steps name **raw bridge methods**, not tool names. Client
methods also accept `target: "bot"`, `"me"`/`"human"` or `"auto"` here, which the
tools don't. `bridge_methods` prints this list live.

**Server (30):** `server.batch`, `server.bot_ready`, `server.bucket`,
`server.clear_inventory`, `server.command`, `server.convar`, `server.entity`,
`server.eval`, `server.export_call`, `server.fire_event`, `server.give_item`,
`server.inventory`, `server.items`, `server.lua_check`, `server.methods`,
`server.perf`, `server.player_data`, `server.players`, `server.remove_item`,
`server.resource`, `server.resources`, `server.screenshot`, `server.set_job`,
`server.set_money`, `server.shared`, `server.snapshot`, `server.sql`,
`server.statebag`, `server.watch_state`, `server.world`

**Client (40):** `client.camera`, `client.coords`, `client.delete_entity`,
`client.delete_vehicle`, `client.entity_info`, `client.eval`, `client.exec_async`,
`client.export_call`, `client.find_entities`, `client.fire_event`,
`client.fire_server_event`, `client.get_state`, `client.goto_coord`, `client.heal`,
`client.interact`, `client.job_list`, `client.job_poll`, `client.kvp`,
`client.marker`, `client.model_check`, `client.nui_state`, `client.ox_callback`,
`client.ped`, `client.perf`, `client.place`, `client.player_attack`,
`client.raycast`, `client.scene`, `client.spawn_ped`, `client.spawn_vehicle`,
`client.state`, `client.stress`, `client.teleport`, `client.vehicle`,
`client.wait_for`, `client.watch_clear`, `client.watch_events`,
`client.watch_poll`, `client.watch_state`, `client.weapon`

Direct call without MCP: `POST http://127.0.0.1:30120/sd-mcp/rpc` with
`{"token": "...", "method": "server.players", "params": {}}`. `GET /sd-mcp/health`
needs no token.

## Working with it

### The edit-test loop

1. `mark_logs_read`: ignore everything already in the logs
2. edit a file
3. `lua_check`: compile it with the server's own loader, in about a second
4. `restart_resource`: reload it
5. `logs` with `only_errors`: did it load clean?
6. `batch`: set up the test state, act and assert, in one round trip
7. `window_capture` or `screenshot`: confirm visually
8. repeat

Step 1 keeps step 5 cheap, and step 3 catches a syntax error before a restart turns
it into a resource that won't start. The `edit_test_loop` prompt runs this for you.

### Finding names

Tools can call almost anything **once they know its name**, and the name usually
lives in someone else's source. `code_index` finds it:

| Kind found | Call it with |
| --- | --- |
| `export` | `export_call` |
| `net_event`, `event_handler` | `fire_event` |
| `callback` | `ox_callback` |
| `command` | `interact` action `command` |
| `nui_callback` | `nui_click` on the element that fires it, or `send_input` |
| `event_trigger`, `callback_call` | nothing; these are call sites, useful for tracing |

Item names are different on every server (`bread` may not exist, `sandwich` may),
so use `items`. Job and grade names come from `shared_data`.

### Batch, and waiting properly

- **Batch instead of three calls.** A real check is "set up, act, assert". Three
  tool calls leave gaps in which the world moves; one `batch` runs them in a single
  request, each step seeing the last.
- **Async false negatives.** Menus open, items resolve and peds arrive a moment
  after the call that caused them, so checking straight away gives a false
  negative. Use `wait_for` for anything under 12 seconds, `exec_async` + `job_poll`
  above that, and `watch_log` for anything a console announces.

### `fire_event` directions

- `to_client` (default): server → player, i.e. `TriggerClientEvent`
- `on_server`: server-local `TriggerEvent`, **with no `source`**
- `from_client`: player → server with a **real `source`**, the way a real player
  would hit a `RegisterNetEvent`
- `on_client`: client-local `TriggerEvent`

### Seeing the interface

- `screenshot` captures the game's **render target only**. Menus, phone, inventory
  and HUD never appear in it, so a blank screenshot over an open menu proves nothing.
- `window_capture` photographs the window, so it sees everything the player sees.
  Exclusive fullscreen can come back black, and the tool reports that rather than
  returning a black picture.
- To press a NUI button, prefer `nui_click` (no focus, no coordinates). `send_input`
  is genuine OS input: whatever has focus receives it, and it takes the mouse from
  whoever is at the PC.

### Restarting the bridge itself

A resource that stops itself crashes this server build (a `ScriptHost.cpp`
assertion or a SIGSEGV). `sd-mcp-reloader` does the stop from its own context, as a
human typing `restart sd-mcp` would. While it runs, `restart_resource sd-mcp` works;
without it, the call refuses instead of crashing the server.

### When the bridge is down

- **`getinfo`** on the game port reports hostname, players and build with no
  credentials, which separates "server down" from "resource not started"
  (`server_info`, and the `server:` line of `health`).
- **`rcon`** on the same port runs any console command as `system.console` and
  returns its output, even with sd-mcp stopped (`run_command`).

### The client console, and starting and stopping the game

- A Legacy client streams its F8 console on `127.0.0.1:29200` (`29300` for the
  `-cl2` bot). `client_console` reads it live and can `wait` for a line as an
  assertion; `client_command` types into it. Enhanced clients removed the socket,
  and the tools say so rather than hang.
- `launch_game` starts FiveM connected to the server; `quit_game` types `quit` and
  watches the process exit, or kills it with `force`. Together with
  `client_console wait` and `server.bot_ready`, that's a fully unattended cycle:
  launch, wait to join, log in, test, quit.

## Configuration

### MCP server environment variables

All optional. The defaults suit the PC this was built on, so set the paths for yours.

| Env var | Default | What it controls |
| --- | --- | --- |
| `FIVEM_MCP_URL` | `http://127.0.0.1:30120/sd-mcp` | Where the bridge lives |
| `FIVEM_MCP_TOKEN` | `sd-mcp-dev` | Must match `sd_mcp_token` on the server |
| `FIVEM_MCP_TIMEOUT` | `20000` | Bridge request timeout, ms |
| `FIVEM_RESOURCES_DIR` | `C:\txData\Qbox_6CE7D0.base\resources` | Source tree for `code_index`, `lint`, `resource_info`, `lua_check` |
| `FIVEM_SERVER_LOG_DIR` | `C:\txData\default\logs` | Server console log folder (the txAdmin **profile**, not the data folder) |
| `FIVEM_SERVER_LOG_PREFIX` | `fxserver` | Server log file name prefix |
| `FIVEM_CLIENT_LOG_DIR` | `%LOCALAPPDATA%\FiveM\FiveM.app\logs` | Client `CitizenFX_log_*` folder |
| `FIVEM_MCP_MAX_LOG_CHARS` | `20000` | Cap on log text returned per call |
| `FIVEM_CLIENT_INSTANCE` | `bot` | Which client the logs, console, launcher and input tools mean: `bot`, `human` or `newest` |
| `FIVEM_RCON_ADDRESS` | host:port of `FIVEM_MCP_URL` | Game port for `getinfo` and `rcon` |
| `FIVEM_RCON_PASSWORD` | read from `rcon_password` in `server.cfg` | Enables rcon for `run_command` |
| `FIVEM_SERVER_CFG` | `<resources>\..\server.cfg` | Where that password is looked for |
| `FIVEM_OOB_TIMEOUT_MS` | `3000` | getinfo/rcon reply timeout |
| `FIVEM_DEVCON_HOST` | `127.0.0.1` | Client console socket host |
| `FIVEM_DEVCON_PORT` | `29200` human / `29300` bot | Client console socket port |
| `FIVEM_CONSOLE_CAPACITY` | `5000` | Console lines kept in memory |
| `FIVEM_CONSOLE_QUIET_MS` | `400` | A client command's output counts as done after this much silence |
| `FIVEM_CONSOLE_COMMAND_TIMEOUT_MS` | `5000` | Max wait for a client command's output |
| `FIVEM_NUI_DEBUG_URL` | `http://127.0.0.1:13172` | The game's CEF DevTools endpoint |
| `FIVEM_EXECUTABLE` | `%LOCALAPPDATA%\FiveM\FiveM.exe` (or `FiveM (1).exe`) | What `launch_game` starts |
| `FIVEM_SANDBOX_PORT` | `30199` | The sandbox daemon's local port |
| `FIVEM_SANDBOX_<LIMIT>` | see [SANDBOX.md](SANDBOX.md) | Sandbox guard limits, e.g. `FIVEM_SANDBOX_KILL_AVAIL_GB`, `FIVEM_SANDBOX_BOT_CPU_PERCENT` |

### Server convars

| Convar | Default | What it controls |
| --- | --- | --- |
| `sd_mcp_token` | `sd-mcp-dev` | The bridge token. **Set your own.** Read when sd-mcp starts. |
| `rcon_password` | unset | Standard FXServer rcon; enables rcon mode for `run_command` |
| `sd_mcp_bot` | `0` | **Client** convar; the bot launcher passes `+set sd_mcp_bot 1` |
| `sd_mcp_bot_firstname` / `sd_mcp_bot_lastname` | `Claude` / `Bot` | The character `server.bot_ready` finds or creates |
| `sd_mcp_bot_cid` | `4` | Character slot for the bot |
| `sd_mcp_bot_spawn_x` / `_y` / `_z` | `215` / `-810` / `31` | Where the bot spawns (Legion Square) |

## Security

- **What the token grants.** With it, a caller can run any Lua on the server and
  every connected client, read and write the database with oxmysql's rights, start
  and stop any resource, read any convar, and change any player's items, money and
  job. `sql`'s `allowWrite` is a typo guard, not a permission.
- **The token is the only lock.** The endpoint lives on the **game port** (usually
  `0.0.0.0:30120`), with no IP filter, rate limit or request logging. If players can
  reach your server, they can reach the bridge.
- **Always set `sd_mcp_token`** to a long random value and match it in
  `FIVEM_MCP_TOKEN`. The default is public.
- **Never run sd-mcp on a public or production server.** Keep dev servers off the
  internet, or firewall the port to trusted IPs.
- **The bot flag is self-reported.** Any client can claim to be the bot, and client
  calls with no `target` then go to that player's game. Only let trusted players on
  a server running sd-mcp.
- **What's open without the token:** `GET /sd-mcp/health` (version, uptime, player
  count). The client console socket and CEF debugger listen on `127.0.0.1` only.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `bad or missing token` (HTTP 403) | `FIVEM_MCP_TOKEN` doesn't match `sd_mcp_token`. After changing the convar, restart sd-mcp. |
| `health` says server up, bridge down | sd-mcp isn't started: `ensure sd-mcp` in the console, or `run_command` over rcon |
| Client tools say no player | No game client connected. Join the server, or `launch_game` for the bot. |
| `screenshot` fails | The `screencapture` resource isn't started, or the player hasn't finished loading |
| `window_capture` is black | The game is in exclusive fullscreen; switch to windowed or borderless |
| `send_input` does nothing | Windows refused to focus the game, or the game runs elevated and Claude Code doesn't (they must match) |
| `nui_*` tools fail to connect | Node older than 22, or another client owns CEF port 13172 (the first client started gets it) |
| `client_console` says no socket | Enhanced client (no devcon); use the Legacy client |
| `restart_resource sd-mcp` refuses | `sd-mcp-reloader` isn't started |
| Weather or time snaps back | A weather sync resource overrides it; `world` routes through `Renewed-Weathersync` when it's running |
| An item "doesn't exist" | Item names are per-server; look it up with `items` |

## Known limitations

- Client-side tools take a numeric `target` only. `"bot"`/`"me"` work through
  `batch`/`scenario` raw methods, and leaving `target` out prefers the bot.
- `server_entity` action `create` makes entities that never get an owner and are
  culled; use `spawn_vehicle`, `spawn_ped` or `place` instead.
- `weapon` works at the game layer. Weapons it gives don't appear in ox_inventory.
- `window_capture` and `visual_diff` capture the largest FiveM window, which may not
  be the bot's when two clients run.
- Long `wait_for`/`goto` work can outlast the bridge deadline; use `exec_async` for
  anything long.
- The item, job and money verbs are Qbox-specific (qbx_core + ox_inventory).

## Development

```powershell
cd mcp-server
node scripts/probe.mjs                              # list every registered tool
node scripts/probe.mjs health                       # call one
node scripts/probe.mjs items '{"query":"burger"}'   # call with arguments
node scripts/dump-schemas.mjs                       # every tool's parameters, compact
npm test                                            # offline suite (vitest)
npm run regression                                  # live suite: needs the server and a client
```

`probe.mjs` starts the server over stdio exactly as Claude Code does. The offline
suite runs a fake FXServer game port (UDP getinfo/rcon), a fake client console
socket, and the whole MCP server over an in-memory transport, so none of it needs
GTA V. GitHub Actions runs it on Ubuntu and Windows for every push and pull request.

### Layout

```
resources/sd-mcp/
  fxmanifest.lua
  server/main.lua       HTTP handler, token check, client dispatch and target resolution
  server/verbs.lua      eval, resources, commands, players, jobs, money, items, screenshot, bot_ready
  server/data.lua       batch, sql, items, shared data, convars, statebags, buckets, snapshot, entities, lua_check, world
  client/main.lua       op registry, eval/async jobs, state, teleport, spawn, events, watchers, bot spawn
  client/world.lua      world, camera, marker, raycast, entity_info, model_check, kvp, perf
  client/entities.lua   vehicle, ped, weapon, interact, export_call
  client/scene.lua      scene, place, stress
  shared/util.lua       chunk runner, sanitising, helpers
resources/sd-mcp-reloader/  restarts sd-mcp from outside it
mcp-server/
  src/index.js          stdio entry; src/server.js builds the server (tests connect in-memory)
  src/config.js         every env var and its default
  src/helpers.js        target schema, output rendering and failures, shared by every tool
  src/rpc.js            HTTP client for the bridge
  src/oob.js            the game port's out-of-band UDP protocol: getinfo, rcon
  src/devcon.js         client console socket: frame parser, ring buffer, commands
  src/transports.js     shared getinfo/rcon and devcon connections
  src/cdp.js            Chrome DevTools client for NUI
  src/input.js          Win32 SendInput and window control through koffi
  src/desktop.js        window capture (PowerShell + PrintWindow)
  src/visual.js         baselines and pixel diffs
  src/launcher.js       starting and stopping FiveM (-cl2 for the bot)
  src/logs.js           cursored log reading
  src/code-index.js     static index of exports, events, callbacks, commands
  src/lint.js           cross-checks call sites against declarations
  src/scenario.js       saved scenario runner with assertions
  src/prompts.js        the three prompts
  src/tools/*.js        core, data, world, entities, code, desktop, nui, quality, build, console
  scenarios/            saved scenarios
  scripts/              probe, dump-schemas, smoke, suite runner
  tests/                vitest, with a fake FXServer and fake client console in tests/helpers
scripts/launch-bot.ps1  starts the -cl2 bot client
```
