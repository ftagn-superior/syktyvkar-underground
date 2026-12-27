import test from 'node:test';
import assert from 'node:assert/strict';
import { Writer, unpack } from './glb.mjs';
import { encode, load } from './source.mjs';
import { shells } from './topology.mjs';

const tetra = [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3];
function sample(change = () => {}) {
  const w = new Writer(),
    d = w.doc;
  d.scenes = [{ nodes: [0] }];
  d.nodes = [
    { name: 'wheel', translation: [1, 2, 3], children: [1] },
    { mesh: 0, scale: [-1, 2, 2] },
  ];
  d.materials = [
    {
      pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0.5, 0.5] },
      emissiveFactor: [0.7, 0.3, 0],
      alphaMode: 'BLEND',
    },
  ];
  const ids = [...tetra];
  change(d, ids);
  const p = w.primitive(
    [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    ids,
  );
  p.attributes.COLOR_0 = w.attribute(Array(4).fill([128, 255, 255, 255]), 'VEC4', 5121, true);
  d.meshes = [{ primitives: [p] }];
  return w;
}
test('nested pivot, reflection, normalized vertex × material, alpha, emission, deterministic scenes', () => {
  const faces = load(sample().finish(), ['wheel']);
  assert.deepEqual(faces[0].part.pivot, [1, 2, 3]);
  assert.deepEqual(faces[0].v[1].p, [0, 2, 3]);
  assert.equal(shells(faces)[0].closed, true);
  const levels = Array(3).fill(faces);
  const { bytes } = encode(levels);
  assert.deepEqual(encode(levels).bytes, bytes);
  const { doc } = unpack(bytes);
  assert.equal(doc.scenes.length, 3);
  assert.equal(doc.materials.length, 1);
  for (const i of [0, 1, 2]) {
    const q = load(bytes, ['wheel'], i)[0].v[0];
    assert.ok(Math.abs(q.c[0] - 128 / 255) < 0.00001);
    assert.ok(Math.abs(q.c[3] - 0.5) < 0.00001);
    assert.ok(Math.abs(q.light[0] - 0.7) < 0.00001);
  }
});
test('reject empty, uncoloured, inconsistent and inside-out input', () => {
  assert.throws(() => load(sample((d) => (d.nodes = [])).finish()), /узла/);
  assert.throws(() => load(sample((d, ids) => (ids.length = 0)).finish()), /Пустая/);
  const w = sample((d) => (d.materials = []));
  delete w.doc.meshes[0].primitives[0].attributes.COLOR_0;
  assert.throws(() => load(w.finish()), /Нет цвета/);
  for (const change of [(_, ids) => ids.reverse(), (_, ids) => ids.splice(0, 3, 0, 1, 2)])
    assert.throws(() => shells(load(sample(change).finish())), /Вывернутая/);
  assert.throws(() => load(sample().finish(), ['door']), /Не найдена/);
});
