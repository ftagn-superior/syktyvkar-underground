import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildingMovement } from '../helpers/building-movement.js';

/** S-152: на стыке корпуса и цоколя Куратова, 8 бегущего персонажа подбрасывало до 15 м. */
describe('движение у стен Куратова, 8', () => {
  let house: Awaited<ReturnType<typeof buildingMovement>>;
  beforeAll(async () => {
    house = await buildingMovement('osm-way-708086474');
  }, 60_000);
  afterAll(() => house.world.dispose());

  it('бег к средней двери NW не поднимает персонажа', () => {
    const start = { x: 1219.2359579022918, z: -455.48054961221686 };
    expect(house.climb(start, [0.5382854634688132, 0.842762576185111], true, 20)).toBeLessThan(0.2);
  });

  it('у пяти дверей и двух глухих стен персонаж остаётся на грунте шагом и бегом', () => {
    // Рёбра контура (0 — NW, 1 — NE, 2 — SE, 3 — SW) и доля длины от левого угла снаружи.
    const targets = [
      [1, 0.2925],
      [1, 0.735],
      [0, 0.235],
      [0, 0.41],
      [0, 0.62],
      [2, 0.5],
      [3, 0.5],
    ];
    const { outline } = house.recipe;
    const { x, z } = house.position;
    const lifted: string[] = [];
    for (const [edge, at] of targets) {
      const [px, pz] = outline[edge],
        [qx, qz] = outline[(edge + 1) % outline.length];
      const length = Math.hypot(qx - px, qz - pz);
      const d = [(qx - px) / length, (qz - pz) / length];
      for (const out of [2.85, 2.9, 2.95, 3, 3.05])
        for (const sprint of [true, false]) {
          const s = length * (1 - at);
          const start = { x: x + px + d[0] * s + d[1] * out, z: z + pz + d[1] * s - d[0] * out };
          const climb = house.climb(start, [-d[1], d[0]], sprint, sprint ? 20 : 60);
          if (climb > 0.2) lifted.push(`${edge}/${at} с ${out} м, бег ${sprint}: ${climb}`);
        }
    }
    expect(lifted).toEqual([]);
  });
});
