import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);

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

export async function findWindow() {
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

/** Virtual key codes for the keys a menu actually needs. */
const VIRTUAL_KEYS = {
  escape: 0x1b, enter: 0x0d, tab: 0x09, space: 0x20, backspace: 0x08, delete: 0x2e,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23,
  pageup: 0x21, pagedown: 0x22, insert: 0x2d,
  shift: 0x10, ctrl: 0x11, alt: 0x12,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
};

function virtualKey(name) {
  const key = String(name).toLowerCase();

  if (VIRTUAL_KEYS[key] !== undefined) return VIRTUAL_KEYS[key];
  if (key.length === 1) {
    const code = key.toUpperCase().charCodeAt(0);

    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) return code;
  }

  return null;
}

/**
 * Send synthetic keyboard and mouse input to the game window.
 *
 * Scan codes rather than virtual keys, because the game reads raw input and
 * ignores anything that arrives without one. Inherently less reliable than the
 * in-game ops - it is real input into a real window, and whatever has focus
 * receives it - so it is the tool of last resort, for NUI only.
 */
export async function sendInput(options = {}) {
  const window = await findWindow();
  const steps = [];

  if (options.focus !== false) {
    steps.push(`[void][SdMcpNative]::ShowWindow([IntPtr]${window.handle}, 9)`);
    steps.push(`[void][SdMcpNative]::SetForegroundWindow([IntPtr]${window.handle})`);
    steps.push('Start-Sleep -Milliseconds 400');

    // SetForegroundWindow is a request, not a command: Windows refuses it from a
    // background process under the foreground lock, and it fails silently. If it
    // failed, every keystroke below would land in whatever the user is actually
    // looking at - their editor, their browser - which is far worse than not
    // sending them. So the send is abandoned instead.
    steps.push(
      `if ([SdMcpNative]::GetForegroundWindow() -ne [IntPtr]${window.handle}) { Write-Error 'NOT_FOREGROUND'; exit 1 }`,
    );
  }

  if (options.moveTo || options.click) {
    // Coordinates are window-relative so a caller can read them off a capture
    // without having to know where the window sits on the desktop.
    const point = options.moveTo ?? options.click;
    const x = Math.round(window.left + (point.x ?? 0));
    const y = Math.round(window.top + (point.y ?? 0));

    steps.push(`[void][SdMcpNative]::SetCursorPos(${x}, ${y})`);
    steps.push('Start-Sleep -Milliseconds 120');
  }

  if (options.click) {
    const down = options.button === 'right' ? '0x0008' : '0x0002';
    const up = options.button === 'right' ? '0x0010' : '0x0004';

    steps.push(`[SdMcpNative]::mouse_event(${down}, 0, 0, 0, [IntPtr]::Zero)`);
    steps.push('Start-Sleep -Milliseconds 60');
    steps.push(`[SdMcpNative]::mouse_event(${up}, 0, 0, 0, [IntPtr]::Zero)`);
  }

  for (const key of options.keys ?? []) {
    const code = virtualKey(key);

    if (code === null) throw new Error(`Unknown key: ${key}. Use a letter, a digit, or one of: ${Object.keys(VIRTUAL_KEYS).join(', ')}`);

    steps.push(`$sc = [SdMcpNative]::MapVirtualKey(${code}, 0)`);
    steps.push(`[SdMcpNative]::keybd_event(${code}, [byte]$sc, 0x0008, [IntPtr]::Zero)`);
    steps.push(`Start-Sleep -Milliseconds ${Math.max(20, Math.min(2000, options.holdMs ?? 60))}`);
    steps.push(`[SdMcpNative]::keybd_event(${code}, [byte]$sc, 0x000A, [IntPtr]::Zero)`);
    steps.push('Start-Sleep -Milliseconds 80');
  }

  if (options.text) {
    // SendKeys for text: it goes through the normal WM_CHAR path, which is what
    // a CEF text field listens to, and typing scan codes one at a time would
    // fight the game's own keybinds.
    const escaped = options.text.replaceAll("'", "''").replaceAll(/[+^%~(){}[\]]/g, (match) => `{${match}}`);

    steps.push(`[System.Windows.Forms.SendKeys]::SendWait('${escaped}')`);
  }

  if (steps.length === 0) throw new Error('Nothing to send: pass keys, text, click or moveTo.');

  try {
    await powershell(`${INTEROP}\n${steps.join('\n')}\nWrite-Output 'OK'`);
  } catch (error) {
    if (error.message.includes('NOT_FOREGROUND')) {
      throw new Error(
        'Could not bring the game to the foreground, so nothing was sent - the keys would have gone to whatever window is actually in front. Click the game window once and retry.',
      );
    }

    throw error;
  }

  return {
    window: { title: window.title, process: window.process, width: window.width, height: window.height },
    sent: {
      focused: options.focus !== false,
      keys: options.keys ?? [],
      text: options.text ? `${options.text.length} chars` : undefined,
      click: options.click,
      moveTo: options.moveTo,
    },
  };
}
