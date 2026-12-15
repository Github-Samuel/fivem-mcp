import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);

/**
 * Starting and stopping the game client from outside it.
 *
 * FiveM's launcher takes `+connect host:port` to join a server directly and
 * `-cl2` to run as a second instance alongside a normal one. The second
 * instance is the bot: it prefixes all its process names with `FiveM_cl2_`,
 * partitions its cache, and listens for devcon on 29300 instead of 29200, so
 * everything about it can be told apart from the human's client. The
 * `sd_mcp_bot` convar is how sd-mcp recognises it once it joins - both
 * instances share one Rockstar account, so identifiers cannot.
 */

/**
 * The launcher. Installers that find an old FiveM.exe in the way name the new
 * one `FiveM (1).exe`, so the plain name is not a given.
 */
export function fivemExecutable(env = process.env, exists = fs.existsSync, list = safeList) {
  if (env.FIVEM_EXECUTABLE) return env.FIVEM_EXECUTABLE;

  const local = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const dir = path.join(local, 'FiveM');
  const plain = path.join(dir, 'FiveM.exe');
  if (exists(plain)) return plain;

  const numbered = list(dir).filter((name) => LAUNCHER_NAME.test(name.replace(/\.exe$/i, '')) && /\.exe$/i.test(name)).sort();
  return numbered.length ? path.join(dir, numbered[0]) : plain;
}

/** `FiveM` or `FiveM (1)`: the launcher root, as opposed to its FiveM_* subprocesses. */
export const LAUNCHER_NAME = /^FiveM( \(\d+\))?$/i;

function safeList(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function buildLaunchArgs({ server, instance = 'human' } = {}) {
  const args = [];

  if (instance === 'bot') args.push('-cl2');
  if (server) args.push('+connect', server);
  if (instance === 'bot') args.push('+set', 'sd_mcp_bot', '1');

  return args;
}

export function devconPortFor(instance) {
  return instance === 'bot' ? 29300 : 29200;
}

/** Matches the process names of one instance and not the other. */
export function gameProcessPattern(instance) {
  return instance === 'bot' ? /^FiveM_cl2_/i : /^FiveM(?!_cl2)/i;
}

/**
 * Which instance a process belongs to. The game and ROS processes of the
 * second instance carry a `FiveM_cl2_` prefix, but the launcher root is plain
 * `FiveM.exe` for both - only its command line tells them apart.
 */
export function classifyProcess({ name, commandLine }) {
  if (gameProcessPattern('bot').test(name)) return 'bot';
  if (/(^|\s)-cl2(\s|$)/i.test(commandLine ?? '')) return 'bot';
  return 'human';
}

/** Every running process whose name belongs to FiveM, with pid, command line and instance. */
export async function listGameProcesses() {
  if (process.platform !== 'win32') return [];

  const script =
    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'FiveM%' OR Name LIKE 'Cfx%'\" | " +
    'Select-Object Name, ProcessId, CommandLine | ConvertTo-Json -Compress';
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });

  const trimmed = stdout.trim();
  if (!trimmed) return [];

  const parsed = JSON.parse(trimmed);
  const rows = Array.isArray(parsed) ? parsed : [parsed];

  return rows.map((row) => {
    const name = String(row.Name ?? '').replace(/\.exe$/i, '');
    const commandLine = row.CommandLine ?? '';
    return { name, pid: Number(row.ProcessId), commandLine, instance: classifyProcess({ name, commandLine }) };
  });
}

/** Hands the launcher to Explorer and returns; finding the process it became is the caller's job. */
export async function startLauncher({ server, instance = 'human' } = {}) {
  const exe = fivemExecutable();

  if (!fs.existsSync(exe)) {
    throw new Error(`FiveM.exe not found at ${exe}. Set FIVEM_EXECUTABLE to the launcher's path.`);
  }

  const args = buildLaunchArgs({ server, instance });
  await launchFromShell(exe, args);
  return { exe, args };
}

export async function launchGame({ server, instance = 'human' } = {}) {
  const running = (await listGameProcesses()).filter((p) => p.instance === instance);
  if (running.length) {
    return { launched: false, reason: `a ${instance} client is already running (pid ${running[0].pid}, ${running[0].name})`, exe: fivemExecutable(), processes: running };
  }

  const before = new Set((await listGameProcesses()).map((p) => p.pid));
  const { exe, args } = await startLauncher({ server, instance });

  // Explorer does not report the pid it started; the new launcher root is the
  // plain FiveM process that was not there a moment ago.
  let pid = null;
  for (let attempt = 0; attempt < 20 && !pid; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    pid = (await listGameProcesses()).find((p) => !before.has(p.pid) && LAUNCHER_NAME.test(p.name) && p.instance === instance)?.pid ?? null;
  }

  return { launched: true, exe, args, pid, devconPort: devconPortFor(instance) };
}

/**
 * FiveM's launcher checks its parent process and refuses anything that is not
 * the shell or a browser: "This application should be launched directly from
 * the shell or a web browser", a crash, and then a relaunch with no arguments
 * - so `-cl2` and `+connect` are lost and a normal client comes up instead.
 * Neither CreateProcess nor Start-Process from this process passes. Handing a
 * shortcut to Explorer does: Explorer becomes the parent, exactly as for a
 * double-click, and the shortcut carries the arguments and working directory.
 */
async function launchFromShell(exe, args) {
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const shortcut = path.join(os.tmpdir(), `fivem-mcp-launch-${process.pid}.lnk`);
  const script = [
    '$ws = New-Object -ComObject WScript.Shell',
    `$lnk = $ws.CreateShortcut(${quote(shortcut)})`,
    `$lnk.TargetPath = ${quote(exe)}`,
    `$lnk.Arguments = ${quote(args.join(' '))}`,
    `$lnk.WorkingDirectory = ${quote(path.dirname(exe))}`,
    '$lnk.Save()',
    `Start-Process explorer.exe -ArgumentList ${quote(shortcut)}`,
    "Write-Output 'OK'",
  ].join('; ');

  const { stdout, stderr } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });

  if (!stdout.includes('OK')) throw new Error(`failed to start ${exe}: ${(stderr || stdout).trim() || 'no output from the launcher script'}`);
}

/** taskkill /T takes the whole process tree, so the launcher root closes the game. */
export async function killGame(instance = 'human') {
  const targets = (await listGameProcesses()).filter((p) => p.instance === instance);
  if (!targets.length) return { killed: [] };

  const pids = targets.map((p) => p.pid);
  const args = ['/F', '/T', ...pids.flatMap((pid) => ['/PID', String(pid)])];

  try {
    await run('taskkill', args, { windowsHide: true });
  } catch (error) {
    // Members of the same tree die with their parent, so a later /PID can
    // already be gone by the time taskkill gets to it. That is success.
    if (!/not found|no running instance/i.test(`${error.stdout ?? ''}${error.stderr ?? ''}${error.message}`)) throw error;
  }

  return { killed: targets };
}

export async function waitForExit(instance, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const still = (await listGameProcesses()).filter((p) => p.instance === instance);
    if (!still.length) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return false;
}
