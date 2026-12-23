import { readFile } from 'node:fs/promises';
import {
  sampleTerrain,
  validateTerrainGrid,
  type Vec3,
  type WorldDefinition,
} from '../../packages/contracts/src/index.js';
import { createAuthoritativeWorld } from '../../packages/simulation/src/server.js';
import { physicsFixture } from '../../packages/simulation/src/test-fixture.js';
import {
  generateSupportAssets,
  selectSupportRule,
} from '../../packages/terrain-build/src/supports.js';
import { generateTerrainTile, rectangle } from '../../packages/terrain-build/src/terrain.js';
import { generateFootprint } from '../../tools/world-build/src/city.js';

const WORLD = 'content/worlds/ring-block';
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const identity = { x: 0, y: 0, z: 0, w: 1 };
const origin = { x: 0, y: 0, z: 0 };

/** Дом из каталога на рельефе выпуска в серверном Havok: регрессии движения у стен и крылец. */
export async function buildingMovement(id: string) {
  const { groundTerrain } = await json(`${WORLD}/terrain-release.json`);
  const grid = validateTerrainGrid(await json(`${WORLD}/${groundTerrain.grid.file}`));
  const cells = ['expansion-buildings', '0_0'].map((cell) => json(`${WORLD}/cells/${cell}.json`));
  const buildings = (await Promise.all(cells)).flatMap((cell) => cell.buildings);
  const placement = buildings.find((b: { entityId: string }) => b.entityId === id);
  const recipe = await json(`content/buildings/ring-block/${id}/source.json`);
  const { x, z } = placement.position;
  const seedY: number = groundTerrain.seedY[id];
  const ground = (x: number, z: number) => sampleTerrain(grid, x, z)!.height;
  const snap = (value: number) => Math.round(value / 4) * 4;
  const tile = generateTerrainTile('ground', grid, rectangle(snap(x), snap(z), 144, 144), []);
  const owner = {
    entityId: id,
    assetId: id,
    position: { x, y: seedY, z },
    rotation: placement.rotation,
  };
  // У домов без цоколя под стеной отдельный фундамент: стык с ним тоже участвует в контакте.
  const rule = selectSupportRule(groundTerrain.supports, owner);
  const foundation =
    rule &&
    generateSupportAssets(grid, { ...rule, approaches: [] }, owner, {
      foundation: 'foundation',
      approaches: {},
    })[0].asset.physics;
  const definition: WorldDefinition = {
    ...physicsFixture(),
    initialItems: [],
    entities: [],
    bounds: { min: { x: x - 100, y: -80, z: z - 100 }, max: { x: x + 100, y: 120, z: z + 100 } },
    buildingAssets: {
      ground: tile.physics,
      [id]: generateFootprint(id, recipe).physics,
      ...(foundation && { foundation }),
    },
    buildings: [
      { entityId: 'ground', assetId: 'ground', position: origin, rotation: identity },
      owner,
      ...(foundation
        ? [
            {
              entityId: 'foundation',
              assetId: 'foundation',
              position: origin,
              rotation: identity,
            },
          ]
        : []),
    ],
  };
  const world = await createAuthoritativeWorld(definition);

  /** Разбег `ticks` тактов из точки на грунте, затем отпустить; `watch` видит стопы и опору. */
  function run(
    start: { x: number; z: number },
    [moveX, moveZ]: readonly [number, number],
    sprint: boolean,
    ticks: number,
    watch: (feet: Vec3, grounded: boolean) => void,
  ) {
    const center = world.getPlayerSpawnPosition({ ...start, y: ground(start.x, start.z) });
    if (!world.addPlayerAtPosition('p', center)) throw new Error('Старт разбега занят');
    world.setInput('p', { moveX, moveZ, sprint });
    for (let tick = 0; tick < ticks + 70; tick++) {
      if (tick === ticks) world.setInput('p', { moveX: 0, moveZ: 0 });
      world.step();
      const { position, grounded } = world.getPlayerState('p')!;
      watch({ ...position, y: position.y - 0.9 }, grounded);
    }
    world.removePlayer('p');
  }
  /** Наибольшая высота стоп над грунтом за разбег. */
  function climb(...args: [Parameters<typeof run>[0], Parameters<typeof run>[1], boolean, number]) {
    let highest = -Infinity;
    run(...args, (feet) => (highest = Math.max(highest, feet.y - ground(feet.x, feet.z))));
    return highest;
  }
  return { world, definition, recipe, position: { x, y: seedY, z } as Vec3, ground, run, climb };
}
