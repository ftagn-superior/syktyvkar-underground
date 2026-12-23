import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Vec3 } from '../../packages/contracts/src/index.js';
import { buildingMovement } from '../helpers/building-movement.js';

type Direction = readonly [number, number];

describe('движение у стены Кирова, 38/2', () => {
  /** S-154: на стыке корпуса и цоколя бегущего персонажа подбрасывало до 11,6 м. */
  it('бег в стену не поднимает персонажа', async () => {
    const house = await buildingMovement('osm-way-1299355382');
    try {
      const start = { x: 1258.1512350961116, z: -777.5625801224946 };
      const direction = [0.9079216346294874, -0.4191399591684377] as const;
      expect(house.climb(start, direction, true, 20)).toBeLessThan(0.2);
    } finally {
      house.world.dispose();
    }
  }, 60_000);
});

/** S-154: разбег по маршу поднимал персонажа на 1,6 м над площадкой, сквозь навес. */
describe('крыльцо SW2 детсада, Интернациональная, 169', () => {
  let house: Awaited<ReturnType<typeof buildingMovement>>;
  let floor: number;
  /** Точка в осях крыльца: `along` — вдоль фасада от середины, `out` — вынос от стены. */
  let at: (along: number, out: number) => { x: number; z: number };
  let local: (point: { x: number; z: number }) => { along: number; out: number };
  let up: Direction, down: Direction, side: Direction;
  beforeAll(async () => {
    house = await buildingMovement('osm-way-56396223');
    floor = house.position.y + house.recipe.socle;
    const [px, pz] = [5, 6.27],
      [qx, qz] = [-7.45, -3.89];
    const length = Math.hypot(qx - px, qz - pz);
    side = [(qx - px) / length, (qz - pz) / length];
    down = [side[1], -side[0]];
    up = [-down[0], -down[1]];
    const x0 = house.position.x + (px + qx) / 2,
      z0 = house.position.z + (pz + qz) / 2;
    at = (along, out) => ({
      x: x0 + side[0] * along + down[0] * out,
      z: z0 + side[1] * along + down[1] * out,
    });
    local = ({ x, z }) => ({
      along: (x - x0) * side[0] + (z - z0) * side[1],
      out: (x - x0) * down[0] + (z - z0) * down[1],
    });
  }, 60_000);
  afterAll(() => house.world.dispose());

  /** Наибольшая высота стоп над полом и последнее положение. */
  const ascend = (start: { x: number; z: number }, direction: Direction, sprint: boolean) => {
    let highest = -Infinity,
      last!: Vec3;
    house.run(start, direction, sprint, sprint ? 42 : 130, (feet) => {
      highest = Math.max(highest, feet.y - floor);
      last = feet;
    });
    return { highest, height: last.y - floor, ...local(last) };
  };

  it('разбег из точек отчёта заканчивается на площадке у двери', () => {
    const direction = [0.63225, -0.77476] as const;
    for (let step = -12; step < 12; step++) {
      const start = {
        x: 1143.755736 + direction[0] * step * 0.02,
        z: -136.62479 + direction[1] * step * 0.02,
      };
      const end = ascend(start, direction, true);
      expect(end.highest).toBeLessThan(0.2);
      expect(end.out).toBeCloseTo(1.05 + 0.35, 0);
      expect(Math.abs(end.height)).toBeLessThan(0.05);
    }
    const diagonal = { x: 1145.472052, z: -135.327423 };
    const end = ascend(diagonal, [0.3338456963, -0.9426277373], true);
    expect(end.highest).toBeLessThan(0.2);
    expect(Math.abs(end.height)).toBeLessThan(0.05);
  });

  it('подъём и спуск по всей ширине идут без взлёта шагом и бегом', () => {
    for (const sprint of [true, false])
      for (const along of [-1.4, -0.7, 0, 0.7, 1.4]) {
        const end = ascend(at(along, 7.5), up, sprint);
        expect(end.highest).toBeLessThan(0.2);
        expect(end.out).toBeLessThan(1.6);
        const { world } = house;
        const landing = world.getPlayerSpawnPosition({ ...at(along, 1.75), y: floor });
        expect(world.addPlayerAtPosition('p', landing)).toBeDefined();
        world.setInput('p', { moveX: down[0], moveZ: down[1], sprint });
        for (let tick = 0; tick < (sprint ? 20 : 70); tick++) {
          world.step();
          // Персонаж не отрывается от марша на переломе.
          if (tick > 3) expect(world.getPlayerState('p')!.grounded).toBe(true);
        }
        world.removePlayer('p');
      }
  });

  /**
   * Наибольшая высота стоп над поверхностью прямо под ними (грунт, площадка или марш) и самый
   * долгий отрезок без опоры: относительно площадки взлёт у низкого бока марша не виден.
   */
  const lift = (start: { x: number; z: number }, direction: Direction, ticks: number) => {
    const { stairs, depth, width } = house.recipe.details.porch;
    const crest = depth * 0.75 + stairs.landing;
    let highest = -Infinity,
      airborne = 0,
      longest = 0;
    house.run(start, direction, true, ticks, (feet) => {
      const { along, out } = local(feet);
      const step = floor - Math.max(0, out - crest) * (stairs.rise / stairs.run);
      const terrain = house.ground(feet.x, feet.z);
      const surface = Math.abs(along) <= width / 2 ? Math.max(terrain, step) : terrain;
      highest = Math.max(highest, feet.y - surface);
      airborne = house.world.getPlayerState('p')!.grounded ? 0 : airborne + 1;
      longest = Math.max(longest, airborne);
    });
    return { highest, longest };
  };

  it('спринт в бок крыльца не отрывает персонажа от местной поверхности', () => {
    // Точки проверки S-132: было 0,602 м и 21 такт без опоры, 0,513 м и 19 тактов.
    for (const [start, direction] of [
      [{ x: 1149.858286736, z: -135.878281301 }, [-0.833827421, -0.552025209]],
      [{ x: 1149.791949793, z: -135.480664136 }, [-0.7747607333, -0.6322545422]],
    ] as const) {
      const { highest, longest } = lift(start, direction, 27);
      expect(highest).toBeLessThan(0.2);
      expect(longest).toBeLessThan(10);
    }
    // Оба бока от стены до конца марша, прямо и наискось.
    for (const from of [-1, 1])
      for (let out = 0.6; out < 6; out += 0.3)
        for (const angle of [-40, -20, 0, 20, 40]) {
          const across = -from * Math.cos((angle * Math.PI) / 180),
            outward = Math.sin((angle * Math.PI) / 180);
          const start = at(from * 2.7 - across * 2.5, out - outward * 2.5);
          // Старт вплотную к стене дома занят.
          if (out - outward * 2.5 < 0.6) continue;
          const direction = [
            side[0] * across + down[0] * outward,
            side[1] * across + down[1] * outward,
          ] as const;
          const { highest, longest } = lift(start, direction, 27);
          expect(highest).toBeLessThan(0.2);
          expect(longest).toBeLessThan(12);
        }
  }, 60_000);

  it('перила удерживают персонажа на марше и не подбрасывают его', () => {
    for (const from of [-1, 1])
      for (const turn of [0.3, 0.6, 1]) {
        const length = Math.hypot(turn, 1);
        const direction = [
          (up[0] + from * turn * side[0]) / length,
          (up[1] + from * turn * side[1]) / length,
        ] as const;
        let widest = 0;
        house.run(at(0, 7), direction, true, 42, (feet) => {
          const { along, out } = local(feet);
          if (out < 5) widest = Math.max(widest, Math.abs(along));
        });
        expect(widest).toBeLessThan(2.7 - 0.35);
        expect(lift(at(0, 7), direction, 42).highest).toBeLessThan(0.2);
      }
  });

  it('навес, стойки, перила и ступени твёрдые, площадка и подход свободны', () => {
    const { world, ground } = house;
    const check = (point: { x: number; z: number }, feet: number) =>
      world.checkPlayerSpawnPosition({ ...point, y: feet + 0.92 });
    const blocked = { ok: false, reason: 'BLOCKED' };
    expect(check({ x: 1145.930094, z: -143.085174 }, floor)).toEqual(blocked);
    for (const along of [-2.4, 2.4]) expect(check(at(along, 1.1), floor)).toEqual(blocked);
    expect(check(at(0, 1.3), floor + 1)).toEqual(blocked);
    for (const along of [-2.71, 2.71])
      for (const [out, feet] of [
        [1.8, floor],
        [3.5, floor - 0.45],
        [5, floor - 0.9],
      ])
        expect(check(at(along, out), feet)).toEqual(blocked);
    for (const [x, z] of [
      [1147.315, -140.987],
      [1146.335, -139.786],
    ])
      expect(check({ x, z }, ground(x, z))).toEqual(blocked);
    for (const along of [-1.8, 0, 1.8]) expect(check(at(along, 1.8), floor)).toEqual({ ok: true });
    for (const [along, out] of [
      [-4, 3],
      [4, 3],
      [0, 8],
    ]) {
      const point = at(along, out);
      expect(check(point, ground(point.x, point.z))).toEqual({ ok: true });
    }
  });
});
