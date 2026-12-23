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
