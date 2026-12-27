import { test } from 'node:test';
import assert from 'node:assert/strict';
import { figure } from './figure';
import { bakeMotion, clips, columns, Joint, Move, phaseAt, rowAt, samples } from './motion';

const data = bakeMotion();
function transform(move: Move, phase: number, joint: Joint, point: number[]) {
  const row = rowAt(move, phase);
  const start = Math.floor(row) * columns * 4 + joint * 12;
  const f = row - Math.floor(row);
  return [0, 4, 8].map((offset) =>
    point.reduce((sum, value, j) => {
      const i = start + offset + j;
      return sum + value * (data[i] * (1 - f) + data[i + columns * 4] * f);
    }, 0),
  );
}

test('atlas is finite and loops without bleeding between clips', () => {
  assert.ok(data.every(Number.isFinite));
  for (let i = 0; i < clips.length; i++) {
    const start = i * (samples + 1) * columns * 4,
      end = start + samples * columns * 4;
    assert.deepEqual(data.slice(start, start + columns * 4), data.slice(end, end + columns * 4));
  }
});

// Sample the heel and toe of the actual generated shoe at both levels.
function contacts(joint: Joint) {
  return [false, true].flatMap((far) => {
    const { colors, positions } = figure(far);
    const points: number[][] = [];
    for (let i = 0; i < colors.length / 4; i++) {
      if (colors[i * 4] === joint) points.push([...positions.slice(i * 3, i * 3 + 3), 1]);
    }
    const bottom = Math.min(...points.map((p) => p[1]));
    const sole = points.filter((p) => p[1] === bottom).sort((a, b) => a[2] - b[2]);
    assert.ok(sole.length >= 2 && sole[0][2] < 0 && sole.at(-1)![2] > 0);
    return [sole[0], sole.at(-1)!];
  });
}
for (const move of [Move.Walk, Move.Brisk, Move.Run]) {
  const { name, stride, stance } = clips[move];
  test(name + ' — both soles stay planted as the body advances', () => {
    for (const joint of [Joint.LFoot, Joint.RFoot]) {
      const supportPoints = contacts(joint);
      for (const scale of [0.92, 1, 1.08])
        for (const speed of [0.9, 1.6, 3.8]) {
          const duration = (stride * scale) / speed;
          const start = (joint === Joint.LFoot ? 1 : 1.5) * duration;
          for (const contact of supportPoints) {
            const foot = (t: number) =>
              transform(move, phaseAt(move, speed * t, scale, t), joint, contact);
            const origin = foot(start)[2];
            for (let step = 0; step <= 100; step++) {
              const dt = (((duration * stance) / samples) * step) / 100;
              const [, y, z] = foot(start + dt);
              assert.ok(Math.abs(y * scale) < 0.00001);
              assert.ok(Math.abs(speed * dt + (z - origin) * scale) < 0.00001);
            }
          }
        }
    }
  });
}

test('standing, waiting, looking around and sitting keep both feet on the ground', () => {
  for (const move of [Move.Idle, Move.Phone, Move.Look, Move.Sit]) {
    for (const joint of [Joint.LFoot, Joint.RFoot]) {
      for (const sole of contacts(joint)) {
        const rest = transform(move, 0, joint, sole);
        assert.ok(Math.abs(rest[1]) < 0.00001);
        for (let i = 1; i < samples; i++)
          assert.deepEqual(transform(move, i / samples, joint, sole), rest);
      }
    }
  }
});
