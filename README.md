# fivem-mcp

THIS IS VIBE CODED TEEHEE

An MCP server that lets Claude Code drive your live FiveM server **and** your running
game client: run Lua on both sides, move the ped, spawn and pose things, control
vehicles, query the database, search every resource's exports and events, restart
resources, photograph the screen — including the NUI layer — and read both consoles.

**86 tools.** Full reference with examples and recipes: [CAPABILITIES.md](CAPABILITIES.md).

Three pieces:

| Piece | In this repo | Goes where | Role |
| --- | --- | --- | --- |
| `sd-mcp` | `resources/sd-mcp` | your server's `resources/` | FiveM resource. HTTP endpoint + client executor. |
| `sd-mcp-reloader` | `resources/sd-mcp-reloader` | your server's `resources/` | 30 lines. Restarts sd-mcp from outside sd-mcp. |
| `fivem-mcp` | `mcp-server/` | anywhere | Node MCP server Claude Code talks to over stdio. |

## Install

```bash
# 1. the two resources
cp -r resources/sd-mcp resources/sd-mcp-reloader  /path/to/txData/YourServer.base/resources/[standalone]/

# 2. the MCP server
cd mcp-server && npm install

# 3. point Claude Code at it
cp ../.mcp.json.example  /path/to/your/project/.mcp.json    # then edit the paths
```

Then the one-time bootstrap below, and restart Claude Code.

Built and tested against **Qbox** with `ox_inventory`, `ox_lib`, `oxmysql` and
`qbx_core` on FXServer game build 3258, Windows. The world, code, NUI and desktop
tools are framework-agnostic; the item, job and money verbs are not — see
*Framework assumptions* at the end.

```
Claude Code ──stdio──► fivem-mcp ──HTTP──► sd-mcp (server) ──event──► sd-mcp (your game)
                           │
                           ├─ reads txData/default/logs/fxserver.log   (server console)
                           ├─ reads AppData/…/CitizenFX_log_*.log      (client F8 console)
                           ├─ indexes resources/**/*.lua               (exports, events, callbacks)
                           └─ PowerShell ──► the FiveM window          (NUI capture, real input)
```

## What can work when

This matters more than it sounds, because it decides whether a call can succeed at all:

| Group | Needs | Examples |
| --- | --- | --- |
| **code** | nothing but the disk | `code_index`, `resource_info` |
| **data** | the server | `sql`, `items`, `shared_data`, `perf`, `batch`, `convar`, `snapshot` |
| **core / world / entities** | a connected game client | `state`, `teleport`, `vehicle`, `ped`, `raycast`, `camera` |
| **nui** | the game's CEF debugger on port 13172 | `nui_query`, `nui_click`, `nui_errors`, `nui_network` |
| **desktop** | the game window, windowed or borderless | `window_capture`, `send_input` |

The client-side half needs a game client connected. On `main` that means **you** —
there is no headless FiveM client, because the thing those tools need is not a
network peer but a process that hosts client-side Lua and owns entities.
`lua_check` needs the server but not the client, which makes it the cheapest thing
to run after an edit.

If you want the client-side half to work **unattended**, see the
[`bot-client`](../../tree/bot-client) branch below.

## Two ways to use this

Most people want the first one.

| | `main` | [`bot-client`](../../tree/bot-client) branch |
| --- | --- | --- |
| **Claude drives** | your server, and your client while you play | your server, and **its own** game client |
| **Needs a second game client** | no | yes — a FiveM `-cl2` instance |
| **Client-side tools with nobody playing** | no | yes |
| **Extra cost** | none | ~9 GB cache, a GPU-rendered window, GTA V running |

`main` is the plain integration: point Claude Code at your dev server and go. The
server-side surface — `sql`, `lint`, `lua_check`, `code_index`, `statebag`,
`server_entity`, resource lifecycle — never needed a client at all, and the
client-side tools work fine against your own client while you are in-game.

The `bot-client` branch adds a dedicated client for automation to drive, so
`teleport`, `spawn_vehicle`, `raycast`, `camera`, the `nui_*` tools and screenshots
work with nobody at the keyboard. It adds `target: "bot"` / `"me"` selectors and a
one-call `server.bot_ready`. It costs a second GTA V process and inherits FiveM's
own quirks — a shared CEF debugger port with exactly one owner, and Rockstar's
session auth. Both are documented, with the failure signatures, in
[BOT-CLIENT.md](../../blob/bot-client/BOT-CLIENT.md).

## Setup

`server.cfg` needs no change — `ensure [standalone]` covers both resources.

**One-time bootstrap**, in the txAdmin live console:

```
refresh
ensure sd-mcp
ensure sd-mcp-reloader
```

You should see `[sd-mcp] bridge up on /sd-mcp/rpc`. After this both start on their
own with every server restart.

Then restart Claude Code so it picks up `.mcp.json`, and ask for `health`.

## The loop

1. `mark_logs_read` — ignore everything already in the logs
2. edit a file
3. `lua_check` — compile every file with the server's own loader, in about a second
4. `restart_resource` — reload it
5. `logs` with `only_errors` — did it load clean?
6. `batch` — put the world in the test state and assert, in one round trip
7. `window_capture` or `screenshot` — confirm visually
8. repeat

Step 1 keeps step 5 cheap (log reads are cursored, so each returns only what is new).
Step 3 keeps step 4 honest: a syntax error costs a second here and a resource that
will not start there.

## Finding names

The bridge can invoke almost anything **once it knows the name**, and the name is
nearly always the bottleneck — it lives in someone else's source and is never
written down. `code_index` walks all ~12,000 source files on the box and indexes:

| Kind | Then call it with |
| --- | --- |
| `export` | `export_call` |
| `net_event`, `event_handler` | `fire_event` |
| `callback` | `ox_callback` |
| `command` | `interact` action `command` |
| `nui_callback` | nothing — only real input reaches these, so `send_input` |
| `event_trigger`, `callback_call` | nothing; these are call sites, useful for tracing |

Item names are server-specific and unguessable (`bread` does not exist here,
`sandwich` does) — use `items`. Job and grade names come from `shared_data`.

## Seeing the interface

`screenshot` captures the game's **render target only**. The NUI/CEF layer never
appears in it — not your menu, not another resource's. A blank screenshot over an
open menu is not evidence of anything.

`window_capture` photographs the desktop window instead, so it sees everything the
player sees. It needs the game windowed or borderless; true exclusive fullscreen can
come back black, and that is reported rather than passed off as a picture.

`send_input` sends real keyboard and mouse input to that window, which is the only
way to press a button inside a NUI — no native invokes a `RegisterNUICallback`, the
message path only runs the other way. It is genuine OS input: whatever has focus
receives it, and it takes the mouse from whoever is at the machine. Last resort.

## Restarting the bridge itself

`sd-mcp` cannot restart itself. Stopping the resource that owns the HTTP handler —
by native, by console command, from a request or from its own timer — tears down a
Lua state the scripting core still holds references into. On this build that is
either an assertion failure in `ScriptHost.cpp` or a SIGSEGV a moment after the
restart appears to have worked, and both take the whole server down.

`sd-mcp-reloader` exists solely to be a different resource: it takes the request,
waits a second so nothing of sd-mcp's is executing, and does the stop from its own
context — which is exactly what a human typing `restart sd-mcp` does. With it
running, `restart_resource sd-mcp` works. Without it, the call refuses rather than
crashing, and `run_command` refuses the equivalent console command too.

## Security

The bridge is a remote code execution endpoint by design. It is bound to the
server's HTTP handler and gated by the `sd_mcp_token` convar, which defaults to
`sd-mcp-dev`. `sql` additionally requires `allowWrite` on anything that is not a
read — a typo guard, not a permission check, because it runs against the live
character database.

**This belongs on a development server only.** If you ever point it at a box
reachable from the internet, set a real token in `server.cfg`:

```
set sd_mcp_token "something-long-and-random"
```

and match it in `.mcp.json` under `FIVEM_MCP_TOKEN`.

## Tools

**Orientation** — `health`, `players`, `state`, `coords`, `perf`, `game_window`

**Execution** — `server_lua`, `client_lua`, `exec_async`, `export_call`, `batch`

**Code** — `code_index`, `resource_info`, `lua_check`

**Data** — `sql`, `items`, `shared_data`, `convar`, `statebag`, `routing_bucket`,
`watch_state`, `server_entity`, `bridge_methods`

**Observation** — `screenshot`, `window_capture`, `logs`, `mark_logs_read`,
`inventory`, `player_data`, `entity_state`, `entity_info`, `nui_state`,
`list_resources`, `find_entities`, `raycast`, `model_check`, `kvp`

**World** — `teleport`, `goto`, `world`, `camera`, `marker`, `spawn_vehicle`,
`delete_vehicle`, `spawn_ped`, `delete_entity`, `heal`

**Entities** — `vehicle`, `ped`, `weapon`, `interact`

**Player** — `give_item`, `remove_item`, `clear_inventory`, `set_job`, `set_money`,
`snapshot`

**Lifecycle** — `restart_resource`, `run_command`, `fire_event`, `ox_callback`

**Async** — `job_poll`, `job_list`, `wait_for`, `player_attack`

**Spying** — `watch_events`, `watch_poll`, `watch_clear`

**Interface** — `nui_list`, `nui_eval`, `nui_query`, `nui_click`, `nui_errors`,
`nui_network`, `nui_screenshot`, `send_input`

**Quality** — `lint`, `scenario`, `watch_log`, `visual_diff`, `db_schema`, `ace_check`

**Building** — `scene`, `place`, `stress`, `profile`

`server_lua` and `client_lua` are the escape hatches. Every other tool is a
convenience over something they could already do, so an unsupported case is never a
dead end.

### Two patterns worth knowing

**Batch instead of three calls.** Any real check is "set up, act, assert". As three
tool calls that is three round trips with gaps in which the world moves; as one
`batch` it is one request, and each step sees the last. Batch entries name raw RPC
methods (`server.give_item`), not tool names — `bridge_methods` lists them.

**Async false negatives.** Menus open, items resolve and peds arrive a beat after
the call that triggered them, so checking immediately afterwards reads a false
negative. Use `wait_for` for anything under 12 seconds and `exec_async` + `job_poll`
above that. This has produced a wrong "the item path is broken" conclusion before.

### fire_event directions

- `to_client` (default) — server → player, i.e. `TriggerClientEvent`
- `on_server` — server-local `TriggerEvent`, **no `source`**
- `from_client` — player → server, with a **real `source`**. Use this to test a
  `RegisterNetEvent` the way an actual player would hit it.
- `on_client` — client-local `TriggerEvent`

## Configuration

All optional; defaults target this box.

| Env var | Default |
| --- | --- |
| `FIVEM_MCP_URL` | `http://127.0.0.1:30120/sd-mcp` |
| `FIVEM_MCP_TOKEN` | `sd-mcp-dev` |
| `FIVEM_SERVER_LOG_DIR` | `C:\txData\default\logs` (the txAdmin **profile**, not the data dir) |
| `FIVEM_SERVER_LOG_PREFIX` | `fxserver` |
| `FIVEM_CLIENT_LOG_DIR` | `%LOCALAPPDATA%\FiveM\FiveM.app\logs` |
| `FIVEM_RESOURCES_DIR` | `C:\txData\Qbox_6CE7D0.base\resources` |
| `FIVEM_MCP_TIMEOUT` | `20000` |
| `FIVEM_MCP_MAX_LOG_CHARS` | `20000` |

## Development

```
node scripts/probe.mjs                                  # list every registered tool
node scripts/probe.mjs health                           # call one
node scripts/probe.mjs items '{"query":"burger"}'       # call with args
```

`probe.mjs` boots the server over stdio exactly as Claude Code does, so anything
that works there works in the editor. To hit the bridge without the MCP layer at
all, POST to `http://127.0.0.1:30120/sd-mcp/rpc` with `{token, method, params}`.

### Layout

```
src/index.js          registers the six tool modules; nothing else
src/helpers.js        call/render/fail, shared by every module
src/rpc.js            the HTTP client and its error messages
src/logs.js           cursored log reading
src/code-index.js     the static index of exports/events/callbacks
src/desktop.js        PowerShell: window capture and synthetic input
src/tools/*.js        core, data, world, entities, code, desktop
```

## Framework assumptions

Item and player verbs call `ox_inventory` and `qbx_core` directly, against the
export signatures verified in the copies on this box. Time and weather route
through `Renewed-Weathersync`'s GlobalState keys when it is running, because a
client-side override is reverted within seconds otherwise. If any of these is
stopped, the affected verbs say so by name instead of crashing. World verbs, both
`*_lua` tools, `code_index` and the desktop tools are framework-agnostic.
