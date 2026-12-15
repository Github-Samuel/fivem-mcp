import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);

/**
 * Which GPU the bot's game process renders on, through the per-app preference
 * Windows keeps under HKCU (Settings > Display > Graphics). The bot has its own
 * exe per game build (`FiveM_cl2_b3258_GTAProcess.exe`), so this never touches
 * the owner's client. GTA renders on adapter 0, and the preference decides
 * which adapter that is for the process.
 *
 * The iGPU looks like the polite choice and is not: its "video memory" is
 * system RAM (the first run cost ~5 GB available), and the shared settings'
 * display mode is invalid on it, so GTA saves its defaults over the owner's.
 * The dGPU is the default; the job's CPU cap and a lowered GPU scheduling
 * class keep the bot from competing with the owner's game for it.
 */

const KEY = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';
const MODES = { default: '0', igpu: '1', dgpu: '2' };

export function subprocessDir(env = process.env) {
  return path.join(env.LOCALAPPDATA ?? '', 'FiveM', 'FiveM.app', 'data', 'cache', 'subprocess');
}

/** The bot's game exes, one per game build FiveM has fetched. */
export function botGameExes(dir = subprocessDir(), list = (d) => fs.readdirSync(d)) {
  try {
    return list(dir)
      .filter((name) => /^FiveM_cl2_b\d+_GTAProcess\.exe$/i.test(name))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export function preferenceValue(mode) {
  if (!(mode in MODES)) throw new Error(`unknown gpu mode ${mode}: use igpu, dgpu or default`);
  return `GpuPreference=${MODES[mode]};`;
}

/** @returns {Promise<{mode:string, exes:string[]}>} */
export async function setBotGpu(mode = 'dgpu', exes = botGameExes()) {
  const data = preferenceValue(mode);

  for (const exe of exes) {
    if (mode === 'default') {
      await run('reg', ['delete', KEY, '/v', exe, '/f'], { windowsHide: true }).catch(() => {});
    } else {
      await run('reg', ['add', KEY, '/v', exe, '/t', 'REG_SZ', '/d', data, '/f'], { windowsHide: true });
    }
  }

  return { mode, exes: exes.map((exe) => path.basename(exe)) };
}
