import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Scene } from '@babylonjs/core/scene';
import { Batches, type Pedestrian } from './batches';
import { Move, rowAt } from './motion';

test('culling, complementary LODs, camera reversal and a 150 ms transition', () => {
  const engine = new NullEngine();
  try {
    const scene = new Scene(engine);
    scene.useRightHandedSystem = true;
    const camera = new FreeCamera('view', new Vector3(0, 1, 0), scene);
    camera.setTarget(new Vector3(0, 1, -1));
    const b = new Batches(5);
    const people: Pedestrian[] = [-8, -21, -30, 10, -10].map((z, i) => ({
      x: i === 4 ? 52 : 0,
      y: 0,
      z,
      yaw: 0,
      move: Move.Idle,
      phase: 0.25,
    }));
    b.fill(camera, people, 0);
    assert.deepEqual([b.visible, b.near.count, b.far.count], [3, 2, 2]);
    assert.ok(b.near.states[7] > 1 && b.near.states[7] < 1.5);
    assert.equal(b.near.states[7], -b.far.states[3]);
    people[0].move = Move.Phone;
    b.fill(camera, people, 1);
    assert.equal(b.near.states[0], rowAt(Move.Phone, 0.25));
    assert.equal(b.near.states[1], rowAt(Move.Idle, 0.25));
    assert.equal(b.near.states[2], 0);
    b.fill(camera, people, 1.075);
    assert.equal(b.near.states[2], 0.5);
    b.fill(camera, people, 1.15);
    assert.equal(b.near.states[2], 1);
    camera.setTarget(new Vector3(0, 1, 1));
    b.fill(camera, people, 2);
    assert.deepEqual([b.visible, b.near.count, b.far.count], [1, 1, 0]);
    b.fill(camera, [], 3);
    assert.equal(b.near.count, 0);
  } finally {
    engine.dispose();
  }
});
