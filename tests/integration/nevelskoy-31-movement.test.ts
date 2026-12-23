import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildingMovement } from '../helpers/building-movement.js';

/** S-242: у северного входа 28-й Невельской Дивизии, 31 бегущего подбрасывало на 4 м. */
describe('движение у стен 28-й Невельской Дивизии, 31', () => {
  let house: Awaited<ReturnType<typeof buildingMovement>>;
  beforeAll(async () => {
    house = await buildingMovement('osm-way-117867292');
  }, 60_000);
  afterAll(() => house.world.dispose());

  it('бег с дороги к северному входу не поднимает персонажа', () => {
    const start = { x: -399.8425295410311, z: -1243.1175982369482 };
    const west = [-0.9896348939544304, 0.14360632530569015] as const;
    expect(house.climb(start, west, true, 43)).toBeLessThan(0.2);
  });

  it('у обоих входов и всех стен персонаж остаётся на грунте шагом и бегом', () => {
    const { outline } = house.recipe;
    const { x, z } = house.position;
    const lifted: string[] = [];
    outline.forEach(([px, pz]: [number, number], edge: number) => {
      const [qx, qz] = outline[(edge + 1) % outline.length];
      const length = Math.hypot(qx - px, qz - pz);
      const d = [(qx - px) / length, (qz - pz) / length];
      // Двери — в 1,6 м от внутренних углов крыльев (рёбра 1 и 5), остальные стены — посередине.
      const targets = edge === 1 ? [length - 1.6] : edge === 5 ? [1.6] : [length / 2];
      for (const s of targets)
        // У коротких уступов сдвиг упёрся бы капсулой в соседнюю стену.
        for (const side of length < 2 ? [0] : [-0.4, 0, 0.4])
          for (const sprint of [true, false]) {
            const at = s + side;
            const start = { x: x + px + d[0] * at + d[1] * 3, z: z + pz + d[1] * at - d[0] * 3 };
            const climb = house.climb(start, [-d[1], d[0]], sprint, sprint ? 20 : 60);
            if (climb > 0.2) lifted.push(`ребро ${edge}, сдвиг ${side}, бег ${sprint}: ${climb}`);
          }
    });
    expect(lifted).toEqual([]);
  });
});
