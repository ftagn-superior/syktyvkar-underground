/** Rebuild an expanded canvas from committed heights; never modifies placements or a database. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateTerrainGrid, type WorldDefinition } from '../packages/contracts/src/index.js';
import { hash } from '../packages/world-release/src/index.js';
import { buildWorld } from './world-build/src/index.js';
import { readTerrainReleaseSource } from './world-build/src/terrain-release-source.js';
import { ringTerrainBoundaries } from './world-build/src/ring-terrain-layout.js';

const args = process.argv.slice(2);
assert.ok(
  args.every((arg) => arg === '--apply' || arg === '--north'),
  'Usage: node --import tsx tools/build-ring-terrain-expansion.ts [--north] [--apply]',
);
const northOnly = args.includes('--north');
const folder = northOnly ? 'terrain-north' : 'terrain-expansion';
const directory = 'content/worlds/ring-block';
const output = 'output/ring-terrain-expansion/candidate-world';
const worldFile = join(directory, 'world.json');
const world = JSON.parse(await readFile(worldFile, 'utf8'));
const source = await readTerrainReleaseSource(worldFile, world.worldId, world.terrainRelease);
const descriptor = JSON.parse(await readFile(source.file, 'utf8'));
const configBytes = await readFile(join(directory, folder, 'source.json'));
const config = JSON.parse(configBytes.toString());
const provenance = JSON.parse(await readFile(join(directory, folder, 'provenance.json'), 'utf8'));
assert.equal(provenance.sourceConfigSha256, hash(configBytes), 'Stale expansion config');
const gridBytes = await readFile(join(directory, folder, 'grid.json'));
assert.equal(hash(gridBytes), provenance.output.sha256, 'Expanded terrain heights changed');
const grid = validateTerrainGrid(JSON.parse(gridBytes.toString()));
const oldBytes = await readFile(join(directory, config.preservedGrid));
assert.equal(hash(oldBytes), config.preservedGridSha256, 'Preserved city heights changed');
const old = validateTerrainGrid(JSON.parse(oldBytes.toString()));
assert.equal(grid.spacing, old.spacing);
assert.equal(grid.spacing, source.options.groundTerrain!.spacing, 'Use --north for the 20 m city');
const col = (old.origin.x - grid.origin.x) / grid.spacing;
const row = (old.origin.z - grid.origin.z) / grid.spacing;
assert.ok(Number.isInteger(col) && Number.isInteger(row));
for (let z = 0; z < old.rows; z++)
  for (let x = 0; x < old.columns; x++)
    assert.equal(
      grid.heights[(row + z) * grid.columns + col + x],
      old.heights[z * old.columns + x],
      'Existing city node was changed',
    );
const { west, east, north, south } = config.worldBoundsXZ;
const ground = source.options.groundTerrain!;
const header = structuredClone(ground.header!);
header.bounds = {
  min: { x: west, y: grid.bottom - 5, z: north },
  max: { x: east, y: header.bounds.max.y, z: south },
};
for (const y of grid.heights) header.bounds.max.y = Math.max(header.bounds.max.y, Math.ceil(y) + 5);
if (northOnly) {
  const active = descriptor.groundTerrain.grid.sha256;
  assert.ok(
    active === config.preservedGridSha256 || active === provenance.output.sha256,
    'The active surface changed since the north expansion was prepared',
  );
  const streets = JSON.parse(await readFile(join(directory, folder, 'streets.json'), 'utf8'));
  assert.equal(
    streets.groundSha256,
    hash(await readFile('content/buildings/ring-block/ring-block-ground/source.json')),
    'Stale northern street contours',
  );
  assert.deepEqual(streets.strip, { west, east, north, south: config.previousNorth });
  assert.deepEqual(
    [col, row, grid.columns, grid.rows, grid.bottom],
    [0, 25, old.columns, old.rows + 25, old.bottom],
  );
  assert.deepEqual([west, east, north, south], [-1500, 2000, -1350, 850]);
}
// ringTerrainBoundaries fits the original four templates to the published bounds.
const statics = ringTerrainBoundaries(
  { bounds: header.bounds, entities: world.entities } as WorldDefinition,
  grid,
  { insetMetres: 0.02 },
);
const manifest = await buildWorld(worldFile, output, {
  terrainRelease: false,
  physicsPacks: descriptor.physicsPacks,
  groundTerrain: { ...ground, grid, extendToWorldBounds: true, header, statics },
});
const metadata = JSON.parse(await readFile(join(output, 'authoring.json'), 'utf8'));
assert.equal(
  metadata.seedVersion,
  source.expected.seedVersion,
  'Expansion must preserve every editable seed pose',
);
descriptor.groundTerrain = {
  ...descriptor.groundTerrain,
  extendToWorldBounds: true,
  grid: { file: `${folder}/grid.json`, sha256: hash(gridBytes) },
  header,
  statics,
};
descriptor.expected = {
  assetReleaseVersion: metadata.assetReleaseVersion,
  seedVersion: metadata.seedVersion,
  mapVersion: manifest.mapVersion,
};
const bytes = JSON.stringify(descriptor, null, 2) + '\n';
await mkdir('output/ring-terrain-expansion', { recursive: true });
await writeFile('output/ring-terrain-expansion/terrain-release.json', bytes);
if (args.includes('--apply')) await writeFile(source.file, bytes);
console.log(
  JSON.stringify(
    {
      applied: args.includes('--apply'),
      ...descriptor.expected,
      bounds: header.bounds,
      cells: manifest.cells.length,
      groundTiles: metadata.fixedInstanceIds.length,
      boundarySegments: statics.length,
    },
    null,
    2,
  ),
);
