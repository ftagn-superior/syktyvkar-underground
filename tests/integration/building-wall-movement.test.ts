import { describe, expect, it } from 'vitest';
import { loadServerWasm } from '../../packages/simulation/src/server.js';
import { createPredictionWorld } from '../../packages/simulation/src/prediction.js';
import { buildingMovement } from '../helpers/building-movement.js';

/**
 * S-152 и S-242: дома без цоколя стоят на отдельном фундаменте. На стыке стены и
 * фундамента бегущий взлетал на 22–35 см и терял опору на 13–16 тактов.
 */
const RUNS = [
  {
    id: 'osm-way-117389687',
    start: { x: 43.980725191196015, z: -231.04681185468047 },
    move: [0.9048187022009941, -0.42579703632987936],
    ticks: 24,
  },
  {
    id: 'osm-way-1277836302',
    start: { x: 101.2889962633247, z: -75.79779345454169 },
    move: [-0.4347490658311759, -0.9005516363645786],
    ticks: 24,
  },
  {
    id: 'osm-way-708040941',
    start: { x: 300.56586794760017, z: -12.778969346915222 },
    move: [-0.45528931586672344, -0.8903435510282592],
    ticks: 20,
  },
] as const;

describe('бег в стену дома на отдельном фундаменте', () => {
  it.each(RUNS)(
    '$id: опора не теряется, предсказание совпадает с сервером',
    async ({ id, start, move, ticks }) => {
      const house = await buildingMovement(id);
      const prediction = await createPredictionWorld(house.definition, await loadServerWasm());
      try {
        let highest = -Infinity;
        let air = 0;
        let longestAir = 0;
        house.run(start, move, true, ticks, (feet, grounded) => {
          highest = Math.max(highest, feet.y - house.ground(feet.x, feet.z));
          air = grounded ? 0 : air + 1;
          longestAir = Math.max(longestAir, air);
        });
        expect(highest).toBeLessThan(0.05);
        expect(longestAir).toBeLessThanOrEqual(1);

        const { world } = house;
        const center = world.getPlayerSpawnPosition({
          ...start,
          y: house.ground(start.x, start.z),
        });
        world.addPlayerAtPosition('p', center);
        prediction.reconcile(world.getPlayerState('p')!, world.getSnapshot());
        const input = { moveX: move[0], moveZ: move[1], sprint: true };
        world.setInput('p', input);
        for (let tick = 0; tick < ticks; tick++) {
          world.step();
          const predicted = prediction.step(input);
          const actual = world.getPlayerState('p')!;
          expect(predicted.grounded).toBe(actual.grounded);
          for (const axis of ['x', 'y', 'z'] as const)
            expect(predicted.position[axis]).toBeCloseTo(actual.position[axis], 3);
        }
      } finally {
        prediction.dispose();
        house.world.dispose();
      }
    },
    60_000,
  );
});

// Строки 3526, 3527, 3428, 3429 и 2884 матрицы S-242-other-houses.csv.
// На стыке с фундаментом после остановки капсула входила в стену на 3 см.
const STOPS = [
  {
    id: 'osm-way-92104556',
    move: [0.42093710837741416, 0.907089825094991],
    starts: [
      [-199.01281132513225, -330.371269475285],
      [-199.0338581805511, -330.4166239665397],
    ],
  },
  {
    id: 'osm-way-85585763',
    move: [-0.9047572102715964, 0.4259276821968235],
    starts: [
      [-106.68572836918521, -305.72778304659045],
      [-106.64049050867163, -305.7490794307003],
    ],
  },
  {
    id: 'osm-way-1317554464',
    move: [-0.8823529411764708, 0.4705882352941175],
    starts: [[96.6470588235294, -22.961764705882352]],
  },
] as const;

it.each(STOPS)(
  '$id: точное восстановление у стены с проверкой реального пересечения',
  async ({ id, move: [moveX, moveZ], starts }) => {
    const { world, ground } = await buildingMovement(id);
    try {
      for (const [x, z] of starts)
        for (const pause of [0, 30]) {
          const center = world.getPlayerSpawnPosition({ x, y: ground(x, z), z });
          expect(world.addPlayerAtPosition('p', center)).toBeTruthy();
          for (let tick = 0; tick < pause; tick++) world.step();
          world.setInput('p', { moveX, moveZ, sprint: true });
          for (let tick = 0; tick < 20; tick++) world.step();
          world.setInput('p', { moveX: 0, moveZ: 0 });
          for (let tick = 0; tick < 150; tick++) world.step();
          const { position, grounded } = world.getPlayerState('p')!;
          expect(grounded).toBe(true);
          expect((position.x - x) * moveX + (position.z - z) * moveZ).toBeGreaterThan(2.5);
          expect(world.checkPlayerSpawnPosition(position, 'p')).toEqual({ ok: true });
          expect(world.respawnPlayerAtPosition('p', position)).toBe(true);
          const intoWall = {
            ...position,
            x: position.x + 0.15 * moveX,
            z: position.z + 0.15 * moveZ,
          };
          expect(world.checkPlayerSpawnPosition(intoWall, 'p')).toEqual({
            ok: false,
            reason: 'BLOCKED',
          });
          expect(world.respawnPlayerAtPosition('p', intoWall)).toBe(false);
          world.removePlayer('p');
        }
    } finally {
      world.dispose();
    }
  },
  60_000,
);
