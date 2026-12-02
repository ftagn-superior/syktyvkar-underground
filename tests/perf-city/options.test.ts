import { describe, expect, it } from 'vitest';
import { parseResourceDelay, readOptions } from './options.js';

describe('S-68 perf-city options', () => {
  it('accepts both turn routes and preserves the default movement route', async () => {
    const read = (route?: string, extra: string[] = []) =>
      readOptions(['--layout', 'layout.json', ...(route ? ['--route', route] : []), ...extra], {});
    const [fp, z1, legacy] = await Promise.all([
      read('tests/perf-city/route-s68-fp-turn.json'),
      read('tests/perf-city/route-s68-z1-qturn.json', ['--refresh-hz', '48']),
      read(),
    ]);
    expect(fp?.route).toMatchObject({
      camera: 'first-person',
      segments: expect.arrayContaining([
        { name: 'turn1', holdMs: 500, look: { yawDeg: -180 } },
        { name: 'turn2', holdMs: 500, look: { yawDeg: -180 } },
      ]),
    });
    expect(z1?.route).toMatchObject({
      url: { initialZoom: 1 },
      segments: expect.arrayContaining([
        { name: 'turn1', holdMs: 4000, keys: ['KeyQ'], orbitDeg: 360 },
      ]),
    });
    expect(z1?.refreshHz).toBe(48);
    expect(legacy?.route.segments[0].keys).toContain('ShiftLeft');
    expect(legacy?.refreshHz).toBe(60);
    await expect(read(undefined, ['--refresh-hz', '57'])).rejects.toThrow('48');
  });

  it('requires an explicit resource glob and bounded delay', () => {
    expect(parseResourceDelay('**/assets/**/model.glb=3000')).toEqual({
      glob: '**/assets/**/model.glb',
      ms: 3000,
    });
    expect(() => parseResourceDelay('=3000')).toThrow();
    expect(() => parseResourceDelay('**=999999')).toThrow();
  });
});
