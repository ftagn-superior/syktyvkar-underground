import { strict as assert } from 'node:assert';
import { endianness } from 'node:os';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { CreateBoxVertexData } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { readWorldDirectory } from '../../apps/server/src/world-bundle';
import {
  transformWorldPoint,
  validateBuildingParts,
  validateGraphicsCoverage,
  worldCellAt,
  type BuildingInstance,
  type StaticEntityDefinition,
} from '../../packages/contracts/src/index';
import { decode, stride, type Box, type City, type Layer, type Tile } from './format';
import { partsFromGlb, treePart, type Part } from './geometry';

const source = 'dist/worlds/ring-block',
  output = 'output/render-lab';
const { manifest, definition: world } = await readWorldDirectory(source);
const { grid, graphics, mapVersion } = manifest;
assert(graphics && grid.cellSize === 125 && endianness() === 'LE');
validateGraphicsCoverage(world, grid, graphics.groups);
await mkdir(output, { recursive: true });
const buildings = new Map(world.buildings.map((b) => [b.entityId, b]));
const extras = new Map<string, StaticEntityDefinition[]>();
for (const item of world.entities) {
  const cell = worldCellAt(world.bounds, grid, item.position);
  assert(cell);
  extras.set(cell, [...(extras.get(cell) ?? []), item]);
}
const templates = new Map<string, Part[]>();
const read = (path: string) => readFile(source + '/' + path);
async function model(id: string) {
  const cached = templates.get(id);
  if (cached) return cached;
  const asset = manifest.assets[id];
  const info = validateBuildingParts(JSON.parse((await read(asset.partsFile)).toString()));
  assert.equal(info.assetId, id);
  const parts = info.tree ? [treePart(info.tree)] : partsFromGlb(await read(asset.modelFile!), id);
  if (!info.tree) assert.equal(parts.length, info.parts.length);
  templates.set(id, parts);
  return parts;
}
function box(item: StaticEntityDefinition): Part {
  const { x: width, y: height, z: depth } = item.size;
  const data = CreateBoxVertexData({ width, height, depth, sideOrientation: 0 });
  const indices = Array.from(data.indices!);
  for (let i = 0; i < indices.length; i += 3)
    [indices[i], indices[i + 1]] = [indices[i + 1], indices[i]];
  const factor = [1, 3, 5].map((i) => {
    const v = parseInt(item.color.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return {
    positions: data.positions!,
    normals: data.normals!,
    indices,
    factor: [...factor, 1],
    blend: false,
  };
}
function srgb(linear: number) {
  return Math.round(
    255 *
      Math.max(
        0,
        Math.min(1, linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055),
      ),
  );
}
const empty = (): Box => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
const zero = { x: 0, y: 0, z: 0 };
type ObjectModel = { pose: BuildingInstance; parts: Part[] };

async function emit(tile: Tile, models: ObjectModel[], blend: boolean) {
  let vertices = 0,
    indices = 0;
  for (const { parts } of models)
    for (const p of parts)
      if (p.blend === blend) {
        vertices += p.positions.length / 3;
        indices += p.indices.length;
      }
  if (!indices) return;
  const file = tile.id + (blend ? '-blend' : '') + '.bin';
  const layer: Layer = { file, blend, vertices, indices, entries: [] };
  const data = new ArrayBuffer(vertices * stride + indices * 4);
  const { vertices: bytes, indices: elements } = decode(layer, data);
  const floats = new Float32Array(data);
  let v = 0,
    i = 0;
  for (const { pose, parts } of models) {
    const first = i,
      bounds = empty();
    for (const part of parts) {
      if (part.blend !== blend) continue;
      const { positions: p, normals: n, colors, factor } = part;
      assert(n.length === p.length && (!colors || colors.length === p.length));
      for (let j = 0; j < part.indices.length; j++) {
        const index = part.indices[j];
        assert(index < p.length / 3);
        elements[i++] = v + index;
      }
      for (let k = 0; k < p.length; k += 3, v++) {
        const offset = v * stride,
          f = offset / 4;
        const pos = transformWorldPoint(
          { x: p[k], y: p[k + 1], z: p[k + 2] },
          pose.position,
          pose.rotation,
        );
        const dir = transformWorldPoint({ x: n[k], y: n[k + 1], z: n[k + 2] }, zero, pose.rotation);
        const scale = 127 / (Math.hypot(dir.x, dir.y, dir.z) || 1);
        floats[f] = pos.x;
        floats[f + 1] = pos.y;
        floats[f + 2] = pos.z;
        bytes[offset + 12] = Math.round(dir.x * scale);
        bytes[offset + 13] = Math.round(dir.y * scale);
        bytes[offset + 14] = Math.round(dir.z * scale);
        for (let a = 0; a < 3; a++) {
          bounds[a] = Math.min(bounds[a], floats[f + a]);
          bounds[a + 3] = Math.max(bounds[a + 3], floats[f + a]);
          bytes[offset + 16 + a] = srgb(factor[a] * (colors?.[k + a] ?? 1));
        }
        bytes[offset + 19] = Math.round(255 * factor[3]);
      }
    }
    if (i === first) continue;
    assert(bounds.every(Number.isFinite) && (i - first) % 3 === 0);
    for (let a = 0; a < 3; a++) {
      tile.bounds[a] = Math.min(tile.bounds[a], bounds[a]);
      tile.bounds[a + 3] = Math.max(tile.bounds[a + 3], bounds[a + 3]);
    }
    layer.entries.push({ entityId: pose.entityId, first, count: i - first, bounds });
  }
  assert(v === vertices && i === indices);
  await writeFile(output + '/' + file, new Uint8Array(data));
  tile.layers.push(layer);
}

const city: City = { version: 1, mapVersion, tiles: [] };
let triangles = 0,
  totalBytes = 0;
for (const group of graphics.groups) {
  const id = group.ownerCellId;
  const tile: Tile = { id, bounds: empty(), layers: [] };
  const models: ObjectModel[] = [];
  for (const entityId of group.memberIds) {
    const pose = buildings.get(entityId)!;
    models.push({ pose, parts: await model(pose.assetId) });
  }
  for (const item of extras.get(id) ?? []) {
    models.push({
      pose: { ...item, assetId: 'box', rotation: { x: 0, y: 0, z: 0, w: 1 } },
      parts: [box(item)],
    });
  }
  // Near terrain is last, like applyNearTerrainOrder.
  models.sort(
    (a, b) =>
      Number(a.pose.entityId.startsWith('ground-')) - Number(b.pose.entityId.startsWith('ground-')),
  );
  await emit(tile, models, false);
  await emit(tile, models, true);
  for (const layer of tile.layers) {
    triangles += layer.indices / 3;
    totalBytes += layer.vertices * stride + layer.indices * 4;
  }
  city.tiles.push(tile);
}
const ids = new Set(
  city.tiles.flatMap((t) => t.layers.flatMap((l) => l.entries.map((e) => e.entityId))),
);
assert.equal(ids.size, buildings.size + world.entities.length);
await writeFile(output + '/city.json', JSON.stringify(city));
// Only method 0 needs the individual placements and model descriptors.
await writeFile(
  output + '/original.json',
  JSON.stringify({
    assets: manifest.assets,
    simulation: world.simulation,
    buildings: world.buildings,
    entities: world.entities,
  }),
);
console.log({ mapVersion, tiles: city.tiles.length, entities: ids.size, triangles, totalBytes });
