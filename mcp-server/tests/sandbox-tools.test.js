import { describe, it, expect } from 'vitest';

import { controlChunk, luaString } from '../src/tools/sandbox.js';

describe('sandbox control chunks', () => {
  it('holds a control every frame for the given time', () => {
    const chunk = controlChunk({ action: 'press', control: 38, ms: 250 });
    expect(chunk).toContain('local control, ms = 38, 250');
    expect(chunk).toContain('SetControlValueNextFrame(0, control, 1.000)');
  });

  it('never holds for less than a frame', () => {
    expect(controlChunk({ action: 'press', control: 22, ms: 1 })).toContain('= 22, 16');
  });

  it('walks on the navmesh', () => {
    expect(controlChunk({ action: 'walk', x: 1, y: 2.5, z: -3, speed: 2 })).toContain('TaskFollowNavMeshToCoord(ped, 1.00, 2.50, -3.00, 2.00');
  });

  it('passes command text through a long bracket that its own text cannot close', () => {
    expect(luaString('e "hi" ]]')).toBe('[=[e "hi" ]]]=]');
    expect(controlChunk({ action: 'command', command: '+openPhone' })).toBe('ExecuteCommand([[+openPhone]])\nreturn "ran the command"');
  });
});
