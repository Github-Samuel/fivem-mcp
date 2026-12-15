/**
 * The Win32 calls the sandbox daemon needs, through koffi, loaded once.
 *
 * Handles travel as plain numbers (intptr_t), so they can sit in state and be
 * logged. Nothing here sends input or moves the cursor: the sandbox must never
 * touch the owner's keyboard or mouse.
 */

let api = null;

export const SWP_NOSIZE = 0x0001;
export const SWP_NOZORDER = 0x0004;
export const SWP_NOACTIVATE = 0x0010;
export const SWP_FRAMECHANGED = 0x0020;
export const SWP_NOOWNERZORDER = 0x0200;
export const SWP_ASYNCWINDOWPOS = 0x4000;
export const HWND_BOTTOM = 1;

export const SW_HIDE = 0;
export const SW_SHOWNA = 8;

export const GWL_EXSTYLE = -20;
export const WS_EX_TRANSPARENT = 0x00000020;
export const WS_EX_TOOLWINDOW = 0x00000080;
export const WS_EX_LAYERED = 0x00080000;
export const WS_EX_APPWINDOW = 0x00040000;
export const WS_EX_NOACTIVATE = 0x08000000;

const LWA_ALPHA = 0x2;

const JobObjectCpuRateControlInformation = 15;
const JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1;
const JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4;

/** D3DKMT_SCHEDULINGPRIORITYCLASS */
export const GPU_PRIORITY = Object.freeze({ idle: 0, belowNormal: 1, normal: 2 });

export const PW_RENDERFULLCONTENT = 2;

const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_INFORMATION = 0x0200;
const PROCESS_QUERY_INFORMATION = 0x0400;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

const JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x0020;
const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x0100;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JobObjectExtendedLimitInformation = 9;
export const BELOW_NORMAL_PRIORITY_CLASS = 0x4000;

const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

async function load() {
  if (api) return api;
  if (process.platform !== 'win32') throw new Error('the sandbox runs on Windows only');

  const { default: koffi } = await import('koffi');
  const user32 = koffi.load('user32.dll');
  const gdi32 = koffi.load('gdi32.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const RECT = koffi.struct('SB_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
  const MEMORYSTATUSEX = koffi.struct('SB_MEMORYSTATUSEX', {
    dwLength: 'uint32',
    dwMemoryLoad: 'uint32',
    ullTotalPhys: 'uint64',
    ullAvailPhys: 'uint64',
    ullTotalPageFile: 'uint64',
    ullAvailPageFile: 'uint64',
    ullTotalVirtual: 'uint64',
    ullAvailVirtual: 'uint64',
    ullAvailExtendedVirtual: 'uint64',
  });
  const PROCESSENTRY32W = koffi.struct('SB_PROCESSENTRY32W', {
    dwSize: 'uint32',
    cntUsage: 'uint32',
    th32ProcessID: 'uint32',
    th32DefaultHeapID: 'uintptr_t',
    th32ModuleID: 'uint32',
    cntThreads: 'uint32',
    th32ParentProcessID: 'uint32',
    pcPriClassBase: 'int32',
    dwFlags: 'uint32',
    szExeFile: koffi.array('char16_t', 260, 'String'),
  });
  const PROCESS_MEMORY_COUNTERS_EX = koffi.struct('SB_PMC_EX', {
    cb: 'uint32',
    PageFaultCount: 'uint32',
    PeakWorkingSetSize: 'size_t',
    WorkingSetSize: 'size_t',
    QuotaPeakPagedPoolUsage: 'size_t',
    QuotaPagedPoolUsage: 'size_t',
    QuotaPeakNonPagedPoolUsage: 'size_t',
    QuotaNonPagedPoolUsage: 'size_t',
    PagefileUsage: 'size_t',
    PeakPagefileUsage: 'size_t',
    PrivateUsage: 'size_t',
  });
  const BASIC_LIMIT = koffi.struct('SB_JOB_BASIC', {
    PerProcessUserTimeLimit: 'int64',
    PerJobUserTimeLimit: 'int64',
    LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t',
    MaximumWorkingSetSize: 'size_t',
    ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr_t',
    PriorityClass: 'uint32',
    SchedulingClass: 'uint32',
  });
  const IO_COUNTERS = koffi.struct('SB_IO_COUNTERS', {
    ReadOperationCount: 'uint64',
    WriteOperationCount: 'uint64',
    OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64',
    WriteTransferCount: 'uint64',
    OtherTransferCount: 'uint64',
  });
  const EXTENDED_LIMIT = koffi.struct('SB_JOB_EXTENDED', {
    BasicLimitInformation: BASIC_LIMIT,
    IoInfo: IO_COUNTERS,
    ProcessMemoryLimit: 'size_t',
    JobMemoryLimit: 'size_t',
    PeakProcessMemoryUsed: 'size_t',
    PeakJobMemoryUsed: 'size_t',
  });
  const BITMAPINFOHEADER = koffi.struct('SB_BITMAPINFOHEADER', {
    biSize: 'uint32',
    biWidth: 'int32',
    biHeight: 'int32',
    biPlanes: 'uint16',
    biBitCount: 'uint16',
    biCompression: 'uint32',
    biSizeImage: 'uint32',
    biXPelsPerMeter: 'int32',
    biYPelsPerMeter: 'int32',
    biClrUsed: 'uint32',
    biClrImportant: 'uint32',
  });

  const EnumWindowsProc = koffi.proto('bool __stdcall SB_EnumWindowsProc(intptr_t hwnd, intptr_t lparam)');

  api = {
    koffi,
    RECT,
    MEMORYSTATUSEX,
    PROCESSENTRY32W,
    PROCESS_MEMORY_COUNTERS_EX,
    EXTENDED_LIMIT,
    BITMAPINFOHEADER,
    EnumWindowsProc,
    EnumWindows: user32.func('bool __stdcall EnumWindows(SB_EnumWindowsProc* callback, intptr_t lparam)'),
    GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32* pid)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr_t hwnd)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hwnd)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, _Out_ SB_RECT* rect)'),
    GetClientRect: user32.func('bool __stdcall GetClientRect(intptr_t hwnd, _Out_ SB_RECT* rect)'),
    GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)'),
    SetWindowLongPtrW: user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hwnd, int index, intptr_t value)'),
    SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32 flags)'),
    ShowWindowAsync: user32.func('bool __stdcall ShowWindowAsync(intptr_t hwnd, int cmd)'),
    SetLayeredWindowAttributes: user32.func('bool __stdcall SetLayeredWindowAttributes(intptr_t hwnd, uint32 key, uint8_t alpha, uint32 flags)'),
    D3DKMTSetProcessSchedulingPriorityClass: gdi32.func('int32 __stdcall D3DKMTSetProcessSchedulingPriorityClass(intptr_t process, int priority)'),
    D3DKMTGetProcessSchedulingPriorityClass: gdi32.func('int32 __stdcall D3DKMTGetProcessSchedulingPriorityClass(intptr_t process, _Out_ int* priority)'),
    SetJobCpuRate: kernel32.func('SetInformationJobObject', 'bool', ['intptr_t', 'int', 'void*', 'uint32']),
    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr_t hwnd)'),
    GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hwnd, _Out_ char16_t* name, int max)'),
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, _Out_ char16_t* text, int max)'),
    GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int index)'),
    GetDC: user32.func('intptr_t __stdcall GetDC(intptr_t hwnd)'),
    ReleaseDC: user32.func('int __stdcall ReleaseDC(intptr_t hwnd, intptr_t hdc)'),
    PrintWindow: user32.func('bool __stdcall PrintWindow(intptr_t hwnd, intptr_t hdc, uint32 flags)'),
    CreateCompatibleDC: gdi32.func('intptr_t __stdcall CreateCompatibleDC(intptr_t hdc)'),
    CreateCompatibleBitmap: gdi32.func('intptr_t __stdcall CreateCompatibleBitmap(intptr_t hdc, int w, int h)'),
    SelectObject: gdi32.func('intptr_t __stdcall SelectObject(intptr_t hdc, intptr_t obj)'),
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(intptr_t obj)'),
    DeleteDC: gdi32.func('bool __stdcall DeleteDC(intptr_t hdc)'),
    GetDIBits: gdi32.func('int __stdcall GetDIBits(intptr_t hdc, intptr_t bitmap, uint32 start, uint32 lines, _Out_ uint8_t* bits, SB_BITMAPINFOHEADER* info, uint32 usage)'),
    GlobalMemoryStatusEx: kernel32.func('bool __stdcall GlobalMemoryStatusEx(_Inout_ SB_MEMORYSTATUSEX* status)'),
    CreateToolhelp32Snapshot: kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)'),
    Process32FirstW: kernel32.func('bool __stdcall Process32FirstW(intptr_t snap, _Inout_ SB_PROCESSENTRY32W* entry)'),
    Process32NextW: kernel32.func('bool __stdcall Process32NextW(intptr_t snap, _Inout_ SB_PROCESSENTRY32W* entry)'),
    OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t handle)'),
    TerminateProcess: kernel32.func('bool __stdcall TerminateProcess(intptr_t process, uint32 code)'),
    K32GetProcessMemoryInfo: kernel32.func('bool __stdcall K32GetProcessMemoryInfo(intptr_t process, _Out_ SB_PMC_EX* counters, uint32 size)'),
    CreateJobObjectW: kernel32.func('intptr_t __stdcall CreateJobObjectW(void* attributes, const char16_t* name)'),
    SetInformationJobObject: kernel32.func('bool __stdcall SetInformationJobObject(intptr_t job, int infoClass, SB_JOB_EXTENDED* info, uint32 size)'),
    AssignProcessToJobObject: kernel32.func('bool __stdcall AssignProcessToJobObject(intptr_t job, intptr_t process)'),
    GetLastError: kernel32.func('uint32 __stdcall GetLastError()'),
  };

  return api;
}

export async function ready() {
  await load();
}

function w() {
  if (!api) throw new Error('win32 not loaded: await ready() first');
  return api;
}

/** Physical memory and commit, in bytes. */
export function memoryStatus() {
  const a = w();
  const status = { dwLength: a.koffi.sizeof(a.MEMORYSTATUSEX) };
  if (!a.GlobalMemoryStatusEx(status)) throw new Error(`GlobalMemoryStatusEx failed (${a.GetLastError()})`);

  return {
    load: status.dwMemoryLoad,
    totalPhys: status.ullTotalPhys,
    availPhys: status.ullAvailPhys,
    commitLimit: status.ullTotalPageFile,
    commitAvail: status.ullAvailPageFile,
  };
}

/** Every process: pid, parent pid, exe name. A snapshot, no PowerShell. */
export function processes() {
  const a = w();
  const snap = a.CreateToolhelp32Snapshot(0x2, 0);
  if (snap === -1 || snap === 0) throw new Error(`CreateToolhelp32Snapshot failed (${a.GetLastError()})`);

  const rows = [];

  try {
    const entry = { dwSize: a.koffi.sizeof(a.PROCESSENTRY32W) };
    let ok = a.Process32FirstW(snap, entry);

    while (ok) {
      rows.push({ pid: entry.th32ProcessID, ppid: entry.th32ParentProcessID, name: entry.szExeFile });
      ok = a.Process32NextW(snap, entry);
    }
  } finally {
    a.CloseHandle(snap);
  }

  return rows;
}

/** Committed private bytes and working set of one process, or null when it is gone. */
export function processMemory(pid) {
  const a = w();
  const handle = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!handle) return null;

  try {
    const counters = {};
    if (!a.K32GetProcessMemoryInfo(handle, counters, a.koffi.sizeof(a.PROCESS_MEMORY_COUNTERS_EX))) return null;
    return { commit: Number(counters.PrivateUsage), workingSet: Number(counters.WorkingSetSize) };
  } finally {
    a.CloseHandle(handle);
  }
}

export function terminate(pid) {
  const a = w();
  const handle = a.OpenProcess(PROCESS_TERMINATE, false, pid);
  if (!handle) return false;

  try {
    return a.TerminateProcess(handle, 1);
  } finally {
    a.CloseHandle(handle);
  }
}

/**
 * A job that caps each member's commit, runs them below normal priority and
 * kills them all when its last handle closes - so if the daemon dies, the bot
 * dies with it instead of running unguarded.
 */
export function createJob(commitCapBytes) {
  const a = w();
  const job = a.CreateJobObjectW(null, null);
  if (!job) throw new Error(`CreateJobObjectW failed (${a.GetLastError()})`);

  const info = {
    BasicLimitInformation: {
      LimitFlags: JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PRIORITY_CLASS,
      PriorityClass: BELOW_NORMAL_PRIORITY_CLASS,
    },
    ProcessMemoryLimit: commitCapBytes,
  };

  if (!a.SetInformationJobObject(job, JobObjectExtendedLimitInformation, info, a.koffi.sizeof(a.EXTENDED_LIMIT))) {
    const code = a.GetLastError();
    a.CloseHandle(job);
    throw new Error(`SetInformationJobObject failed (${code})`);
  }

  return job;
}

/** @returns {true | number} true, or the Win32 error code */
export function assignToJob(job, pid) {
  const a = w();
  const handle = a.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!handle) return a.GetLastError();

  try {
    return a.AssignProcessToJobObject(job, handle) ? true : a.GetLastError();
  } finally {
    a.CloseHandle(handle);
  }
}

export function closeHandle(handle) {
  if (handle) w().CloseHandle(handle);
}

/** Top-level windows owned by any of the given pids. */
export function windowsOf(pids) {
  const a = w();
  const wanted = new Set(pids);
  const found = [];

  const callback = a.koffi.register((hwnd) => {
    const pid = [0];
    a.GetWindowThreadProcessId(hwnd, pid);
    if (wanted.has(pid[0])) found.push({ hwnd, pid: pid[0] });
    return true;
  }, a.koffi.pointer(a.EnumWindowsProc));

  try {
    a.EnumWindows(callback, 0);
  } finally {
    a.koffi.unregister(callback);
  }

  return found.map((win) => ({ ...win, ...describe(win.hwnd) }));
}

export function describe(hwnd) {
  const a = w();
  const rect = {};
  a.GetWindowRect(hwnd, rect);

  const cls = Buffer.alloc(512);
  const title = Buffer.alloc(512);
  const clsLen = a.GetClassNameW(hwnd, cls, 256);
  const titleLen = a.GetWindowTextW(hwnd, title, 256);

  return {
    visible: a.IsWindowVisible(hwnd),
    minimized: a.IsIconic(hwnd),
    className: cls.toString('utf16le', 0, clsLen * 2),
    title: title.toString('utf16le', 0, titleLen * 2),
    left: rect.left,
    top: rect.top,
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
    exStyle: Number(a.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)),
  };
}

/** The rectangle spanning every monitor. */
export function virtualScreen() {
  const a = w();
  return {
    left: a.GetSystemMetrics(SM_XVIRTUALSCREEN),
    top: a.GetSystemMetrics(SM_YVIRTUALSCREEN),
    width: a.GetSystemMetrics(SM_CXVIRTUALSCREEN),
    height: a.GetSystemMetrics(SM_CYVIRTUALSCREEN),
  };
}

/**
 * Posted, not sent: a cross-process SetWindowPos otherwise waits for the
 * game's window thread, which is busy for seconds at a time while it loads.
 * Whether it took shows on the next describe().
 */
export function moveWindow(hwnd, x, y, { bottom = true } = {}) {
  const a = w();
  const flags = SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS | (bottom ? 0 : SWP_NOZORDER);
  return a.SetWindowPos(hwnd, bottom ? HWND_BOTTOM : 0, x, y, 0, 0, flags);
}

/**
 * Off the taskbar and out of Alt-Tab, and never activated by a click. The
 * taskbar only notices an extended-style change across a hide/show, and
 * SW_SHOWNA brings it back without activating it.
 */
export function makeToolWindow(hwnd) {
  const a = w();
  const ex = Number(a.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
  const wanted = (ex | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & ~WS_EX_APPWINDOW;
  if (wanted === ex) return false;

  const visible = a.IsWindowVisible(hwnd);
  if (visible) a.ShowWindowAsync(hwnd, SW_HIDE);
  a.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted);
  if (visible) a.ShowWindowAsync(hwnd, SW_SHOWNA);
  a.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_ASYNCWINDOWPOS | 0x0002);

  return true;
}

/**
 * For a window that will not stay off screen: fully transparent, and clicks
 * fall through to whatever is under it. PrintWindow still gets its frames.
 * (DWM cloaking would be cleaner, but DWM only lets a window's own process
 * cloak it: E_ACCESSDENIED from here.)
 */
export function fade(hwnd, on = true) {
  const a = w();
  const ex = Number(a.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
  const bits = WS_EX_LAYERED | WS_EX_TRANSPARENT;

  if (!on) {
    a.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex & ~bits);
    return true;
  }

  a.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | bits);
  return a.SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
}

/**
 * A hard cap on the job's share of all CPU threads. The game then submits
 * fewer frames, which caps its GPU use too, with no driver profile.
 */
export function limitJobCpu(job, percent) {
  const a = w();
  const info = Buffer.alloc(8);
  info.writeUInt32LE(JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, 0);
  info.writeUInt32LE(Math.max(1, Math.min(10_000, Math.round(percent * 100))), 4);
  return a.SetJobCpuRate(job, JobObjectCpuRateControlInformation, info, 8) ? true : a.GetLastError();
}

/**
 * The process's GPU scheduling class. Lowering it needs no privilege, and
 * the owner's game then wins every slice the two contend for.
 *
 * @returns {number} NTSTATUS, 0 on success
 */
export function setGpuPriority(pid, priority = GPU_PRIORITY.belowNormal) {
  const a = w();
  const handle = a.OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!handle) return -1;

  try {
    return a.D3DKMTSetProcessSchedulingPriorityClass(handle, priority);
  } finally {
    a.CloseHandle(handle);
  }
}

/** @returns {number | null} The read wants SET_INFORMATION too, or it is denied. */
export function gpuPriority(pid) {
  const a = w();
  const handle = a.OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_INFORMATION, false, pid);
  if (!handle) return null;

  try {
    const out = [0];
    return a.D3DKMTGetProcessSchedulingPriorityClass(handle, out) === 0 ? out[0] : null;
  } finally {
    a.CloseHandle(handle);
  }
}

export function foregroundWindow() {
  return w().GetForegroundWindow();
}

export function setForeground(hwnd) {
  return w().SetForegroundWindow(hwnd);
}

export function isWindow(hwnd) {
  return w().IsWindow(hwnd);
}

/**
 * The window's own pixels through PrintWindow with PW_RENDERFULLCONTENT, which
 * asks DWM for DirectX content too and works while the window is covered or
 * off every monitor. Top-down BGRA.
 */
export function captureWindow(hwnd) {
  const a = w();
  const rect = {};
  if (!a.GetWindowRect(hwnd, rect)) throw new Error('the window is gone');

  const width = rect.right - rect.left;
  const height = rect.bottom - rect.top;
  if (width <= 0 || height <= 0) throw new Error(`the window has no size (${width}x${height})`);

  const screen = a.GetDC(0);
  const memory = a.CreateCompatibleDC(screen);
  const bitmap = a.CreateCompatibleBitmap(screen, width, height);
  const previous = a.SelectObject(memory, bitmap);

  try {
    const printed = a.PrintWindow(hwnd, memory, PW_RENDERFULLCONTENT);
    const bits = Buffer.alloc(width * height * 4);
    const header = { biSize: a.koffi.sizeof(a.BITMAPINFOHEADER), biWidth: width, biHeight: -height, biPlanes: 1, biBitCount: 32, biCompression: 0 };
    const lines = a.GetDIBits(memory, bitmap, 0, height, bits, header, 0);

    return { width, height, bgra: bits, printed, lines };
  } finally {
    a.SelectObject(memory, previous);
    a.DeleteObject(bitmap);
    a.DeleteDC(memory);
    a.ReleaseDC(0, screen);
  }
}
