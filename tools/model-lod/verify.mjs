import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { unpack } from './glb.mjs';
import { load } from './source.mjs';
import { shells } from './topology.mjs';

// Use the validator already pinned by the world builder.
const { validateBytes } = createRequire(import.meta.resolve('../world-build/package.json'))(
  'gltf-validator',
);
const read = (file) => readFileSync(join(import.meta.dirname, file));
const { models, limits } = JSON.parse(read('results/models.json'));
assert.equal(models.length, 15);
for (const model of models) {
  const { id, keep, triangles, rows, summary } = model;
  const glb = read('output/' + id + '.glb');
  assert.equal(createHash('sha256').update(glb).digest('hex'), model.outputSHA256);
  assert.equal(glb.length, model.outputBytes);
  const { issues } = await validateBytes(glb, { writeTimestamp: false });
  assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages));
  const { doc } = unpack(glb);
  assert.equal(doc.scenes.length, 3);
  assert.equal(doc.materials.length, 1);
  assert.ok(doc.meshes.every((m) => m.primitives.length === 1 && m.primitives[0].material === 0));
  assert.equal(rows.length, 9);
  assert.equal(
    (
      read('screens/' + id + '.svg')
        .toString()
        .match(/<image /g) ?? []
    ).length,
    27,
  );
  for (const [i, scene] of doc.scenes.entries()) {
    assert.equal(scene.nodes.length, keep.length + 1);
    const faces = load(glb, keep, i);
    assert.equal(faces.length, triangles[i]);
    assert.ok(shells(faces).length);
    if (i > 0) {
      assert.ok(faces.length <= limits[i - 1]);
      assert.ok(summary[i - 1].max <= [2, 5][i - 1], id + ' LOD ' + i);
    }
    if (keep.length) {
      assert.ok(
        faces.some((f) => f.v[0].light[0] > 0),
        id + ' headlights ' + i,
      );
      assert.ok(
        faces.some((f) => f.v[0].c[3] < 1),
        id + ' glass ' + i,
      );
      for (const name of keep) {
        const wheel = faces.filter((f) => f.part?.name === name);
        assert.ok(wheel.length >= 4);
        const { pivot } = wheel[0].part;
        const local = wheel.flatMap((f) => f.v.map((q) => q.p.map((x, j) => x - pivot[j])));
        for (const angle of [0, 0.5, 1.3, Math.PI / 2]) {
          const bottom =
            pivot[1] +
            Math.min(...local.map(([x, y]) => x * Math.sin(angle) + y * Math.cos(angle)));
          assert.ok(Math.abs(bottom) < pivot[1] * 0.13, id + ' wheel ' + i);
        }
      }
    }
  }
}
console.log(
  'Проверено ' + models.length + ' GLB, три уровня, девять видов. Лимиты и силуэты в норме.',
);
