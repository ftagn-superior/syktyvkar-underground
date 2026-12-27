import { summarize } from './statistics.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
test('ABBA deltas use a matched empty block and retain negative values', () => {
  const runs = [];
  for (const rate of [1, 4])
    for (const count of [10, 100, 500])
      for (const repeat of [1, 2, 3]) {
        const order = ['empty', 'detail', 'lod', 'lod', 'detail', 'empty'];
        const blocks = order.map((mode, i) => {
          const baseline = rate * count * repeat + (i < 3 ? 0 : 10000);
          const threadUs = baseline + { empty: 0, detail: 4, lod: repeat }[mode] * rate;
          return { mode, frames: [{ threadUs, submitUs: threadUs }] };
        });
        runs.push({ count, rate, repeat, blocks });
      }
  const stats = summarize({ runs, samples: 1, repeats: 3 });
  assert.deepEqual(stats[0].threadUs.difference, {
    n: 6,
    median: -2,
    p95: -1,
    min: -3,
    max: -1,
    medians: [-3, -2, -1],
  });
  assert.equal(stats.at(-1).threadUs.lod.median, 8);
  assert.equal(stats[0].gpuNs, undefined);
  runs[0].blocks.reverse();
  runs[0].blocks[3].mode = 'detail';
  assert.throws(() => summarize({ runs, samples: 1, repeats: 3 }));
});
