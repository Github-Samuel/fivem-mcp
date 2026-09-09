import { describe, it, expect } from 'vitest';

import { planInput } from '../src/desktop.js';

const window = { handle: 1, left: 100, top: 50, width: 800, height: 600 };

describe('planInput', () => {
  it('orders focus, cursor, click, keys, text, scroll and restore', () => {
    const plan = planInput(
      { click: { x: 10, y: 20 }, keys: ['escape'], text: 'hi', scroll: -2, restoreFocus: true },
      window,
    );

    expect(plan.map((step) => step.kind)).toEqual(['focus', 'cursor', 'click', 'press', 'text', 'scroll', 'restore']);
  });

  it('converts window-relative click coordinates to screen coordinates', () => {
    const [, cursor] = planInput({ click: { x: 10, y: 20 } }, window);

    expect(cursor).toEqual({ kind: 'cursor', x: 110, y: 70 });
  });

  it('holds and releases keys, and moveBy is a relative mouse move', () => {
    const plan = planInput({ hold: ['w'], moveBy: { dx: 30, dy: 0 }, release: ['w'], focus: false }, window);

    expect(plan).toEqual([
      { kind: 'hold', key: 'w' },
      { kind: 'moveBy', dx: 30, dy: 0 },
      { kind: 'release', key: 'w' },
    ]);
  });

  it('release "all" becomes a single release-all step', () => {
    expect(planInput({ release: 'all', focus: false }, window)).toEqual([{ kind: 'releaseAll' }]);
  });

  it('rejects an unknown key before anything is sent', () => {
    expect(() => planInput({ keys: ['bogus'], focus: false }, window)).toThrow(/Unknown key/);
  });

  it('an empty request is an error, not a silent no-op', () => {
    expect(() => planInput({ focus: false }, window)).toThrow(/Nothing to send/);
  });
});
