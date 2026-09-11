import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);

import * as native from './input.js';

/**
 * Windows-side control of the game window.
 *
 * This exists to close the one hole the in-game bridge cannot: FiveM's
 * screenshot native captures the game's render target only, so the entire
 * NUI/CEF layer - every menu, every phone, every inventory - is invisible to it.
 * A blank screenshot over an open menu is not evidence the menu is broken, and
 * for a long time there was no way to tell those two apart from inside the game.
 *
 * Capturing the desktop window instead captures what the player sees, NUI and
 * all. The same route back in - synthetic keyboard and mouse input - is the only
 * way to press a button in a NUI, because no native invokes a RegisterNUICallback.
 */

/** Shared P/Invoke surface. Compiled per PowerShell invocation; it is cheap. */
const INTEROP = `
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SdMcpNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, IntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, IntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern short VkKeyScan(char ch);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@ -ErrorAction SilentlyContinue
`;

/**
 * Find the game window.
 *
 * The launcher and the game are separate processes and either may own the
 * window depending on the build, so the largest window belonging to a FiveM or
 * Cfx process wins. Matching on window *title* was tried and is wrong: any
 * terminal or editor with "FiveM" in its title got picked instead of the game.
 */
const FIND_WINDOW = `
$candidates = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -match '^(FiveM|Cfx)' }
if (-not $candidates) { Write-Output 'NONE'; exit 0 }
$best = $null; $bestArea = -1
foreach ($p in $candidates) {
  $r = New-Object SdMcpNative+RECT
  [void][SdMcpNative]::GetWindowRect($p.MainWindowHandle, [ref]$r)
  $area = ($r.Right - $r.Left) * ($r.Bottom - $r.Top)
  if ($area -gt $bestArea) { $bestArea = $area; $best = @{ p = $p; r = $r } }
}
$r = $best.r
[pscustomobject]@{
  handle = [int64]$best.p.MainWindowHandle
  process = $best.p.ProcessName
  pid = $best.p.Id
  title = $best.p.MainWindowTitle
  left = $r.Left; top = $r.Top; width = ($r.Right - $r.Left); height = ($r.Bottom - $r.Top)
} | ConvertTo-Json -Compress
`;

async function powershell(script) {
  const { stdout, stderr } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { maxBuffer: 32 * 1024 * 1024, windowsHide: true },
  );

  if (stderr && stderr.trim() && !stdout.trim()) throw new Error(stderr.trim().slice(0, 400));

  return stdout.trim();
}

/**
 * In-process first (Win32 through koffi, a few milliseconds), PowerShell as
 * the fallback for a box where the FFI cannot load. Both pick the same window
 * by the same rule.
 */
export async function findWindow(options = {}) {
  let window;

  try {
    window = await native.findGameWindow(options);
  } catch {
    return findWindowViaPowerShell();
  }

  if (!window) {
    throw new Error('No FiveM window found. The game is not running, or it is running as a different user.');
  }

  return window;
}

async function findWindowViaPowerShell() {
  const output = await powershell(`${INTEROP}\n${FIND_WINDOW}`);

  if (!output || output === 'NONE') {
    throw new Error('No FiveM window found. The game is not running, or it is running as a different user.');
  }

  return JSON.parse(output);
}

/**
 * Capture the game window to a JPEG and return it base64-encoded.
 *
 * PrintWindow with PW_RENDERFULLCONTENT, not a screen BitBlt.
 *
 * The obvious approach - Graphics.CopyFromScreen over the window rectangle -
 * does not work on the game. FiveM presents through DXGI flip model, which a GDI
 * read of the desktop cannot see, so the capture comes back as whatever stale
 * bitmap DWM still holds for that rectangle: on this box, the launcher page the
 * window used to show, hours after connecting. It looks like a working capture
 * of a broken game, which is the worst possible failure.
 *
 * PW_RENDERFULLCONTENT asks the window to render itself including its DirectX
 * content, and it returns the game *and* the CEF layer composited on top - HUD,
 * minimap, menus, prompts. That is the whole point: this is the only capture
 * path on the box that can see NUI at all.
 *
 * The screen BitBlt is kept as a fallback for windows PrintWindow refuses, and
 * a uniform result is reported rather than passed off as a picture.
 */
export async function captureWindow(options = {}) {
  const window = await findWindow();
  const file = path.join(os.tmpdir(), `sd-mcp-capture-${Date.now()}.jpg`);

  const quality = Math.max(20, Math.min(95, options.quality ?? 70));
  const scale = Math.max(0.1, Math.min(1, options.scale ?? 0.6));

  const cropped = options.left !== undefined || options.width !== undefined;

  // Window-relative, matching send_input, so a region read off a capture can be
  // fed straight back in. These used to be treated as screen coordinates, which
  // made the natural `left: 0, top: 0` crop resolve to (-752, -161) on a window
  // that is not at the origin - an off-bitmap rectangle that made GDI+ throw and
  // surfaced as a bare ENOENT for the file the script never got to write.
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  const left = clamp(Math.round(options.left ?? 0), 0, window.width - 1);
  const top = clamp(Math.round(options.top ?? 0), 0, window.height - 1);
  const width = clamp(Math.round(options.width ?? window.width), 1, window.width - left);
  const height = clamp(Math.round(options.height ?? window.height), 1, window.height - top);

  const target = {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };

  const script = `
${INTEROP}
$full = New-Object System.Drawing.Bitmap(${window.width}, ${window.height})
$g = [System.Drawing.Graphics]::FromImage($full)
$hdc = $g.GetHdc()
$printed = [SdMcpNative]::PrintWindow([IntPtr]${window.handle}, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()

# A window that renders nothing comes back one flat colour. Sampling a grid is
# enough to tell that apart from a real frame, and far cheaper than reading
# every pixel of a 1936x1119 bitmap.
$uniform = $true
$first = $full.GetPixel(0, 0)
foreach ($x in 0..7) {
  foreach ($y in 0..7) {
    $px = $full.GetPixel([int]($x * (${window.width} - 1) / 7), [int]($y * (${window.height} - 1) / 7))
    if ($px -ne $first) { $uniform = $false; break }
  }
  if (-not $uniform) { break }
}

$method = 'printwindow'
if (-not $printed -or $uniform) {
  $g2 = [System.Drawing.Graphics]::FromImage($full)
  $g2.CopyFromScreen(${window.left}, ${window.top}, 0, 0, $full.Size)
  $g2.Dispose()
  $method = 'bitblt-fallback'
}

${
  cropped
    ? `$crop = $full.Clone((New-Object System.Drawing.Rectangle(${left}, ${top}, ${width}, ${height})), $full.PixelFormat)
$full.Dispose()
$full = $crop`
    : ''
}

$scaled = New-Object System.Drawing.Bitmap($full, ${target.width}, ${target.height})
$full.Dispose()
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters(1)
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, ${quality})
$scaled.Save('${file.replaceAll('\\', '\\\\')}', $codec, $params)
$scaled.Dispose()
Write-Output $method
`;

  const method = (await powershell(script)).trim();

  let buffer;

  try {
    buffer = await fs.readFile(file);
  } catch {
    // The script writes the file last, so a missing file means a GDI+ step threw
    // and PowerShell wrote the reason to stdout. Report that, not the ENOENT.
    throw new Error(
      `The capture script produced no image for the ${width}x${height} region at ${left},${top}. PowerShell said: ${method || '(nothing)'}`,
    );
  }

  await fs.rm(file, { force: true });

  return {
    window,
    captured: { left, top, width, height, scaledTo: target, quality, method },
    data: buffer.toString('base64'),
    bytes: buffer.length,
  };
}

/**
 * Turn a send_input request into an ordered list of steps.
 *
 * Pure, so the ordering and the coordinate maths are testable without a
 * window: focus first, cursor placement, click, held keys, relative mouse,
 * key presses, text, scroll, releases, and finally giving focus back.
 */
export function planInput(options = {}, window) {
  const keys = options.keys ?? [];
  const hold = options.hold ?? [];
  const release = options.release ?? [];
  const releaseList = Array.isArray(release) ? release : [];

  const anything =
    options.click ||
    options.moveTo ||
    options.moveBy ||
    keys.length ||
    hold.length ||
    release === 'all' ||
    releaseList.length ||
    options.text ||
    options.scroll;

  if (!anything) throw new Error('Nothing to send: pass keys, hold, release, text, click, moveTo, moveBy or scroll.');

  for (const name of [...keys, ...hold, ...releaseList]) {
    if (!native.resolveKey(name)) {
      throw new Error(`Unknown key "${name}". Use a letter, a digit, or one of: ${native.KEY_NAMES.join(', ')}`);
    }
  }

  const steps = [];

  if (options.focus !== false) steps.push({ kind: 'focus' });

  // Window-relative, so a point can be read straight off a window_capture.
  const point = options.moveTo ?? options.click;
  if (point) steps.push({ kind: 'cursor', x: Math.round(window.left + (point.x ?? 0)), y: Math.round(window.top + (point.y ?? 0)) });
  if (options.click) steps.push({ kind: 'click', button: options.button ?? 'left' });

  for (const key of hold) steps.push({ kind: 'hold', key });
  if (options.moveBy) steps.push({ kind: 'moveBy', dx: options.moveBy.dx ?? 0, dy: options.moveBy.dy ?? 0 });
  for (const key of keys) steps.push({ kind: 'press', key, holdMs: Math.max(20, Math.min(2000, options.holdMs ?? 60)) });
  if (options.text) steps.push({ kind: 'text', text: options.text });
  if (options.scroll) steps.push({ kind: 'scroll', clicks: options.scroll });

  if (release === 'all') steps.push({ kind: 'releaseAll' });
  for (const key of releaseList) steps.push({ kind: 'release', key });

  if (options.restoreFocus) steps.push({ kind: 'restore' });

  return steps;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send real keyboard and mouse input to the game window.
 *
 * Scan codes rather than virtual keys, because the game reads raw input and
 * ignores anything that arrives without one; text as Unicode events, which is
 * what a CEF field listens to. Inherently less reliable than the in-game ops -
 * it is real input into a real window, and whatever has focus receives it -
 * so it is the tool of last resort, for NUI and for the things no native can
 * do (walk, drive, aim).
 */
export async function sendInput(options = {}) {
  const window = await findWindow({ instance: options.instance });
  const plan = planInput(options, window);
  const done = [];
  let previous = null;

  for (const step of plan) {
    switch (step.kind) {
      case 'focus': {
        const focus = await native.focusWindow(window.handle);
        previous = focus.previous;

        // SetForegroundWindow is a request, not a command, and Windows can
        // refuse it. If it did, every keystroke below would land in whatever
        // the user is actually looking at - their editor, their browser -
        // which is far worse than sending nothing. So nothing is sent.
        if (!focus.focused) {
          throw new Error(
            'Could not bring the game to the foreground, so nothing was sent - the keys would have gone to whatever window is actually in front. Click the game window once and retry.',
          );
        }
        await pause(250);
        break;
      }
      case 'cursor':
        await native.setCursor(step.x, step.y);
        await pause(120);
        break;
      case 'click':
        await native.click({ button: step.button });
        break;
      case 'hold':
        await native.holdKey(step.key);
        break;
      case 'release':
        await native.releaseKey(step.key);
        break;
      case 'releaseAll':
        await native.releaseAllKeys();
        break;
      case 'press':
        await native.pressKey(step.key, { holdMs: step.holdMs });
        await pause(80);
        break;
      case 'text':
        await native.typeText(step.text);
        break;
      case 'scroll':
        await native.scroll(step.clicks);
        break;
      case 'moveBy':
        await native.moveMouse({ dx: step.dx, dy: step.dy });
        break;
      case 'restore':
        await native.restoreFocus(previous);
        break;
      default:
    }

    done.push(step.kind);
  }

  return {
    window: { title: window.title, process: window.process, width: window.width, height: window.height },
    sent: done,
    held: native.heldKeys(),
  };
}

export const focusWindow = native.focusWindow;
export const restoreFocus = native.restoreFocus;
export const foregroundWindow = native.foregroundWindow;
export const heldKeys = native.heldKeys;
export const releaseAllKeys = native.releaseAllKeys;
