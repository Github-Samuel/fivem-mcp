/**
 * When the sandbox client may start, and when it has to die.
 *
 * The owner's game always wins: on 2026-10-10 a second client pushed memory
 * load to 98% and both clients froze, so the bot is killed well before that.
 * Available memory is what the game feels; commit headroom is what decides
 * whether the next allocation anywhere succeeds.
 */

const GB = 1024 ** 3;

export const DEFAULT_LIMITS = Object.freeze({
  startAvailGB: 6,
  startHeadroomGB: 14,
  killAvailGB: 2.5,
  killAvailSamples: 3,
  killHeadroomGB: 4,
  killHeadroomSamples: 2,
  jobCommitGB: 14,
  /** Share of all CPU threads the bot may use, as a hard cap: fewer frames also means less GPU. */
  botCpuPercent: 15,
});

/** One GlobalMemoryStatusEx reading in GB. */
export function toSample({ availPhys, totalPhys, commitLimit, commitAvail }) {
  return {
    availGB: Number(availPhys) / GB,
    totalGB: Number(totalPhys) / GB,
    commitLimitGB: Number(commitLimit) / GB,
    headroomGB: Number(commitAvail) / GB,
  };
}

/**
 * @param {{availGB:number, headroomGB:number}} sample
 * @returns {{ok:true} | {ok:false, reason:string}}
 */
export function canStart(sample, limits = DEFAULT_LIMITS) {
  if (sample.availGB < limits.startAvailGB) {
    return { ok: false, reason: `only ${sample.availGB.toFixed(1)} GB memory available, the sandbox needs ${limits.startAvailGB} GB` };
  }

  if (sample.headroomGB < limits.startHeadroomGB) {
    return { ok: false, reason: `only ${sample.headroomGB.toFixed(1)} GB commit headroom, the sandbox needs ${limits.startHeadroomGB} GB` };
  }

  return { ok: true };
}

/**
 * Decides on the newest samples, oldest first. One dip is ignored: the game
 * streaming a district in can briefly eat a gigabyte and give it back.
 *
 * @param {{availGB:number, headroomGB:number}[]} history
 * @returns {string | null} why the bot has to die, or null
 */
export function killReason(history, limits = DEFAULT_LIMITS) {
  const tail = (count) => history.slice(-count);

  const low = tail(limits.killAvailSamples);
  if (low.length === limits.killAvailSamples && low.every((s) => s.availGB < limits.killAvailGB)) {
    return `available memory stayed under ${limits.killAvailGB} GB (${low.at(-1).availGB.toFixed(1)} GB)`;
  }

  const tight = tail(limits.killHeadroomSamples);
  if (tight.length === limits.killHeadroomSamples && tight.every((s) => s.headroomGB < limits.killHeadroomGB)) {
    return `commit headroom fell under ${limits.killHeadroomGB} GB (${tight.at(-1).headroomGB.toFixed(1)} GB)`;
  }

  return null;
}

/** Limits with any numeric overrides from the caller or the environment applied. */
export function resolveLimits(overrides = {}, env = process.env) {
  const limits = { ...DEFAULT_LIMITS };

  for (const key of Object.keys(limits)) {
    const name = key.replace(/GB$/, 'Gb').replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    const fromEnv = env[`FIVEM_SANDBOX_${name}`];
    const value = overrides[key] ?? (fromEnv !== undefined ? Number(fromEnv) : undefined);
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) limits[key] = value;
  }

  return limits;
}
