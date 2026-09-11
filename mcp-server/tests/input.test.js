import { describe, it, expect } from 'vitest';

import { INPUT_SIZE, keyEvent, unicodeEvent, mouseEvent, resolveKey, textEvents } from '../src/input.js';

describe('Win32 INPUT encoding', () => {
  it('INPUT is 40 bytes on x64', () => {
    expect(INPUT_SIZE).toBe(40);
  });

  it('a key press is a scan-code event: type 1, vk, scan, KEYEVENTF_SCANCODE', () => {
    const buf = keyEvent({ vk: 0x77, scan: 0x42 }, { up: false });

    expect(buf.length).toBe(40);
    expect(buf.readUInt32LE(0)).toBe(1);
    expect(buf.readUInt16LE(8)).toBe(0x77);
    expect(buf.readUInt16LE(10)).toBe(0x42);
    expect(buf.readUInt32LE(12)).toBe(0x0008);
  });

  it('a key release sets KEYEVENTF_KEYUP, an extended key sets KEYEVENTF_EXTENDEDKEY', () => {
    expect(keyEvent({ vk: 0x26, scan: 0x48, extended: true }, { up: true }).readUInt32LE(12)).toBe(0x0008 | 0x0002 | 0x0001);
  });

  it('a unicode event carries the code unit in wScan with KEYEVENTF_UNICODE and no vk', () => {
    const buf = unicodeEvent('é'.charCodeAt(0), { up: false });

    expect(buf.readUInt16LE(8)).toBe(0);
    expect(buf.readUInt16LE(10)).toBe(0xe9);
    expect(buf.readUInt32LE(12)).toBe(0x0004);
  });

  it('a mouse event is type 0 with dx, dy, mouseData and flags', () => {
    const buf = mouseEvent({ dx: -5, dy: 7, data: 120, flags: 0x0800 });

    expect(buf.readUInt32LE(0)).toBe(0);
    expect(buf.readInt32LE(8)).toBe(-5);
    expect(buf.readInt32LE(12)).toBe(7);
    expect(buf.readUInt32LE(16)).toBe(120);
    expect(buf.readUInt32LE(20)).toBe(0x0800);
  });

  it('resolves key names case-insensitively, including letters, digits and aliases', () => {
    expect(resolveKey('F8')).toEqual({ vk: 0x77, scan: 0x42 });
    expect(resolveKey('a')).toEqual({ vk: 0x41, scan: 0x1e });
    expect(resolveKey('7')).toEqual({ vk: 0x37, scan: 0x08 });
    expect(resolveKey('esc')).toEqual(resolveKey('escape'));
    expect(resolveKey('ctrl')).toEqual(resolveKey('control'));
    expect(resolveKey('up')).toMatchObject({ extended: true });
    expect(resolveKey('nope')).toBeNull();
  });

  it('text becomes a down/up unicode pair per UTF-16 code unit', () => {
    const events = textEvents('ab');

    expect(events.length).toBe(4);
    expect(events[0].readUInt16LE(10)).toBe(0x61);
    expect(events[1].readUInt32LE(12)).toBe(0x0004 | 0x0002);
    expect(events[2].readUInt16LE(10)).toBe(0x62);
  });
});
