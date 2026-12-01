import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import type { Probe } from './metrics.js';

it('polls GPU queries asynchronously, invalidates pending disjoint queries and resumes after context loss', () => {
  let now = 0,
    disjoint = false,
    available = false,
    isLost = false,
    active: object | null = null;
  let next: ((at: number) => void) | undefined;
  let resultReads = 0;
  const gl = {
    CURRENT_QUERY: 1,
    QUERY_RESULT_AVAILABLE: 2,
    QUERY_RESULT: 3,
    getExtension: () => ({ GPU_DISJOINT_EXT: 4, TIME_ELAPSED_EXT: 5 }),
    isContextLost: () => isLost,
    getParameter: () => {
      const value = disjoint;
      disjoint = false;
      return value;
    },
    createQuery: () => ({}),
    deleteQuery: () => {},
    beginQuery: (_target: number, query: object) => {
      active = query;
    },
    getQuery: () => active,
    endQuery: () => {
      active = null;
    },
    getQueryParameter: (_query: object, key: number) => {
      if (key === 2) return available;
      expect(available).toBe(true);
      resultReads++;
      return 2_500_000;
    },
  };
  class Canvas extends EventTarget {
    id = 'world';
    getContext(_kind: string) {
      return gl;
    }
  }
  const window = Object.assign(new EventTarget(), {
    requestAnimationFrame: (then: (at: number) => void) => {
      next = then;
    },
    __SU_PERF_CITY__: null as null | { stop: () => void; snapshot: () => Probe },
  });
  runInNewContext(readFileSync(new URL('./page-probe.js', import.meta.url), 'utf8'), {
    window,
    HTMLCanvasElement: Canvas,
    PerformanceObserver: { supportedEntryTypes: [] },
    performance: { now: () => now },
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    document: Object.assign(new EventTarget(), { hidden: false }),
  });
  const canvas = new Canvas();
  canvas.getContext('webgl2');
  const tick = () => {
    now += 16;
    window.requestAnimationFrame(() => {
      now += 1;
    });
    next!(now);
  };
  tick();
  tick();
  expect(resultReads).toBe(0);
  disjoint = true;
  tick();
  available = true;
  tick();
  isLost = true;
  canvas.dispatchEvent(new Event('webglcontextlost'));
  tick();
  isLost = false;
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  tick();
  window.__SU_PERF_CITY__!.stop();
  tick();
  const result = window.__SU_PERF_CITY__!.snapshot();
  expect(
    result.frames.flatMap((frame) => frame.callbacks.map((callback) => callback.gpuStatus)),
  ).toEqual(['disjoint', 'disjoint', 'valid', 'contextLost', 'noContext', 'valid']);
  expect(result.frames[2].callbacks[0].gpuMs).toBe(2.5);
  expect(result).toMatchObject({ lost: 1, disjointEvents: 1 });
});
