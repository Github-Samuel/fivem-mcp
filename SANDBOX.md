# Sandbox client

A second FiveM client (`-cl2`, the bot) that Claude starts, drives and stops on its own, while the owner plays on the
same PC. It must never show, never take focus or input, never touch the owner's settings, and never starve the owner's
game of memory, CPU or GPU.

## Pieces

| Piece | Where | Job |
| --- | --- | --- |
| Daemon | `mcp-server/src/sandbox/daemon.js` | Owns the bot: launch, hide, guard, capture, stop. One per PC, detached, so the bot is never left unguarded when a Claude session ends. HTTP on `127.0.0.1:30199`, token in `%LOCALAPPDATA%\fivem-sandbox\token`, log in `daemon.log` beside it. |
| Tools | `mcp-server/src/tools/sandbox.js` | `sandbox_start/stop/status/view/peek/control` for every fivem MCP. |
| Panel | Vibecoder server panel | Status, live frame, start/stop, peek. (Not built yet.) |

## Rules the daemon enforces

- **Memory guard.** Start only with >= 6 GB available and >= 14 GB commit headroom. Kill the bot (never anything else)
  when available memory stays under 2.5 GB for 3 s or commit headroom drops under 4 GB. The game and its browser sit in
  a job object with a commit cap, so a runaway bot dies on its own, and the job dies with the daemon.
- **Never seen.** Every top-level window of the bot's tree is moved off every monitor the moment it appears, and
  dropped from the taskbar and Alt-Tab. A window that keeps coming back on screen is faded to alpha 0 and made
  click-through instead (PrintWindow still captures it). If a bot window takes the foreground, focus is handed back.
- **Never touches input.** No SendInput, no cursor. Game controls go through natives (`SetControlValueNextFrame`,
  tasks, `ExecuteCommand`) via the sd-mcp bridge; NUI goes through CEF DevTools; the console through devcon (29300).
- **Never touches the owner's settings.** Both clients share `%APPDATA%\CitizenFX\gta5_settings.xml` and `fivem.cfg`.
  They are read-only while the bot lives, and put back from a copy if they changed anyway. A daemon that died mid-run
  undoes the lock on its next start.
- **Light.** Discrete GPU, but the job is hard-capped at 15% of all CPU threads (fewer frames, so less GPU too), the
  game's GPU scheduling class is below normal, and CPU priority is below normal.

> [!WARNING]
> While the bot runs, settings changes in the owner's own game (graphics, keybinds) are not saved. Stop the sandbox
> first to change them.

## Limits

Every limit can be set per start (`limits` in the daemon's `/start` body) or with an environment variable on the
daemon, `FIVEM_SANDBOX_` + the name in upper snake case (`killAvailGB` is `FIVEM_SANDBOX_KILL_AVAIL_GB`).

| Limit | Default |
| --- | --- |
| `startAvailGB` / `startHeadroomGB` | 6 / 14 |
| `killAvailGB` (for `killAvailSamples` s) | 2.5 (3) |
| `killHeadroomGB` (for `killHeadroomSamples` s) | 4 (2) |
| `jobCommitGB` | 14, less when the PC is short |
| `botCpuPercent` | 15 |

## What the first live run (2026-12-15) taught

- On the iGPU the bot cost ~5 GB of system RAM for video memory, and GTA found the shared display mode invalid there
  and saved its defaults over the owner's settings. Hence the dGPU default and the settings lock.
- A cross-process `SetWindowPos` waits for the game's window thread, which is busy while loading. Moves are now posted
  (`SWP_ASYNCWINDOWPOS`), and their effect is checked on the next tick.
- The guard kill re-triggered on every tick and spawned a PowerShell kill each time. Stops are now single-flight and
  use `TerminateProcess`; the PowerShell kill is only a backstop.
- Hidden from DWM is not possible: `DWMWA_CLOAK` on another process's window is `E_ACCESSDENIED`.

## Open questions

- Hiding, frame rate and memory with the dGPU + caps (needs a run with >= 14 GB commit headroom).
- The bot's CEF DevTools port, and dismissing FiveM's "link your account" prompt on its main menu.
- Whether FiveM forwards GTA's own settings arguments (`-width`, `-textureQuality`, ...), so the bot can run lighter
  than the owner's shared settings.
