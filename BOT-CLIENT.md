# The bot client

`main` needs **you** connected: half its tools run client-side Lua, and that only
exists inside a real game process. This branch adds a **dedicated game client**
for automation to drive, so the client-side half works with nobody at the
keyboard.

If you only want Claude talking to your **server** — `sql`, `lint`, `lua_check`,
`code_index`, `statebag`, `server_entity`, resource lifecycle — stay on `main`.
Those never needed a client. This branch is for when you want the world, entity,
camera, NUI and screenshot tools to work unattended.

## What this is not

It is **not** a reimplemented FiveM client speaking the netcode. That is a dead
end, and worth saying plainly so nobody spends a month on it:

- The handshake is gated (HTTP `initConnect`, a Cfx.re ticket) and the entity
  layer is bitpacked per-artifact clone-sync trees. Nothing publishes either.
- Even with all of that solved, **`client_lua` would have nothing to run**. The
  value of a client is that it hosts client-side Lua, owns entities and runs CEF.
  A protocol bot gives you a body in the player list, not a scripting host.
- Cfx.re's ToS prohibits reimplemented clients, and the tooling in that space
  exists for player-count spoofing and server attacks.

So this is a **real FiveM client, running unattended** — specifically a `-cl2`
second instance, which is a first-class Cfx feature (your `CitizenFX.ini` already
has a `PathCL2` key).

## Setup

```powershell
# 1. Launch the bot. -Clean kills the whole stack first, including ROS.
.\scripts\launch-bot.ps1
.\scripts\launch-bot.ps1 -Server 127.0.0.1:30130 -Clean

# 2. Log it into its own character and put it in the world - one call, idempotent.
#    (server.bot_ready)
```

The launcher passes `+set sd_mcp_bot 1`. That convar is the whole identity
mechanism — see below for why nothing else works.

## New surface

| Thing | What it does |
| --- | --- |
| `target: "bot"` | The automation client. |
| `target: "me"` / `"human"` | The client with a person at it. |
| `target: "auto"` (default) | **Prefers the bot**, falls back to the only player. |
| `server.bot_ready` | Connected → logged in → standing in the world. Idempotent. |
| `server.players` → `bot: true` | Which source is which. |
| `logs` → `instance` | `bot` / `human` / `newest`, plus `FIVEM_CLIENT_INSTANCE`. |

`auto` prefers the bot on purpose: every client op is a side effect on somebody's
game — teleports, spawned vehicles, forced animations — and doing that to the
person at the keyboard because they happened to hold the lower id is the wrong
default.

### `server.bot_ready`

```jsonc
server.bot_ready {}                                    // find-or-create, log in, spawn
server.bot_ready { "x": -284, "y": -900, "z": 31 }     // spawn somewhere specific
server.bot_ready { "firstname": "Test", "lastname": "Two" }   // a different character
```

Returns the steps it took, so a failure says which stage failed:

```jsonc
{ "citizenid": "V5K18LBS", "source": 5,
  "steps": ["found bot character V5K18LBS", "logged in", "spawn completed"],
  "spawn": { "announcedLoad": true, "movedTo": true, "fadedIn": 1,
             "collisionLoaded": true, "coords": { … } } }
```

Convars: `sd_mcp_bot_firstname` (`Claude`), `sd_mcp_bot_lastname` (`Bot`),
`sd_mcp_bot_cid` (`4`), `sd_mcp_bot_spawn_x|y|z` (Legion Square).

## What cost time to find

Everything here was established against a live Qbox server, not assumed.

### The two instances are indistinguishable to the server

The bot shares your Rockstar account, so `license:` **and** `license2:` are
byte-identical between the two clients. Names are identical too. Nothing the
server can see tells them apart — hence the `sd_mcp_bot` convar, which is
per-process and readable from Lua as `GetConvar('sd_mcp_bot', '0')`.

Consequences:

- **`checkDuplicateLicense` must be `false`** in `qbx_core/config/server.lua`. With
  it on, the second client is dropped at `playerConnecting` and the bot only works
  while you are offline.
- The bot must get **its own character**. qbx_core keys characters off `license2`,
  so it can see and load the ones you play. Two clients holding one `citizenid`
  means two `PlayerData` tables and two sets of statebags racing over one database
  row.
- **Player ids get reused.** A dropped client's id is handed to the next joiner, so
  "source 4" is not a stable handle for either client. Resolve by flag, not id.

### Logging a character in without the UI

- `Login` is a **qbx_core export**, so a character can be loaded server-side with
  no character-select UI involved.
- The per-license slot cap lives in `config.characters` and is enforced by that
  **UI, not by `Login`** — so a dedicated bot slot needs no config edit and no
  `qbx_core` restart, even at the cap.
- **`Login` does not trigger the client spawn flow.** `qb-spawn:client:setupSpawns`
  is fired by the character-select UI you just skipped. So there is no location
  picker waiting for input, nothing fades the screen back in, and
  `OnPlayerLoaded` never fires — the symptom is a logged-in character on a black
  screen with nothing initialised.
- So `finish_spawn` replicates qbx_spawn's own confirm branch instead
  (`qbx_spawn/client/main.lua:218-232`): move the ped, fire
  `QBCore:Server:OnPlayerLoaded` + `QBCore:Client:OnPlayerLoaded` **exactly once**,
  unfreeze, radar, fade in.
- Going through `qbx_core:server:createCharacter` instead leaves its **ox_lib menu
  open holding NUI focus and its preview camera rendering** — every screenshot
  shows a rooftop instead of the ped.
- If you ever *do* need the picker: it is a **scaleform** driven by
  `IsControlJustReleased(0, 191)`, so `SetControlNormal` drives it from script with
  no window focus and no synthetic keypress.

### The spawn point is deliberately fixed

Not the persisted position. Deterministic placement means a scenario that runs
twice starts where it did the first time — and it breaks a real failure loop: log
the bot out while it is stuck somewhere useless and *that* is what gets persisted,
so every later spawn lands back in the broken place. (Observed: the bot spawning
into the character-select interior at `z=-49`, repeatedly.)

### One installation, partially shared

FiveM partitions **caches** per instance but not **logs**:

```
data/server-cache-priv       15.7 GB   your client
data/server-cache-priv-cl2    6.4 GB   the bot        <- separate
data/game-storage             3.2 GB   converted assets, SHARED (no -cl2)
logs/CitizenFX_log_*.log                              <- SHARED, no logs-cl2
```

So a second install is not needed — but "the newest log file" flips between the
two clients while both run, silently attributing your F8 output to the bot. Worse
than an error. `logs.js` classifies each log by the launcher echoing its own
command line near the top (`hello from "…FiveM.exe" -cl2 …`) plus `[cl2_*]`
subprocess tags.

Process names are prefixed too — `FiveM_cl2_b3258_GTAProcess` — which is a free
discriminator at the OS level.

### CDP port 13172 has exactly one owner

The CEF debugger the `nui_*` tools depend on is a single fixed port, and it goes
to whichever instance boots first. If your client wins it, the NUI tools drive
**your** interface while every other tool drives the bot.

**Boot the bot first.** There is no way to share the port.

Useful side effect: the port also exposes the **launcher UI** (`"CFX UI"`,
`nui-game-internal/ui/app/index.html`), so the server list, Connect buttons and
error dialogs are scriptable — no screen coordinates, no stolen focus.

### Two launch failures that look like nothing

**A staged update blocks any launch.** The updater renames the in-use
`CitizenFX.exe` to `.updater-remove-<id>` and cannot finish the swap while a
client has it mapped, so the launcher exits **0** with no window and no error,
leaving one marker file per attempt. Close every FiveM process once; the update
then applies, the launcher self-updates and exits **without booting the game** — so
it takes two launches.

**ROS auth flake.** `Failure to authenticate your game session.` The process
either dies within seconds or parks on the launcher UI. It leaves **no crash dump
and nothing in the client log** — the message is UI-side, emitted after the final
log write — so there is no marker to detect it by; "the process is gone and never
connected" is the only signal. Retrying in place does not clear it. The cure is a
full-stack restart **including the ROS processes**, which routinely outlive the
client and are what actually authenticate. That is what `-Clean` does.

## Verification status

Proven against the live server with the bot as the only client:

- `scenarios/smoke.json` — 8/8 assertions, 7/7 steps, including a vehicle
  spawn → damage → delete round trip.
- `server.bot_ready` cold: found the character, logged in, fired the load events,
  faded in, collision loaded.
- Identity: `bot: true` matched the client's own `GetConvar` cross-check, and
  survived an `sd-mcp` restart via the re-announce.
- Log classification: `bot` and `human` resolved to different files correctly.

Known gaps:

- The **fixed spawn point** landed after the last cold run; the mechanism is
  verified, the new default coordinate is not.
- The **create-a-character** path has been exercised once (through the callback,
  which is why the leftover-UI problem was found). The `Login`-based create path
  in `bot_ready` is not yet covered by a run.
- No unattended soak test: idle-kick behaviour and reconnect-after-server-restart
  are unknown.
