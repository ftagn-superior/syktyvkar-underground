import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  createWorldGrid,
  sampleTerrain,
  validateTerrainGrid,
  worldCellAt,
  type WorldDefinition,
} from '../../packages/contracts/src/index.js';
import { hash } from '../../packages/world-release/src/index.js';
import type { GroundRecipe } from '../../tools/world-build/src/city.js';
import { polygonDistance } from '../../tools/world-build/src/ground-contour.js';
import { northRoadCrossings, northRoutes } from '../terrain/north-routes.js';

const root = 'content/worlds/ring-block/';
const read = (file: string) => JSON.parse(readFileSync(root + file, 'utf8'));

it('publishes the new rows without retaining an interior north wall', () => {
  const { groundTerrain } = read('terrain-release.json');
  const bounds = groundTerrain.header.bounds;
  const grid = createWorldGrid(bounds, read('world.json').cellSize);
  expect(grid).toEqual({ origin: { x: -1500, z: -1350 }, cellSize: 125, columns: 28, rows: 18 });
  expect(worldCellAt(bounds, grid, { x: -422.68, z: -850.01 })).toBe('8_3');
  expect(worldCellAt(bounds, grid, { x: -422.68, z: -850 })).toBe('8_4');
  const walls: WorldDefinition['entities'] = groundTerrain.statics;
  expect(walls).toHaveLength(714);
  const north = walls.filter((wall) => wall.entityId.startsWith('boundary-north-'));
  expect(north).toHaveLength(219);
  for (const wall of north) expect(wall.position.z - wall.size.z / 2).toBeCloseTo(-1349.98, 8);
});

it('preserves every S-45 vertex and continues the grade across the former north wall', () => {
  const config = read('terrain-north/source.json');
  const previous = readFileSync(root + config.preservedGrid);
  expect(hash(previous)).toBe(config.preservedGridSha256);
  const old = validateTerrainGrid(JSON.parse(previous.toString()));
  const grid = validateTerrainGrid(read('terrain-north/grid.json'));
  expect(grid).toMatchObject({
    origin: { x: -1501, z: -1353 },
    columns: 177,
    rows: 112,
    spacing: 20,
    bottom: old.bottom,
  });
  expect(grid.heights.slice(25 * grid.columns)).toEqual(old.heights);
  expect(Math.min(...grid.heights) - grid.bottom).toBeGreaterThan(1);
  for (let i = 0; i < grid.columns; i++) {
    const delta = old.heights[i] - old.heights[i + old.columns];
    expect(grid.heights[24 * grid.columns + i] - old.heights[i]).toBeCloseTo(delta, 5);
  }
  for (let x = -1500; x <= 2000; x += 10)
    expect(sampleTerrain(grid, x, -850)!.height).toBeCloseTo(
      sampleTerrain(old, x, -850)!.height,
      10,
    );
});

it('connects the old road cuts and keeps continuous pavement along the northern approaches', () => {
  const ground: GroundRecipe = JSON.parse(
    readFileSync('content/buildings/ring-block/ring-block-ground/source.json', 'utf8'),
  );
  const layer = (id: string) =>
    ground.layers
      .find((l) => l.id === id)!
      .polygons.filter(([ring]) => ring.some(([, z]) => z < -820));
  const roads = layer('road');
  const paths = [...roads, ...layer('service'), ...layer('footway')];
  const covered = (polygons: typeof roads, x: number, z: number) =>
    polygons.some((polygon) => polygonDistance(x, z, polygon) <= 1e-7);
  for (const x of northRoadCrossings)
    for (const d of [-0.01, 0, 0.01])
      expect(covered(roads, x, -850 + d), `road at ${x}, ${-850 + d}`).toBe(true);
  for (const { id, points } of northRoutes) {
    for (let i = 1; i < points.length; i++) {
      const [x, z] = points[i - 1],
        dx = points[i][0] - x,
        dz = points[i][1] - z;
      const n = Math.ceil(Math.hypot(dx, dz));
      for (let j = 0; j <= n; j++) {
        const px = x + (dx * j) / n,
          pz = z + (dz * j) / n;
        if (!covered(id === 'ordzhonikidze-to-nevelskoy' ? paths : roads, px, pz))
          throw new Error(`Gap on ${id} at ${px}, ${pz}`);
      }
    }
  }
});
