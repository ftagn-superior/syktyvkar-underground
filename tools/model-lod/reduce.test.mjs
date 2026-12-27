import test from 'node:test';
import assert from 'node:assert/strict';
import { vehicles } from './vehicles.mjs';
import { encode, load } from './source.mjs';
import { unpack } from './glb.mjs';
import { shells } from './topology.mjs';
import { simplify } from './reduce.mjs';
import { views, camera, render, difference } from './raster.mjs';

test('sealed objects hide internal shells and prune buried joints', () => {
  const models = vehicles();
  const box = shells(load(models[0].bytes)).find((s) => s.faces.length === 12).faces;
  const scene = [
    ...box,
    ...box.map((f) => ({
      v: f.v.map((q) => ({ ...q, p: q.p.map((x, j) => 0.5 * x + 0.5 * box[0].v[0].p[j]) })),
    })),
  ];
  // Two concentric copies, without any shared surface.
  const center = box
    .flatMap((f) => f.v)
    .reduce((a, q) => a.map((x, j) => x + q.p[j] / 36), [0, 0, 0]);
  for (const f of scene.slice(box.length))
    for (const q of f.v) q.p = q.p.map((x, j) => x - 0.5 * box[0].v[0].p[j] + 0.5 * center[j]);
  const { levels, hidden } = simplify(scene, [64, 32]);
  assert.equal(hidden, 12);
  assert.deepEqual(
    levels.map((l) => l.length),
    [24, 12, 12],
  );
  const partial = scene
    .slice(box.length)
    .map((f) => ({
      v: f.v.map((q) => ({
        ...q,
        p: q.p.map((x, j) => (j ? x : x + 0.7 * Math.abs(box[0].v[0].p[0] - center[0]))),
      })),
    }));
  const result = simplify([...box, ...partial], [60, 30]);
  assert.ok(result.levels[1].length < 24 && result.levels[1].length > 12);
});
test('budget applies across movable parts, same input gives identical GLB', () => {
  const { bytes, keep } = vehicles()[0];
  const convert = () => encode(simplify(load(bytes, keep), [1800, 300]).levels).bytes;
  const output = convert();
  assert.deepEqual(convert(), output);
  const { doc } = unpack(output);
  assert.equal(doc.materials.length, 1);
  for (const [i, limit] of [8700, 1800, 300].entries()) {
    const level = load(output, keep, i);
    assert.ok(level.length <= limit);
    assert.equal(doc.scenes[i].nodes.length, keep.length + 1);
    assert.ok(doc.meshes.every((m) => m.primitives.length === 1 && m.primitives[0].material === 0));
    assert.ok(shells(level).length);
  }
  assert.throws(() => simplify(load(bytes, keep), [20, 1]), /Бюджет/);
});
test('single mesh by default, masks distinguish a missing object', () => {
  const f = load(vehicles()[0].bytes);
  const { levels } = simplify(f, [2000, 300]);
  const { doc } = unpack(encode(levels).bytes);
  assert.ok(doc.scenes.every((s) => s.nodes.length === 1));
  const project = camera(f, views[1]);
  const a = render(f, project, 32);
  assert.equal(difference(a, a).silhouette, 0);
  assert.equal(difference(a, render([], project, 32)).silhouette, 100);
});
