import { describe, it, expect, beforeEach } from 'vitest';

import { Controller, intersects, offscreenSpot, peekSpot } from '../src/sandbox/controller.js';

const GB = 1024 ** 3;
const SCREEN = { left: 0, top: 0, width: 5360, height: 1440 };

function fakeWorld() {
  const world = {
    mem: { availPhys: 12 * GB, totalPhys: 32 * GB, commitLimit: 90 * GB, commitAvail: 30 * GB },
    procs: [{ pid: 1, ppid: 0, name: 'explorer.exe' }],
    windows: [],
    foreground: 500,
    moves: [],
    styled: [],
    faded: [],
    assigned: [],
    gpuLowered: [],
    cpuCaps: [],
    focusCalls: [],
    terminated: [],
    immortal: new Set(),
    pinned: false,
  };

  const w = {
    memoryStatus: () => ({ load: 50, ...world.mem }),
    processes: () => world.procs,
    processMemory: () => ({ commit: 8 * GB, workingSet: 3 * GB }),
    windowsOf: (pids) => world.windows.filter((win) => pids.includes(win.pid)),
    virtualScreen: () => SCREEN,
    moveWindow: (hwnd, x, y) => {
      world.moves.push({ hwnd, x, y });
      if (!world.pinned) Object.assign(world.windows.find((v) => v.hwnd === hwnd), { left: x, top: y });
      return true;
    },
    makeToolWindow: (hwnd) => world.styled.push(hwnd),
    fade: (hwnd, on) => {
      world.faded.push([hwnd, on]);
      return true;
    },
    foregroundWindow: () => world.foreground,
    setForeground: (hwnd) => {
      world.focusCalls.push(hwnd);
      world.foreground = hwnd;
      return true;
    },
    isWindow: () => true,
    createJob: () => 77,
    limitJobCpu: (job, percent) => {
      world.cpuCaps.push(percent);
      return true;
    },
    setGpuPriority: (pid) => {
      world.gpuLowered.push(pid);
      return 0;
    },
    assignToJob: (job, pid) => {
      world.assigned.push(pid);
      return true;
    },
    closeHandle: () => {},
    terminate: (pid) => {
      world.terminated.push(pid);
      if (world.immortal.has(pid)) return false;
      world.procs = world.procs.filter((p) => p.pid !== pid);
      return true;
    },
  };

  const launcher = {
    launched: 0,
    killed: 0,
    startLauncher: async () => {
      launcher.launched += 1;
      world.procs.push({ pid: 100, ppid: 1, name: 'FiveM (1).exe' });
      return { exe: 'FiveM (1).exe', args: [] };
    },
    killGame: async () => {
      launcher.killed += 1;
      world.procs = world.procs.filter((p) => p.pid < 100);
      return { killed: [] };
    },
  };

  const shared = {
    locks: 0,
    unlocks: 0,
    lock: () => {
      shared.locks += 1;
      return { locked: ['gta5_settings.xml', 'fivem.cfg'], skipped: [] };
    },
    unlock: () => {
      shared.unlocks += 1;
      return { unlocked: ['gta5_settings.xml', 'fivem.cfg'], restored: [] };
    },
  };

  return { world, w, launcher, shared };
}

let clock;
let world;
let ctl;
let launcher;
let shared;

beforeEach(() => {
  clock = 1_000_000;
  const fake = fakeWorld();
  world = fake.world;
  launcher = fake.launcher;
  shared = fake.shared;
  ctl = new Controller({ w: fake.w, launcher, shared, sleep: async () => {}, now: () => clock });
});

const bootGame = () => {
  world.procs.push(
    { pid: 101, ppid: 100, name: 'FiveM_cl2_b3258_GTAProcess.exe' },
    { pid: 102, ppid: 101, name: 'FiveM_cl2_ChromeBrowser' },
    { pid: 103, ppid: 100, name: 'FiveM_cl2_ROSService' },
  );
  world.windows.push({ hwnd: 900, pid: 101, visible: true, className: 'grcWindow', title: 'FiveM', left: 752, top: 161, width: 1936, height: 1119 });
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('start', () => {
  it('refuses while the owner is short of memory, and launches nothing', async () => {
    world.mem.availPhys = 4 * GB;
    const result = await ctl.start({ server: '127.0.0.1:30120' });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/memory available/);
    expect(launcher.launched).toBe(0);
    expect(shared.locks).toBe(0);
  });

  it('launches once, locks the shared settings, caps the CPU, and refuses a second start', async () => {
    expect((await ctl.start({ server: '127.0.0.1:30120' })).ok).toBe(true);
    expect(ctl.phase).toBe('loading');
    expect(shared.locks).toBe(1);
    expect(world.cpuCaps).toEqual([15]);
    expect((await ctl.start({ server: '127.0.0.1:30120' })).reason).toMatch(/already/);
    expect(launcher.launched).toBe(1);
  });

  it('finds the new launcher root from a process snapshot, not the one already running', async () => {
    world.procs.push({ pid: 50, ppid: 1, name: 'FiveM (1).exe' });
    await ctl.start({ server: '127.0.0.1:30120' });
    ctl.tick();
    expect(ctl.launcherPid).toBe(100);
  });
});

describe('tick', () => {
  beforeEach(async () => {
    await ctl.start({ server: '127.0.0.1:30120' });
    bootGame();
  });

  it('moves the game window off every monitor and off the taskbar, once', () => {
    ctl.tick();
    expect(world.moves).toEqual([{ hwnd: 900, ...offscreenSpot(SCREEN) }]);
    expect(world.styled).toEqual([900]);
    expect(ctl.phase).toBe('running');

    ctl.tick();
    expect(world.moves).toHaveLength(1);
    expect(world.styled).toHaveLength(1);
  });

  it('moves it out again when the game puts it back on screen', () => {
    ctl.tick();
    Object.assign(world.windows[0], { left: 0, top: 0 });
    ctl.tick();
    expect(world.moves).toHaveLength(2);
    expect(world.faded).toEqual([]);
  });

  it('fades a window out when it will not stay off screen', () => {
    world.pinned = true;
    for (let i = 0; i < 5; i += 1) ctl.tick();
    expect(world.moves).toHaveLength(3);
    expect(world.faded).toEqual([[900, true]]);
    expect(ctl.status().window).toMatchObject({ faded: true, onScreen: true });
  });

  it('holds only the game and its browser in the job, and lowers only the game on the GPU', () => {
    ctl.tick();
    expect(world.assigned.sort()).toEqual([101, 102]);
    ctl.tick();
    expect(world.gpuLowered).toEqual([101]);
  });

  it('hands the foreground back when the bot takes it', () => {
    ctl.tick();
    world.foreground = 900;
    ctl.tick();
    expect(world.focusCalls).toEqual([500]);
    expect(ctl.focus).toMatchObject({ steals: 1, restored: 1 });
  });

  it('kills the bot when available memory stays low, and only the bot', async () => {
    ctl.tick();
    world.mem.availPhys = 2 * GB;
    for (let i = 0; i < 3; i += 1) {
      clock += 1000;
      ctl.tick();
    }
    await settle();
    expect(ctl.phase).toBe('idle');
    expect(ctl.lastExit.reason).toMatch(/guard: available memory/);
    expect(world.procs.map((p) => p.pid)).toEqual([1]);
    expect(launcher.killed).toBe(0);
    expect(shared.unlocks).toBe(1);
  });

  it('stops once however many ticks see the guard line while it is stopping', async () => {
    ctl.tick();
    world.mem.availPhys = 2 * GB;
    let kills = 0;
    const kill = ctl.kill.bind(ctl);
    ctl.kill = (reason) => {
      kills += 1;
      return kill(reason);
    };

    for (let i = 0; i < 20; i += 1) {
      clock += 1000;
      ctl.tick();
    }
    const direct = ctl.stop('by hand');
    await direct;
    expect(kills).toBe(1);
    expect(ctl.phase).toBe('idle');
  });

  it('falls back to the PowerShell kill only when a process survives TerminateProcess', async () => {
    ctl.tick();
    world.immortal.add(101);
    const result = await ctl.stop();
    expect(result.backstop).toBe(true);
    expect(launcher.killed).toBe(1);

    await ctl.start({ server: '127.0.0.1:30120' });
    bootGame();
    ctl.tick();
    world.immortal.clear();
    expect((await ctl.stop()).backstop).toBe(false);
    expect(launcher.killed).toBe(1);
  });

  it('notices when the client exits on its own, and unlocks the settings', () => {
    ctl.tick();
    world.procs = world.procs.filter((p) => p.pid < 100);
    clock += 30_000;
    for (let i = 0; i < 4; i += 1) ctl.tick();
    expect(ctl.phase).toBe('idle');
    expect(ctl.lastExit.reason).toMatch(/exited on its own/);
    expect(shared.unlocks).toBe(1);
  });

  it('peeks on the right edge and hides again', () => {
    ctl.tick();
    ctl.setPeek(true);
    const spot = peekSpot(SCREEN, world.windows[0]);
    expect([world.windows[0].left, world.windows[0].top]).toEqual([spot.x, spot.y]);
    expect(intersects(SCREEN, world.windows[0])).toBe(true);
    ctl.setPeek(false);
    ctl.tick();
    expect(intersects(SCREEN, world.windows[0])).toBe(false);
  });

  it('unfades a faded window to peek, and fades it again after', () => {
    world.pinned = true;
    for (let i = 0; i < 5; i += 1) ctl.tick();
    ctl.setPeek(true);
    expect(world.faded.at(-1)).toEqual([900, false]);
    ctl.setPeek(false);
    for (let i = 0; i < 5; i += 1) ctl.tick();
    expect(world.faded.at(-1)).toEqual([900, true]);
  });

  it('reports processes, window, throttles and memory', () => {
    ctl.tick();
    ctl.tick();
    const status = ctl.status();
    expect(status.phase).toBe('running');
    expect(status.window).toMatchObject({ className: 'grcWindow', onScreen: false, faded: false });
    expect(status.processes.map((p) => p.pid).sort()).toEqual([100, 101, 102, 103]);
    expect(status.processes.find((p) => p.pid === 101).inJob).toBe(true);
    expect(status).toMatchObject({ cpuCapPercent: 15, gpuPriority: { 101: 0 }, settingsLocked: ['gta5_settings.xml', 'fivem.cfg'] });
  });
});

describe('job cap', () => {
  it('shrinks the cap to what fits above the guard line, and refuses when that is too little', async () => {
    world.mem.commitAvail = 15 * GB;
    expect((await ctl.start({ server: 'x:1' })).ok).toBe(true);
    expect(ctl.status().jobCapGB).toBe(9);
    await ctl.stop();

    world.mem.commitAvail = 13 * GB;
    const refused = await ctl.start({ server: 'x:1', limits: { startHeadroomGB: 10 } });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/8 GB/);
  });
});
