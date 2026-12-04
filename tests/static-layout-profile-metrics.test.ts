import { describe, expect, it } from 'vitest';
import type { LayoutEditTrace } from '../apps/client/src/diagnostics/layout-profile.js';
import {
  browserMetrics,
  encodedResponseBytes,
  summarize,
} from './helpers/static-layout-profile-metrics.js';

const trace: LayoutEditTrace = {
  operationId: 'edit',
  revision: 3,
  worldEpoch: 'world',
  receivedAt: 3005,
  swappedAt: 3020,
  readyAt: 3040,
  controlsAt: 3039,
  firstFrameAt: 3060,
  resultAt: 3010,
  appearMs: 300,
  manifestMs: 4,
  headerMs: 1,
  snapshotWaitMs: 0,
  cellsMs: 3,
  groupsWaitMs: 1,
  groupsMs: 2,
  adoptWaitMs: 1,
  swapMs: 1,
};
describe('layout profile windows', () => {
  it('keeps the first render, readiness and input distinct, including a render after acknowledgement', () => {
    const frames = Array.from({ length: 83 }, (_, n) => n * 50).filter((t) => t !== 3100);
    const { values, windows } = browserMetrics(trace, frames, 3000, 2999, 'author', true, true);
    expect(values.confirmToFirstFrameMs).toBe(61);
    expect(values.updateToReadyMs).toBe(35);
    expect(values.confirmToControlsMs).toBe(40);
    expect(values.estimatedConfirmToFullyVisibleMs).toBe(361);
    expect(windows.operation.longFrames).toEqual([{ at: 3150, ms: 100 }]);
    expect(windows.control).toMatchObject({
      start: 1960,
      end: 3000,
      longFrames: [],
      complete: true,
    });
  });
  it('requires complete measured windows and reports an empty frame sample explicitly', () => {
    expect(() =>
      browserMetrics(trace, [2500, 4200], 3000, 2999, 'observer-1', false, true),
    ).toThrow(/cover/);
    const { values } = browserMetrics(trace, [1000, 4200], 3000, 2999, 'observer-1', false, true);
    expect(values.frameP95Ms).toBeNull();
    expect(summarize([values])['frameP95Ms']).toEqual({
      samples: 0,
      p50: null,
      p90: null,
      max: null,
    });
    expect(summarize([1, 2, 4, 8, 9].map((ms) => ({ ms }))).ms).toMatchObject({
      samples: 5,
      p50: 4,
      p90: 9,
      max: 9,
    });
  });
});

it('retains the encoded representation length when Chromium reports a cache hit', () => {
  expect(encodedResponseBytes(-560, 490)).toBe(490);
  expect(encodedResponseBytes(0, 490)).toBe(490);
  expect(encodedResponseBytes(482, 490)).toBe(482);
});
