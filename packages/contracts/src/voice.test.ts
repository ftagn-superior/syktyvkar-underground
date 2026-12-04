import { describe, expect, it } from 'vitest';
import { INTEREST_RADII } from './session';
import {
  assertVoiceRange,
  nextDelivery,
  nextVoiceVisibility,
  voiceGain,
  VOICE_RANGE,
} from './voice';

describe('voice range', () => {
  it('keeps the complete range inside the visibility entry radius', () => {
    assertVoiceRange();
    for (const change of [
      { full: -1 },
      { full: 25 },
      { audible: 31 },
      { enter: 35 },
      { leave: INTEREST_RADII.enter + 1 },
      { audible: NaN },
    ]) {
      expect(() => assertVoiceRange({ ...VOICE_RANGE, ...change })).toThrow();
    }
  });
  it('uses the quadratic amplitude curve, including its exact end points', () => {
    expect([0, 4, 10, 15, 25, 30, 35, Infinity, NaN].map((d) => voiceGain(d))).toEqual([
      1,
      1,
      (15 / 21) ** 2,
      (10 / 21) ** 2,
      0,
      0,
      0,
      0,
      0,
    ]);
  });
  it('uses inclusive entry and exit, and immediately revokes invisible pairs', () => {
    for (const initial of [true, false]) {
      let on = initial;
      for (const d of [35, 30.001, 33, 35]) expect((on = nextDelivery(on, d, true))).toBe(initial);
      expect(nextDelivery(on, 30, true)).toBe(true);
      expect(nextDelivery(true, 35.001, true)).toBe(false);
      expect(nextDelivery(true, 0, false)).toBe(false);
    }
  });
  it('checks 3D reachability on reproducible movement and teleports', () => {
    let seed = 95,
      visible = false,
      on = false;
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
    for (let i = 0; i < 2000; i++) {
      const span = i % 7 === 0 ? 1800 : 80;
      const dXZ = Math.hypot((random() - 0.5) * span, (random() - 0.5) * span);
      const d3D = Math.hypot(dXZ, random() * 45);
      visible = nextVoiceVisibility(visible, dXZ);
      on = nextDelivery(on, d3D, visible);
      expect(d3D).toBeGreaterThanOrEqual(dXZ);
      if (on) expect(visible && d3D <= 35).toBe(true);
    }
  });
});
