import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { type City, decode, partition, stride } from './format';
import { duration, frame, houses, light, planes, routes, visible, type Tracks } from './camera';

const root = 'output/render-lab/';

test('baked ring-block covers every placement, with no dangling indices or invalid bounds', async () => {
  const city: City = JSON.parse(await readFile(root + 'city.json', 'utf8'));
  const { buildings, entities } = JSON.parse(await readFile(root + 'original.json', 'utf8'));
  const expected = new Set([...buildings, ...entities].map((b) => b.entityId));
  const actual = new Set<string>(),
    removed = new Set<string>();
  const layers = new Set<string>();
  const selection = new Set(houses);
  for (const tile of city.tiles) {
    assert(tile.layers.length >= 1 && tile.layers.length <= 2);
    for (const layer of tile.layers) {
      assert(!layers.has(layer.file));
      layers.add(layer.file);
      const file = await readFile(root + layer.file);
      const bytes = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
      const { indices } = decode(layer, bytes);
      const positions = new Float32Array(bytes, 0, (layer.vertices * stride) / 4);
      const { solid, faded } = partition(layer, selection);
      for (const entry of faded) {
        const id = layer.entries.find((e) => e.first === entry.first)!.entityId;
        assert(selection.has(id));
        removed.add(id);
      }
      assert.equal(
        [...solid, ...faded].reduce((n, r) => n + r.count, 0),
        indices.length,
      );
      let cursor = 0;
      const seen = new Set<string>();
      for (const entry of layer.entries) {
        assert(!seen.has(entry.entityId));
        seen.add(entry.entityId);
        actual.add(entry.entityId);
        assert.equal(entry.first, cursor);
        assert(entry.count > 0 && entry.count % 3 === 0);
        for (let a = 0; a < 3; a++) {
          assert(entry.bounds[a] >= tile.bounds[a] && entry.bounds[a + 3] <= tile.bounds[a + 3]);
        }
        for (const end = cursor + entry.count; cursor < end; cursor++) {
          const index = indices[cursor];
          assert(index < layer.vertices);
          for (let a = 0; a < 3; a++) {
            const x = positions[index * (stride / 4) + a];
            if (!(x >= entry.bounds[a] && x <= entry.bounds[a + 3])) assert.fail(entry.entityId);
          }
        }
      }
      assert.equal(cursor, indices.length);
    }
  }
  assert.deepEqual(actual, expected);
  assert.deepEqual(removed, selection);
});

test('recorded 30 s tracks cover the five houses, return them and reuse shadows on a turn', async () => {
  const tracks: Tracks = JSON.parse(await readFile(root + 'tracks.json', 'utf8'));
  const city: City = JSON.parse(await readFile(root + 'city.json', 'utf8'));
  for (const route of routes) assert.equal(tracks[route].length, 60 * duration + 1);
  assert.equal(new Set(tracks.turn.map((p) => light(p).key)).size, 1);
  assert(new Set(tracks.run.map((p) => light(p).key)).size > 1);
  const owners = city.tiles
    .flatMap((t) => t.layers.flatMap((l) => l.entries))
    .filter((e) => houses.includes(e.entityId));
  assert.equal(owners.length, 5);
  for (const [i, p] of tracks.houses.entries()) {
    assert.equal(p.fade, i >= 600 && i < 1200);
    if (p.fade)
      for (const e of owners)
        assert(visible(e.bounds, planes(frame(p).clip)), e.entityId + ' at ' + i);
  }
});
