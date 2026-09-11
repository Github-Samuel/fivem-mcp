/**
 * Keyboard and mouse injection through Win32 SendInput, in-process.
 *
 * GTA reads the keyboard through DirectInput and raw input, which key off the
 * hardware scan code and ignore a virtual-key-only event. So every key here is
 * a Set 1 make code with the matching virtual key, and text goes in as
 * KEYEVENTF_UNICODE events - the path a CEF text field (the F8 console, chat,
 * any NUI input) actually listens to.
 *
 * The byte layout of INPUT is built here in plain Buffers with no FFI, so it
 * is unit-testable on any platform; the FFI (koffi, prebuilt) loads lazily on
 * first real use and only on Windows.
 */

export const INPUT_SIZE = 40;
export const INPUT_MOUSE = 0;
export const INPUT_KEYBOARD = 1;

export const KEYEVENTF_EXTENDEDKEY = 0x0001;
export const KEYEVENTF_KEYUP = 0x0002;
export const KEYEVENTF_UNICODE = 0x0004;
export const KEYEVENTF_SCANCODE = 0x0008;

export const MOUSEEVENTF_MOVE = 0x0001;
export const MOUSEEVENTF_LEFTDOWN = 0x0002;
export const MOUSEEVENTF_LEFTUP = 0x0004;
export const MOUSEEVENTF_RIGHTDOWN = 0x0008;
export const MOUSEEVENTF_RIGHTUP = 0x0010;
export const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
export const MOUSEEVENTF_MIDDLEUP = 0x0040;
export const MOUSEEVENTF_WHEEL = 0x0800;
export const MOUSEEVENTF_ABSOLUTE = 0x8000;

const E = true;

/** Set 1 make codes. `extended` marks the E0-prefixed keys. */
const KEYS = {
  escape: { vk: 0x1b, scan: 0x01 },
  '1': { vk: 0x31, scan: 0x02 },
  '2': { vk: 0x32, scan: 0x03 },
  '3': { vk: 0x33, scan: 0x04 },
  '4': { vk: 0x34, scan: 0x05 },
  '5': { vk: 0x35, scan: 0x06 },
  '6': { vk: 0x36, scan: 0x07 },
  '7': { vk: 0x37, scan: 0x08 },
  '8': { vk: 0x38, scan: 0x09 },
  '9': { vk: 0x39, scan: 0x0a },
  '0': { vk: 0x30, scan: 0x0b },
  minus: { vk: 0xbd, scan: 0x0c },
  equals: { vk: 0xbb, scan: 0x0d },
  backspace: { vk: 0x08, scan: 0x0e },
  tab: { vk: 0x09, scan: 0x0f },
  q: { vk: 0x51, scan: 0x10 },
  w: { vk: 0x57, scan: 0x11 },
  e: { vk: 0x45, scan: 0x12 },
  r: { vk: 0x52, scan: 0x13 },
  t: { vk: 0x54, scan: 0x14 },
  y: { vk: 0x59, scan: 0x15 },
  u: { vk: 0x55, scan: 0x16 },
  i: { vk: 0x49, scan: 0x17 },
  o: { vk: 0x4f, scan: 0x18 },
  p: { vk: 0x50, scan: 0x19 },
  lbracket: { vk: 0xdb, scan: 0x1a },
  rbracket: { vk: 0xdd, scan: 0x1b },
  enter: { vk: 0x0d, scan: 0x1c },
  control: { vk: 0xa2, scan: 0x1d },
  rcontrol: { vk: 0xa3, scan: 0x1d, extended: E },
  a: { vk: 0x41, scan: 0x1e },
  s: { vk: 0x53, scan: 0x1f },
  d: { vk: 0x44, scan: 0x20 },
  f: { vk: 0x46, scan: 0x21 },
  g: { vk: 0x47, scan: 0x22 },
  h: { vk: 0x48, scan: 0x23 },
  j: { vk: 0x4a, scan: 0x24 },
  k: { vk: 0x4b, scan: 0x25 },
  l: { vk: 0x4c, scan: 0x26 },
  semicolon: { vk: 0xba, scan: 0x27 },
  apostrophe: { vk: 0xde, scan: 0x28 },
  grave: { vk: 0xc0, scan: 0x29 },
  shift: { vk: 0xa0, scan: 0x2a },
  backslash: { vk: 0xdc, scan: 0x2b },
  z: { vk: 0x5a, scan: 0x2c },
  x: { vk: 0x58, scan: 0x2d },
  c: { vk: 0x43, scan: 0x2e },
  v: { vk: 0x56, scan: 0x2f },
  b: { vk: 0x42, scan: 0x30 },
  n: { vk: 0x4e, scan: 0x31 },
  m: { vk: 0x4d, scan: 0x32 },
  comma: { vk: 0xbc, scan: 0x33 },
  period: { vk: 0xbe, scan: 0x34 },
  slash: { vk: 0xbf, scan: 0x35 },
  rshift: { vk: 0xa1, scan: 0x36 },
  numpadmultiply: { vk: 0x6a, scan: 0x37 },
  alt: { vk: 0xa4, scan: 0x38 },
  ralt: { vk: 0xa5, scan: 0x38, extended: E },
  space: { vk: 0x20, scan: 0x39 },
  capslock: { vk: 0x14, scan: 0x3a },
  f1: { vk: 0x70, scan: 0x3b },
  f2: { vk: 0x71, scan: 0x3c },
  f3: { vk: 0x72, scan: 0x3d },
  f4: { vk: 0x73, scan: 0x3e },
  f5: { vk: 0x74, scan: 0x3f },
  f6: { vk: 0x75, scan: 0x40 },
  f7: { vk: 0x76, scan: 0x41 },
  f8: { vk: 0x77, scan: 0x42 },
  f9: { vk: 0x78, scan: 0x43 },
  f10: { vk: 0x79, scan: 0x44 },
  f11: { vk: 0x7a, scan: 0x57 },
  f12: { vk: 0x7b, scan: 0x58 },
  numlock: { vk: 0x90, scan: 0x45, extended: E },
  scrolllock: { vk: 0x91, scan: 0x46 },
  numpad7: { vk: 0x67, scan: 0x47 },
  numpad8: { vk: 0x68, scan: 0x48 },
  numpad9: { vk: 0x69, scan: 0x49 },
  numpadminus: { vk: 0x6d, scan: 0x4a },
  numpad4: { vk: 0x64, scan: 0x4b },
  numpad5: { vk: 0x65, scan: 0x4c },
  numpad6: { vk: 0x66, scan: 0x4d },
  numpadplus: { vk: 0x6b, scan: 0x4e },
  numpad1: { vk: 0x61, scan: 0x4f },
  numpad2: { vk: 0x62, scan: 0x50 },
  numpad3: { vk: 0x63, scan: 0x51 },
  numpad0: { vk: 0x60, scan: 0x52 },
  numpadperiod: { vk: 0x6e, scan: 0x53 },
  numpadenter: { vk: 0x0d, scan: 0x1c, extended: E },
  numpaddivide: { vk: 0x6f, scan: 0x35, extended: E },
  printscreen: { vk: 0x2c, scan: 0x37, extended: E },
  home: { vk: 0x24, scan: 0x47, extended: E },
  up: { vk: 0x26, scan: 0x48, extended: E },
  pageup: { vk: 0x21, scan: 0x49, extended: E },
  left: { vk: 0x25, scan: 0x4b, extended: E },
  right: { vk: 0x27, scan: 0x4d, extended: E },
  end: { vk: 0x23, scan: 0x4f, extended: E },
  down: { vk: 0x28, scan: 0x50, extended: E },
  pagedown: { vk: 0x22, scan: 0x51, extended: E },
  insert: { vk: 0x2d, scan: 0x52, extended: E },
  delete: { vk: 0x2e, scan: 0x53, extended: E },
  lwin: { vk: 0x5b, scan: 0x5b, extended: E },
  apps: { vk: 0x5d, scan: 0x5d, extended: E },
};

const ALIASES = {
  esc: 'escape',
  return: 'enter',
  ctrl: 'control',
  lcontrol: 'control',
  lctrl: 'control',
  rctrl: 'rcontrol',
  lshift: 'shift',
  lalt: 'alt',
  altgr: 'ralt',
  del: 'delete',
  ins: 'insert',
  pgup: 'pageup',
  pgdn: 'pagedown',
  pgdown: 'pagedown',
  win: 'lwin',
  tilde: 'grave',
  backtick: 'grave',
  '-': 'minus',
  '=': 'equals',
  '[': 'lbracket',
  ']': 'rbracket',
  ';': 'semicolon',
  "'": 'apostrophe',
  '`': 'grave',
  '\\': 'backslash',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
  ' ': 'space',
};

export const KEY_NAMES = Object.keys(KEYS);

export function resolveKey(name) {
  const key = String(name).toLowerCase();
  const spec = KEYS[ALIASES[key] ?? key];

  return spec ? { ...spec } : null;
}

export function keyEvent({ vk, scan, extended }, { up = false } = {}) {
  const buf = Buffer.alloc(INPUT_SIZE);
  let flags = KEYEVENTF_SCANCODE;
  if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
  if (up) flags |= KEYEVENTF_KEYUP;

  buf.writeUInt32LE(INPUT_KEYBOARD, 0);
  buf.writeUInt16LE(vk, 8);
  buf.writeUInt16LE(scan, 10);
  buf.writeUInt32LE(flags, 12);

  return buf;
}

export function unicodeEvent(codeUnit, { up = false } = {}) {
  const buf = Buffer.alloc(INPUT_SIZE);

  buf.writeUInt32LE(INPUT_KEYBOARD, 0);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt16LE(codeUnit, 10);
  buf.writeUInt32LE(KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0), 12);

  return buf;
}

export function mouseEvent({ dx = 0, dy = 0, data = 0, flags }) {
  const buf = Buffer.alloc(INPUT_SIZE);

  buf.writeUInt32LE(INPUT_MOUSE, 0);
  buf.writeInt32LE(Math.round(dx), 8);
  buf.writeInt32LE(Math.round(dy), 12);
  buf.writeUInt32LE(data >>> 0, 16);
  buf.writeUInt32LE(flags, 20);

  return buf;
}

export function textEvents(text) {
  const events = [];
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    events.push(unicodeEvent(unit, { up: false }), unicodeEvent(unit, { up: true }));
  }
  return events;
}

// -----------------------------------------------------------------------------
// Runtime: the FFI half. Windows only, loaded on first use.
// -----------------------------------------------------------------------------

let native = null;

async function api() {
  if (native) return native;

  if (process.platform !== 'win32') {
    throw new Error('keyboard, mouse and window control need Windows: this tool runs on the machine with the game.');
  }

  const { default: koffi } = await import('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lparam)');

  native = {
    koffi,
    SendInput: user32.func('uint32 __stdcall SendInput(uint32 count, void* inputs, int size)'),
    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr_t hwnd)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(intptr_t hwnd, int cmd)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hwnd)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr_t hwnd)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, void* rect)'),
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, void* text, int max)'),
    GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t hwnd, void* pid)'),
    EnumWindows: user32.func('bool __stdcall EnumWindows(EnumWindowsProc* callback, intptr_t lparam)'),
    SetCursorPos: user32.func('bool __stdcall SetCursorPos(int x, int y)'),
    GetCursorPos: user32.func('bool __stdcall GetCursorPos(void* point)'),
    OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t handle)'),
    QueryFullProcessImageNameW: kernel32.func(
      'bool __stdcall QueryFullProcessImageNameW(intptr_t process, uint32 flags, void* name, void* size)',
    ),
    GetLastError: kernel32.func('uint32 __stdcall GetLastError()'),
    EnumWindowsProc,
  };

  return native;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendInputs(events) {
  if (!events.length) return 0;

  const { SendInput } = await api();
  const block = Buffer.concat(events);
  const sent = SendInput(events.length, block, INPUT_SIZE);

  if (sent !== events.length) {
    throw new Error(
      `SendInput delivered ${sent} of ${events.length} events. If the game runs elevated and this process does not, Windows drops injected input silently (UIPI) - run both at the same level.`,
    );
  }

  return sent;
}

/** Keys currently held through holdKey, released on exit so a crash cannot leave W stuck. */
const held = new Map();

process.on('exit', () => {
  if (!held.size || !native) return;
  const events = [...held.values()].map((spec) => keyEvent(spec, { up: true }));
  try {
    native.SendInput(events.length, Buffer.concat(events), INPUT_SIZE);
  } catch {
    // nothing left to do on the way out
  }
});

function specFor(name) {
  const spec = resolveKey(name);
  if (!spec) throw new Error(`Unknown key "${name}". Use a letter, a digit, or one of: ${KEY_NAMES.join(', ')}`);
  return spec;
}

export async function pressKey(name, { holdMs = 60 } = {}) {
  const spec = specFor(name);
  await sendInputs([keyEvent(spec, { up: false })]);
  await sleep(holdMs);
  await sendInputs([keyEvent(spec, { up: true })]);
}

export async function holdKey(name) {
  const spec = specFor(name);
  await sendInputs([keyEvent(spec, { up: false })]);
  held.set(spec.scan * 2 + (spec.extended ? 1 : 0), spec);
}

export async function releaseKey(name) {
  const spec = specFor(name);
  await sendInputs([keyEvent(spec, { up: true })]);
  held.delete(spec.scan * 2 + (spec.extended ? 1 : 0));
}

export async function releaseAllKeys() {
  const specs = [...held.values()];
  held.clear();
  if (specs.length) await sendInputs(specs.map((spec) => keyEvent(spec, { up: true })));
  return specs.map((s) => KEY_NAMES.find((n) => KEYS[n] === s || (KEYS[n].scan === s.scan && !!KEYS[n].extended === !!s.extended)));
}

export function heldKeys() {
  return [...held.values()].map((s) => KEY_NAMES.find((n) => KEYS[n].scan === s.scan && !!KEYS[n].extended === !!s.extended));
}

export async function typeText(text, { perCharMs = 8 } = {}) {
  // One SendInput call per character keeps the ordering the console expects
  // and lets a CEF field keep up; a single block of 200 events can drop keys.
  for (const char of text) {
    await sendInputs(textEvents(char));
    if (perCharMs) await sleep(perCharMs);
  }
}

export async function moveMouse({ dx, dy }) {
  await sendInputs([mouseEvent({ dx, dy, flags: MOUSEEVENTF_MOVE })]);
}

export async function setCursor(x, y) {
  const { SetCursorPos } = await api();
  if (!SetCursorPos(Math.round(x), Math.round(y))) throw new Error('SetCursorPos failed');
}

export async function click({ button = 'left', holdMs = 60 } = {}) {
  const [down, up] =
    button === 'right'
      ? [MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP]
      : button === 'middle'
        ? [MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP]
        : [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP];

  await sendInputs([mouseEvent({ flags: down })]);
  await sleep(holdMs);
  await sendInputs([mouseEvent({ flags: up })]);
}

/** Positive clicks scroll up, negative down; one click is WHEEL_DELTA (120). */
export async function scroll(clicks) {
  await sendInputs([mouseEvent({ data: Math.round(clicks * 120), flags: MOUSEEVENTF_WHEEL })]);
}

// -----------------------------------------------------------------------------
// Windows: find, focus, restore.
// -----------------------------------------------------------------------------

async function processName(pid) {
  const { OpenProcess, CloseHandle, QueryFullProcessImageNameW } = await api();
  const handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle) return null;

  try {
    const name = Buffer.alloc(1024 * 2);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(1024, 0);
    if (!QueryFullProcessImageNameW(handle, 0, name, size)) return null;
    const length = size.readUInt32LE(0);
    const full = name.toString('utf16le', 0, length * 2);
    return full.split(/[\\/]/).pop().replace(/\.exe$/i, '');
  } finally {
    CloseHandle(handle);
  }
}

async function windowInfo(hwnd) {
  const { GetWindowRect, GetWindowTextW, GetWindowThreadProcessId } = await api();
  const rect = Buffer.alloc(16);
  GetWindowRect(hwnd, rect);
  const text = Buffer.alloc(512 * 2);
  const length = GetWindowTextW(hwnd, text, 512);
  const pidBuf = Buffer.alloc(4);
  GetWindowThreadProcessId(hwnd, pidBuf);
  const left = rect.readInt32LE(0);
  const top = rect.readInt32LE(4);

  return {
    handle: Number(hwnd),
    pid: pidBuf.readUInt32LE(0),
    title: text.toString('utf16le', 0, length * 2),
    left,
    top,
    width: rect.readInt32LE(8) - left,
    height: rect.readInt32LE(12) - top,
  };
}

/**
 * The game window: the largest visible top-level window owned by a FiveM or
 * Cfx process. Matching the process rather than the title is deliberate - a
 * terminal or editor with "FiveM" in its title must never win.
 */
export async function findGameWindow({ instance } = {}) {
  const { EnumWindows, IsWindowVisible, koffi, EnumWindowsProc } = await api();
  const handles = [];

  const callback = koffi.register((hwnd) => {
    if (IsWindowVisible(hwnd)) handles.push(hwnd);
    return true;
  }, koffi.pointer(EnumWindowsProc));

  try {
    EnumWindows(callback, 0);
  } finally {
    koffi.unregister(callback);
  }

  let best = null;
  const names = new Map();

  for (const hwnd of handles) {
    const info = await windowInfo(hwnd);
    if (!info.title || info.width <= 0 || info.height <= 0) continue;

    if (!names.has(info.pid)) names.set(info.pid, await processName(info.pid));
    const name = names.get(info.pid);
    if (!name || !/^(FiveM|Cfx)/i.test(name)) continue;
    if (instance === 'bot' && !/^FiveM_cl2_/i.test(name)) continue;
    if (instance === 'human' && /^FiveM_cl2_/i.test(name)) continue;

    const area = info.width * info.height;
    if (!best || area > best.area) best = { ...info, process: name, area };
  }

  if (!best) return null;

  const { area, ...window } = best;
  return window;
}

export async function foregroundWindow() {
  const { GetForegroundWindow } = await api();
  return Number(GetForegroundWindow());
}

/**
 * Bring a window to the front and prove it. SetForegroundWindow is a request
 * Windows may refuse from a background process; the documented escape hatch
 * is that a process which just synthesised keyboard input is allowed to set
 * the foreground, so a harmless Alt tap precedes the retry.
 */
export async function focusWindow(handle) {
  const { SetForegroundWindow, ShowWindow, IsIconic, GetForegroundWindow } = await api();
  const previous = Number(GetForegroundWindow());

  if (Number(GetForegroundWindow()) === handle) return { previous, focused: true, method: 'already' };

  if (IsIconic(handle)) ShowWindow(handle, 9); // SW_RESTORE
  SetForegroundWindow(handle);
  await sleep(150);
  if (Number(GetForegroundWindow()) === handle) return { previous, focused: true, method: 'direct' };

  const alt = resolveKey('alt');
  await sendInputs([keyEvent(alt, { up: false }), keyEvent(alt, { up: true })]);
  SetForegroundWindow(handle);
  await sleep(200);

  return { previous, focused: Number(GetForegroundWindow()) === handle, method: 'alt-retry' };
}

export async function restoreFocus(handle) {
  const { SetForegroundWindow, IsWindow, GetForegroundWindow } = await api();
  if (!handle || !IsWindow(handle)) return false;
  SetForegroundWindow(handle);
  await sleep(100);
  return Number(GetForegroundWindow()) === handle;
}

export async function cursorPosition() {
  const { GetCursorPos } = await api();
  const point = Buffer.alloc(8);
  GetCursorPos(point);
  return { x: point.readInt32LE(0), y: point.readInt32LE(4) };
}
