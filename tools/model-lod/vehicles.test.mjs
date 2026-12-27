import test from 'node:test';
import assert from 'node:assert/strict';
import { vehicles } from './vehicles.mjs';
import { load } from './source.mjs';
import { shells } from './topology.mjs';
import { bounds, sub } from './math.mjs';

test('five vehicles, separate closed wheels centred on axles', () => {
  const models = vehicles();
  assert.equal(models.length, 5);
  for (const { bytes, keep } of models) {
    const faces = load(bytes, keep);
    assert.ok(shells(faces).every((s) => s.closed));
    assert.ok(faces.some((f) => f.v[0].c[3] < 1));
    assert.ok(faces.some((f) => f.v[0].light[0] > 0));
    assert.ok(faces.some((f) => f.v[0].light[3] > 0));
    assert.ok(keep.length >= 4);
    for (const name of keep) {
      const wheel = faces.filter((f) => f.part?.name === name);
      const points = wheel.flatMap((f) => f.v.map((q) => sub(q.p, f.part.pivot)));
      const { min, max } = bounds(points);
      // One quarter turn swaps the axes, without changing clearance.
      const turned = bounds(points.map(([x, y, z]) => [-y, x, z]));
      for (const i of [0, 1]) {
        assert.ok(Math.abs(min[i] - turned.min[i]) < 1e-5);
        assert.ok(Math.abs(max[i] - turned.max[i]) < 1e-5);
      }
    }
  }
});
