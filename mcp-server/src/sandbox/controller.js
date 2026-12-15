import { LAUNCHER_NAME } from '../launcher.js';
import { canStart, killReason, resolveLimits, toSample } from './policy.js';

/**
 * Everything the daemon does to the bot, with Windows and the launcher
 * injected so it runs against fakes in tests.
 *
 * The bot is the `-cl2` instance: its launcher root, everything under it, and
 * any process named `FiveM_cl2_*`. Every tick it is hidden again, kept out of
 * the foreground, held in the job, and killed when the owner's game needs the
 * memory.
 */

const GB = 1024 ** 3;
const BOT_NAME = /^FiveM_cl2_/i;
/** Only the heavy processes go in the job; the ROS helpers are left alone. */
const JOB_NAME = /^FiveM_cl2_(b\d+_GTAProcess|ChromeBrowser)/i;
const GAME_NAME = /^FiveM_cl2_b\d+_GTAProcess/i;
const GAME_CLASS = 'grcWindow';
const OFFSCREEN_GAP = 64;
const LAUNCH_GRACE_MS = 20_000;
/** How long after start a new plain FiveM process is taken for the bot's launcher root. */
const ROOT_WINDOW_MS = 30_000;
const GONE_TICKS = 4;
const MIN_JOB_GB = 8;
/** Kept free between the bot cap and the guard line, for everything else that allocates meanwhile. */
const CAP_MARGIN_GB = 2;
/** Ticks a window may be found back on screen after being moved before it is faded instead. */
const MOVE_MISSES = 3;
const STOP_WAIT_MS = 5_000;
const GPU_BELOW_NORMAL = 1;

export const PHASES = Object.freeze(['idle', 'launching', 'loading', 'running', 'stopping']);

export class Controller {
  /**
   * @param {object} deps
   * @param {typeof import('./win32.js')} deps.w
   * @param {{startLauncher: Function, killGame: Function}} deps.launcher
   * @param {(mode: string) => Promise<object>} [deps.setGpu]
   * @param {{lock: () => object, unlock: () => object}} [deps.shared] the owner's settings files
   * @param {(ms: number) => Promise<void>} [deps.sleep]
   * @param {() => number} [deps.now]
   * @param {(line: string) => void} [deps.log]
   */
  constructor({ w, launcher, setGpu = async () => ({}), shared = null, sleep = defaultSleep, now = Date.now, log = () => {} }) {
    this.w = w;
    this.launcher = launcher;
    this.setGpu = setGpu;
    this.shared = shared;
    this.sleep = sleep;
    this.now = now;
    this.log = log;
    this.limits = resolveLimits();
    this.history = [];
    this.lastSampleAt = 0;
    this.stopping = null;
    this.reset();
    this.lastExit = null;
  }

  reset() {
    this.phase = 'idle';
    this.server = null;
    this.startedAt = null;
    this.launcherPid = null;
    this.launchBefore = null;
    this.pids = [];
    this.windows = [];
    this.styled = new Set();
    this.hiding = new Map();
    this.peeking = false;
    this.focus = { steals: 0, restored: 0, lastAt: null };
    this.lastOther = null;
    this.goneTicks = 0;
    this.assigned = new Set();
    this.jobFailures = {};
    this.gpuLowered = new Map();
    this.gpu = null;
    this.cpuCap = null;
    this.locked = [];
    this.warnings = [];
    if (this.job) this.w.closeHandle(this.job);
    this.job = null;
    this.jobCapGB = null;
  }

  get alive() {
    return this.phase !== 'idle';
  }

  /** How often tick() wants to run: fast while windows can still appear. */
  get interval() {
    if (this.phase === 'launching' || this.phase === 'loading') return 50;
    if (this.phase === 'running' && this.now() - this.startedAt < 120_000) return 100;
    return this.alive ? 250 : 1000;
  }

  sample() {
    const sample = toSample(this.w.memoryStatus());
    const now = this.now();

    if (now - this.lastSampleAt >= 1000) {
      this.history.push(sample);
      if (this.history.length > 30) this.history.shift();
      this.lastSampleAt = now;
    }

    return sample;
  }

  async start({ server, gpu = 'dgpu', limits = {} } = {}) {
    if (this.alive) return { ok: false, reason: `the sandbox is already ${this.phase}`, status: this.status() };
    if (!server) return { ok: false, reason: 'no server to connect to (host:port)' };

    this.limits = resolveLimits(limits);
    const sample = this.sample();
    const verdict = canStart(sample, this.limits);
    if (!verdict.ok) return { ok: false, reason: verdict.reason, status: this.status() };

    const capGB = jobCap(sample, this.limits);
    if (capGB < MIN_JOB_GB) {
      return { ok: false, reason: `only ${capGB.toFixed(1)} GB could be given to the bot without crossing the guard line; it needs ${MIN_JOB_GB} GB`, status: this.status() };
    }

    const adopted = this.botTree();
    if (adopted.length) {
      this.log(`adopting a bot that was already running: ${adopted.map((p) => p.pid).join(', ')}`);
    }

    this.reset();
    this.phase = 'launching';
    this.server = server;
    this.startedAt = this.now();

    try {
      if (this.shared) {
        const { locked, skipped } = this.shared.lock();
        this.locked = locked;
        if (skipped.length) this.warn(`not found, so not locked: ${skipped.join(', ')}`);
      }

      this.gpu = await this.setGpu(gpu);
      this.jobCapGB = capGB;
      this.job = this.w.createJob(Math.round(capGB * GB));

      const capped = this.w.limitJobCpu(this.job, this.limits.botCpuPercent);
      this.cpuCap = capped === true ? this.limits.botCpuPercent : null;
      if (capped !== true) this.warn(`the CPU cap was refused (${capped}); the bot runs uncapped`);

      if (!adopted.length) {
        this.launchBefore = new Set(this.w.processes().map((p) => p.pid));
        await this.launcher.startLauncher({ server, instance: 'bot' });
      }

      this.phase = 'loading';
      this.log(`launched for ${server} on ${gpu}, cap ${capGB.toFixed(1)} GB, cpu ${this.cpuCap ?? 'uncapped'}%`);
      return { ok: true, status: this.status() };
    } catch (error) {
      this.log(`start failed: ${error.message}`);
      await this.stop(`start failed: ${error.message}`);
      return { ok: false, reason: error.message };
    }
  }

  /** One stop at a time: callers that arrive while one runs get the same result. */
  stop(reason = 'stopped') {
    if (this.phase === 'idle') return Promise.resolve({ ok: true, stopped: false });
    this.stopping ??= this.kill(reason).finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  /**
   * TerminateProcess on the whole tree, root first so nothing gets respawned.
   * The PowerShell kill only runs when something survived that, because it
   * costs seconds and memory exactly when the PC is short of both.
   */
  async kill(reason) {
    this.phase = 'stopping';
    let terminated = 0;
    let backstop = false;

    for (const { pid } of this.botTree()) if (this.w.terminate(pid)) terminated += 1;

    let left = this.botTree();
    for (let wait = 0; left.length && wait < STOP_WAIT_MS; wait += 250) {
      await this.sleep(250);
      for (const { pid } of left) this.w.terminate(pid);
      left = this.botTree();
    }

    if (left.length) {
      backstop = true;
      try {
        await this.launcher.killGame('bot');
      } catch (error) {
        this.log(`killGame failed: ${error.message}`);
      }
    }

    this.exit(reason);
    return { ok: true, stopped: true, terminated, backstop };
  }

  /** Every way back to idle comes through here, so the owner's settings are always unlocked. */
  exit(reason) {
    this.lastExit = { at: new Date(this.now()).toISOString(), reason, uptimeS: Math.round((this.now() - this.startedAt) / 1000) };
    this.log(`stopped: ${reason}`);

    if (this.shared) {
      try {
        const { restored } = this.shared.unlock();
        if (restored.length) {
          this.lastExit.restored = restored;
          this.log(`the bot changed ${restored.join(', ')} despite the lock; put back`);
        }
      } catch (error) {
        this.log(`unlocking the shared settings failed: ${error.message}`);
      }
    }

    this.reset();
  }

  /** The launcher root, every process under it, and anything named FiveM_cl2_*. */
  botTree() {
    const procs = this.w.processes();
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const children = new Map();

    for (const p of procs) {
      if (!children.has(p.ppid)) children.set(p.ppid, []);
      children.get(p.ppid).push(p);
    }

    if (!this.launcherPid && this.launchBefore && this.now() - this.startedAt < ROOT_WINDOW_MS) {
      const root = procs.find((p) => !this.launchBefore.has(p.pid) && LAUNCHER_NAME.test(p.name.replace(/\.exe$/i, '')));
      if (root) {
        this.launcherPid = root.pid;
        this.log(`launcher root is ${root.name} (${root.pid})`);
      }
    }

    const tree = new Map();
    const queue = [];

    if (this.launcherPid && byPid.has(this.launcherPid)) queue.push(byPid.get(this.launcherPid));
    for (const p of procs) if (BOT_NAME.test(p.name)) queue.push(p);

    while (queue.length) {
      const p = queue.shift();
      if (tree.has(p.pid)) continue;
      tree.set(p.pid, p);
      for (const child of children.get(p.pid) ?? []) queue.push(child);
    }

    return [...tree.values()];
  }

  /** One pass of hide, focus, job and memory. Never throws. */
  tick() {
    try {
      this.sample();
      if (!this.alive || this.phase === 'stopping') return;

      const reason = killReason(this.history, this.limits);
      if (reason) {
        this.stop(`guard: ${reason}`).catch((error) => this.warn(`guard stop: ${error.message}`));
        return;
      }

      const tree = this.botTree();
      this.pids = tree;

      if (!tree.length) {
        if (this.phase !== 'launching' && this.now() - this.startedAt > LAUNCH_GRACE_MS && ++this.goneTicks >= GONE_TICKS) {
          this.exit('the client exited on its own');
        }
        return;
      }

      this.goneTicks = 0;
      this.holdInJob(tree);
      this.windows = this.w.windowsOf(tree.map((p) => p.pid));
      this.hide(this.windows);
      this.guardFocus(this.windows);

      if (this.phase === 'loading' && this.windows.some((win) => win.className === GAME_CLASS)) {
        this.phase = 'running';
        this.log('game window up');
      }
    } catch (error) {
      this.warn(`tick: ${error.message}`);
    }
  }

  holdInJob(tree) {
    if (!this.job) return;

    for (const p of tree) {
      if (GAME_NAME.test(p.name) && !this.gpuLowered.has(p.pid)) {
        const status = this.w.setGpuPriority(p.pid, GPU_BELOW_NORMAL);
        this.gpuLowered.set(p.pid, status);
        this.log(`gpu priority of ${p.name} (${p.pid}) lowered: status ${status}`);
      }

      if (!JOB_NAME.test(p.name) || this.assigned.has(p.pid) || (this.jobFailures[p.pid]?.tries ?? 0) >= 3) continue;

      const result = this.w.assignToJob(this.job, p.pid);
      if (result === true) {
        this.assigned.add(p.pid);
        this.log(`job: holding ${p.name} (${p.pid})`);
      } else {
        const failure = (this.jobFailures[p.pid] ??= { name: p.name, tries: 0, code: result });
        failure.tries += 1;
        failure.code = result;
      }
    }
  }

  /**
   * Visible windows go off every monitor, or to the right edge while peeking.
   * A window the game keeps putting back on screen is faded out instead: it
   * stays where it is, invisible and click-through.
   */
  hide(windows) {
    const screen = this.w.virtualScreen();

    for (const win of windows) {
      if (!win.visible) continue;

      if (!this.styled.has(win.hwnd)) {
        this.w.makeToolWindow(win.hwnd);
        this.styled.add(win.hwnd);
      }

      const state = this.hiding.get(win.hwnd) ?? { moves: 0, misses: 0, faded: false, failed: 0 };
      this.hiding.set(win.hwnd, state);

      if (this.peeking) {
        if (state.faded) {
          this.w.fade(win.hwnd, false);
          state.faded = false;
        }
        const spot = peekSpot(screen, win);
        if (win.left !== spot.x || win.top !== spot.y) this.w.moveWindow(win.hwnd, spot.x, spot.y, { bottom: false });
        continue;
      }

      if (state.faded || !intersects(screen, win)) {
        state.misses = 0;
        continue;
      }

      if (state.moves > 0) state.misses += 1;

      if (state.misses >= MOVE_MISSES) {
        state.faded = this.w.fade(win.hwnd, true) === true;
        this.log(`${win.className} ${win.width}x${win.height} would not stay off screen (${state.moves} moves): ${state.faded ? 'faded out instead' : 'fading failed too'}`);
        if (!state.faded) this.warn(`a bot window is on screen and could be neither moved nor faded (${win.className})`);
        continue;
      }

      const spot = offscreenSpot(screen);
      if (this.w.moveWindow(win.hwnd, spot.x, spot.y, { bottom: true })) {
        if (state.moves === 0) this.log(`hid ${win.className || 'window'} ${win.width}x${win.height} from ${win.left},${win.top}`);
        state.moves += 1;
      } else {
        state.failed += 1;
      }
    }
  }

  guardFocus(windows) {
    const foreground = this.w.foregroundWindow();
    if (!foreground) return;

    if (windows.some((win) => win.hwnd === foreground)) {
      this.focus.steals += 1;
      this.focus.lastAt = new Date(this.now()).toISOString();

      if (this.lastOther && this.w.isWindow(this.lastOther) && this.w.setForeground(this.lastOther)) {
        this.focus.restored += 1;
      } else {
        this.warn('a bot window took the foreground and focus could not be handed back');
      }
    } else {
      this.lastOther = foreground;
    }
  }

  setPeek(on) {
    this.peeking = Boolean(on);
    if (this.alive) {
      if (!this.peeking) for (const state of this.hiding.values()) Object.assign(state, { moves: 0, misses: 0 });
      this.hide(this.windows);
    }
    return { peeking: this.peeking };
  }

  gameWindow() {
    return this.windows
      .filter((win) => win.className === GAME_CLASS || win.visible)
      .sort((a, b) => (b.className === GAME_CLASS) - (a.className === GAME_CLASS) || b.width * b.height - a.width * a.height)[0] ?? null;
  }

  warn(message) {
    if (this.warnings.at(-1) === message) return;
    this.warnings.push(message);
    if (this.warnings.length > 10) this.warnings.shift();
    this.log(`warning: ${message}`);
  }

  status() {
    const latest = this.history.at(-1) ?? null;
    const game = this.gameWindow();
    const screen = game ? this.w.virtualScreen() : null;
    const hiding = game && this.hiding.get(game.hwnd);

    return {
      phase: this.phase,
      server: this.server,
      uptimeS: this.startedAt ? Math.round((this.now() - this.startedAt) / 1000) : 0,
      launcherPid: this.launcherPid,
      processes: this.pids.map((p) => {
        const mem = this.w.processMemory(p.pid);
        return { pid: p.pid, name: p.name, commitGB: mem && round(mem.commit / GB), workingSetGB: mem && round(mem.workingSet / GB), inJob: this.assigned.has(p.pid) };
      }),
      window: game && {
        hwnd: game.hwnd,
        className: game.className,
        title: game.title,
        width: game.width,
        height: game.height,
        onScreen: intersects(screen, game),
        faded: Boolean(hiding?.faded),
        moves: hiding?.moves ?? 0,
      },
      peeking: this.peeking,
      focus: this.focus,
      memory: latest && { availGB: round(latest.availGB), headroomGB: round(latest.headroomGB) },
      limits: this.limits,
      gpu: this.gpu,
      gpuPriority: Object.fromEntries(this.gpuLowered),
      cpuCapPercent: this.cpuCap,
      jobCapGB: this.jobCapGB,
      jobFailures: this.jobFailures,
      settingsLocked: this.locked,
      warnings: this.warnings,
      lastExit: this.lastExit,
    };
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(value) {
  return Math.round(value * 100) / 100;
}

/** The most the bot may commit: the configured cap, or less when the PC is short. */
export function jobCap(sample, limits) {
  return Math.min(limits.jobCommitGB, sample.headroomGB - limits.killHeadroomGB - CAP_MARGIN_GB);
}

export function intersects(screen, win) {
  return win.left < screen.left + screen.width && win.left + win.width > screen.left && win.top < screen.top + screen.height && win.top + win.height > screen.top;
}

export function offscreenSpot(screen) {
  return { x: screen.left + screen.width + OFFSCREEN_GAP, y: screen.top };
}

export function peekSpot(screen, win) {
  return { x: screen.left + screen.width - win.width, y: screen.top };
}
