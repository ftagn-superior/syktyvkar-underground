import assert from 'node:assert/strict';
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}
function statistics(sets) {
  const all = sets.flat().sort((a, b) => a - b);
  const medians = sets.map(median);
  return {
    n: all.length,
    median: median(all),
    p95: all[Math.ceil(0.95 * all.length) - 1],
    min: Math.min(...medians),
    max: Math.max(...medians),
    medians,
  };
}

// Pair by run, half and position within block. There are no differences
// of pooled percentiles and no comparisons between throttle rates.
function paired(runs, metric) {
  function delta(a, b) {
    const sets = [];
    for (const { blocks } of runs) {
      const samples = [];
      for (const mirror of [false, true]) {
        const left = blocks[mirror ? 5 - a : a].frames;
        const right = blocks[mirror ? 5 - b : b].frames;
        for (const [j, l] of left.entries()) samples.push(l[metric] - right[j][metric]);
      }
      sets.push(samples);
    }
    return statistics(sets);
  }
  return { detail: delta(1, 0), lod: delta(2, 0), difference: delta(2, 1) };
}
export function summarize(bench) {
  const table = [];
  assert.ok(bench.repeats >= 3);
  for (const count of [10, 100, 500])
    for (const rate of [1, 4]) {
      const runs = bench.runs.filter((r) => r.count === count && r.rate === rate);
      assert.equal(runs.length, bench.repeats);
      assert.equal(new Set(runs.map((r) => r.repeat)).size, bench.repeats);
      for (const run of runs) {
        assert.deepEqual(
          run.blocks.map((b) => b.mode),
          ['empty', 'detail', 'lod', 'lod', 'detail', 'empty'],
        );
        for (const { frames } of run.blocks) {
          assert.equal(frames.length, bench.samples);
          assert.ok(
            frames.every((f) => Number.isFinite(f.threadUs) && Number.isFinite(f.submitUs)),
          );
        }
      }
      const row = {
        count,
        rate,
        threadUs: paired(runs, 'threadUs'),
        submitUs: paired(runs, 'submitUs'),
      };
      if (runs.every((r) => r.blocks.every((b) => b.frames.every((f) => Number.isFinite(f.gpuNs)))))
        row.gpuNs = paired(runs, 'gpuNs');
      table.push(row);
    }
  return table;
}
