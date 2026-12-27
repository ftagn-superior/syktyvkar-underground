import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { type Layer, decode, partition, stride } from './format';

const layer: Layer = {
  file: 'test.bin',
  blend: false,
  vertices: 6,
  indices: 18,
  entries: Array.from({ length: 6 }, (_, i) => ({
    entityId: String(i),
    bounds: [0, 0, 0, 1, 1, 1],
    first: i * 3,
    count: 3,
  })),
};
test('partition covers every index exactly once, including adjacent and edge exclusions', () => {
  const original = structuredClone(layer);
  for (let mask = 0; mask < 64; mask++) {
    const selected = new Set(
      layer.entries.filter((_, i) => mask & (1 << i)).map((e) => e.entityId),
    );
    const { solid, faded } = partition(layer, selected);
    const hits = new Array(18).fill(0);
    for (const span of [...solid, ...faded]) {
      assert(span.count > 0 && span.count % 3 === 0);
      for (let i = span.first; i < span.first + span.count; i++) {
        hits[i]++;
        assert.equal(faded.includes(span), selected.has(String(Math.floor(i / 3))));
      }
    }
    assert.deepEqual(hits, new Array(18).fill(1));
  }
  assert.deepEqual(layer, original);
  assert.deepEqual(partition(layer, new Set()).solid, [{ first: 0, count: 18 }]);
});
test('byte ranges do not overlap and a truncated tile cannot be drawn', () => {
  const size = layer.vertices * stride + layer.indices * 4;
  assert.throws(() => decode(layer, new ArrayBuffer(size - 1)));
  const { vertices, indices } = decode(layer, new ArrayBuffer(size));
  assert.equal(vertices.byteLength, indices.byteOffset);
  assert.equal(indices.length, layer.indices);
});
