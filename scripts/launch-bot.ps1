# Launch the bot client: a FiveM `-cl2` second instance that connects to your
# dev server and exists to be driven by fivem-mcp.
#
# Usage:
#   .\launch-bot.ps1
#   .\launch-bot.ps1 -Server 127.0.0.1:30130 -Clean
#
# -Clean kills the entire FiveM stack first, including the ROS processes. That is
# the documented cure for "Failure to authenticate your game session", and it has
# to include ROS: those are what authenticate, and they routinely outlive the
# client. It will also close YOUR client, so it is opt-in.

param(
  [string] $Server = '127.0.0.1:30120',
  [string] $Install = "$env:LOCALAPPDATA\FiveM",
  [switch] $Clean,
  [int]    $TimeoutSeconds = 240
)

$ErrorActionPreference = 'Stop'
function Say($msg) { "{0}  {1}" -f (Get-Date -Format HH:mm:ss), $msg }

$exe = Join-Path $Install 'FiveM.exe'
if (-not (Test-Path $exe)) { throw "No FiveM.exe at $exe" }

# ---------------------------------------------------------------------------
# Pre-flight
# ---------------------------------------------------------------------------

# `cl2` prefixes every one of its process names (FiveM_cl2_b3258_GTAProcess,
# FiveM_cl2_ROSService, ...), which is a free way to tell the bot's processes from
# a human client's. Without it there is no distinguishing them: both run the same
# binary off the same installation.
$botProcs   = @(Get-Process -Name 'FiveM_cl2_*' -ErrorAction SilentlyContinue)
$humanProcs = @(Get-Process -Name 'FiveM', 'FiveM_b*_GTAProcess' -ErrorAction SilentlyContinue)

if ($Clean) {
  Say '-Clean: killing the whole FiveM stack (yours included)'
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -match 'FiveM|Cfx|Citizen' } |
    ForEach-Object { try { Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch {} }
  # Rockstar's session service needs a moment to drop the lease, or the fresh
  # instance authenticates against a session that is still being torn down.
  Say 'waiting 45s for the ROS session lease to clear'
  Start-Sleep -Seconds 45
}
elseif ($botProcs.Count -gt 0) {
  Say "a bot client is already running (pid $($botProcs[0].Id)) - nothing to do"
  exit 0
}
elseif ($humanProcs.Count -gt 0) {
  Say 'NOTE: your own client is running.'
  # Only one CEF instance can bind the debugger port, and it goes to whoever got
  # there first. If your client already holds 13172 then the NUI tools will drive
  # YOUR interface while every other tool drives the bot - which is worse than
  # them simply not working.
  Say '      it likely owns CDP port 13172, so the nui_* tools will target it, not the bot.'
  Say '      Close it (or use -Clean) if you need the NUI tools pointed at the bot.'
}

# A staged update blocks any launch: the updater renames the in-use CitizenFX.exe
# to .updater-remove-<id> and cannot complete the swap while a client has it
# mapped, so the launcher exits 0 with no window and no error.
$pending = @(Get-ChildItem (Join-Path $Install 'FiveM.app') -Filter '.updater-remove-*' -Force -ErrorAction SilentlyContinue)
if ($pending.Count -gt 0) {
  Say "WARNING: $($pending.Count) pending-update marker(s) present."
  Say '         Close every FiveM process once and relaunch - the update applies on the next'
  Say '         clean start, and the launcher self-updates then exits without booting the game,'
  Say '         so it takes two launches.'
}

# ---------------------------------------------------------------------------
# Launch
# ---------------------------------------------------------------------------

# `+set sd_mcp_bot 1` is how the bot identifies itself to sd-mcp. It has to be a
# convar: the bot shares the human client's Rockstar account, so its license: and
# license2: identifiers are byte-identical and cannot tell the two apart.
Say "launching: FiveM.exe -cl2 +connect $Server +set sd_mcp_bot 1"
Start-Process -FilePath $exe `
              -ArgumentList '-cl2', '+connect', $Server, '+set', 'sd_mcp_bot', '1' `
              -WorkingDirectory $Install

# ---------------------------------------------------------------------------
# Wait for a *responsive* client
# ---------------------------------------------------------------------------

# Deliberately not the player count. The server keeps a disconnecting session for
# up to a minute, so a stale entry reads as "connected" seconds after launch while
# the game is still loading. A client that answers an op is the only honest signal.
$rpc  = "http://$Server/sd-mcp/rpc"
$body = @{
  token  = $(if ($env:FIVEM_MCP_TOKEN) { $env:FIVEM_MCP_TOKEN } else { 'sd-mcp-dev' })
  method = 'client.eval'
  params = @{ target = 'bot'; code = 'return GetConvar("sd_mcp_bot", "0")' }
} | ConvertTo-Json -Depth 5

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)

while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 10

  $game = @(Get-Process -Name 'FiveM_cl2_b*_GTAProcess' -ErrorAction SilentlyContinue)

  if ($game.Count -eq 0) {
    Say 'the cl2 process is gone.'
    Say '  Almost always ROS: "Failure to authenticate your game session".'
    Say '  It leaves no crash dump and nothing in the client log - the message is UI-side,'
    Say '  emitted after the last log write - so this is the only symptom you get.'
    Say '  Retry with -Clean.'
    exit 1
  }

  try {
    $r = Invoke-RestMethod -Uri $rpc -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 8
    if ($r.ok -and $r.result -eq '1') {
      Say 'bot client is connected and responding.'
      Say 'next: call server.bot_ready to log it into its character and put it in the world.'
      exit 0
    }
  } catch { }

  Say '  still booting...'
}

Say "timed out after ${TimeoutSeconds}s."
Say '  If the window is sitting on the launcher UI, it is the ROS auth error - retry with -Clean.'
exit 1
