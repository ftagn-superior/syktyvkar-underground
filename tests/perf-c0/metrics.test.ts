import { expect, it } from 'vitest';
import { bracketDelta, coverage, distribution, layerOrder } from './metrics';

it('clips mesh bounds to the viewport and keeps overlap separate from coverage', () => {
  const result = coverage(
    [
      { left: -1, top: -1, right: 0.75, bottom: 1 },
      { left: 0.5, top: 0, right: 3, bottom: 1 },
      { left: 2, top: 0, right: 3, bottom: 1 },
    ],
    4,
    2,
  );
  expect(result).toMatchObject({ coveredPercent: 100, overlapPercent: 25, meanAabbsPerCell: 1.25 });
});

it('preserves missing timings and measures a signed delta against the bracketing baselines', () => {
  expect(distribution([])).toMatchObject({ n: 0, p50: null, p95: null });
  expect(bracketDelta(11, null, 13)).toBeNull();
  expect(bracketDelta(11, 13, 13)).toEqual({
    baselineMs: 12,
    offMs: 13,
    deltaMs: -1,
    baselineDriftMs: 2,
  });
  expect(layerOrder(['sky-clear', 'terrain'], 1)).toEqual([
    'baseline',
    'terrain',
    'sky-clear',
    'baseline',
  ]);
});
