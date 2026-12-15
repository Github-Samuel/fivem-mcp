import zlib from 'node:zlib';
import { describe, it, expect } from 'vitest';

import { DEFAULT_LIMITS, canStart, killReason, resolveLimits, toSample } from '../src/sandbox/policy.js';
import { blackShare, encodePng, scaleBgra } from '../src/sandbox/png.js';

const s = (availGB, headroomGB) => ({ availGB, headroomGB });

describe('canStart', () => {
  it('starts with room to spare', () => {
    expect(canStart(s(8, 20))).toEqual({ ok: true });
  });

  it('refuses on low memory or low commit headroom, and says which', () => {
    expect(canStart(s(4.4, 20)).reason).toMatch(/4\.4 GB memory available/);
    expect(canStart(s(8, 17 - 4)).reason).toMatch(/commit headroom/);
  });
});

describe('killReason', () => {
  it('ignores a single dip', () => {
    expect(killReason([s(8, 20), s(1, 20), s(8, 20)])).toBeNull();
  });

  it('kills once available memory stays low for three samples', () => {
    expect(killReason([s(8, 20), s(2, 20), s(2.2, 20), s(1.9, 20)])).toMatch(/available memory/);
  });

  it('kills once commit headroom stays low for two samples', () => {
    expect(killReason([s(8, 20), s(8, 3), s(8, 3.5)])).toMatch(/commit headroom/);
  });

  it('needs a full window of samples before it decides', () => {
    expect(killReason([s(1, 1)])).toBeNull();
  });
});

describe('limits', () => {
  it('takes numeric overrides from the caller first, then the environment', () => {
    const limits = resolveLimits({ startAvailGB: 4 }, { FIVEM_SANDBOX_JOB_COMMIT_GB: '10', FIVEM_SANDBOX_START_AVAIL_GB: '9' });
    expect(limits.startAvailGB).toBe(4);
    expect(limits.jobCommitGB).toBe(10);
    expect(limits.killAvailGB).toBe(DEFAULT_LIMITS.killAvailGB);
  });

  it('ignores junk', () => {
    expect(resolveLimits({ startAvailGB: -1 }, { FIVEM_SANDBOX_KILL_AVAIL_GB: 'x' })).toEqual({ ...DEFAULT_LIMITS });
  });

  it('converts a raw memory status to GB', () => {
    const GB = 1024 ** 3;
    expect(toSample({ availPhys: 4 * GB, totalPhys: 32 * GB, commitLimit: 100 * GB, commitAvail: 10 * GB })).toEqual({
      availGB: 4,
      totalGB: 32,
      commitLimitGB: 100,
      headroomGB: 10,
    });
  });
});

describe('png', () => {
  const bgra = (w, h, [b, g, r]) => {
    const buf = Buffer.alloc(w * h * 4);
    for (let i = 0; i < buf.length; i += 4) buf.set([b, g, r, 255], i);
    return buf;
  };

  it('downscales by whole factors and swaps BGR to RGB', () => {
    const out = scaleBgra(bgra(8, 4, [10, 20, 30]), 8, 4, 4);
    expect([out.width, out.height]).toEqual([4, 2]);
    expect([...out.rgb.subarray(0, 3)]).toEqual([30, 20, 10]);
  });

  it('writes a PNG whose pixels decode back', () => {
    const png = encodePng(scaleBgra(bgra(3, 2, [1, 2, 3]), 3, 2));
    expect(png.subarray(1, 4).toString()).toBe('PNG');

    const idat = png.indexOf('IDAT');
    const length = png.readUInt32BE(idat - 4);
    const raw = zlib.inflateSync(png.subarray(idat + 4, idat + 4 + length));
    expect([...raw.subarray(0, 4)]).toEqual([0, 3, 2, 1]);
  });

  it('measures how much of a frame is black', () => {
    expect(blackShare(scaleBgra(bgra(2, 2, [0, 0, 0]), 2, 2))).toBe(1);
    expect(blackShare(scaleBgra(bgra(2, 2, [90, 90, 90]), 2, 2))).toBe(0);
  });
});
