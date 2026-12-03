import { expect, it, vi } from 'vitest';
import { FRAME_QUERY_CAPACITY, FrameQueryPool, type GpuSample } from './frame-queries';

function fixture() {
  const ext = { TIME_ELAPSED_EXT: 1, GPU_DISJOINT_EXT: 2 };
  type Query = { available: boolean; ns: number };
  const queries: Query[] = [];
  const state = { now: 0, current: null as Query | null, lost: false, disjoint: false };
  const gl = {
    CURRENT_QUERY: 3,
    QUERY_RESULT_AVAILABLE: 4,
    QUERY_RESULT: 5,
    getExtension: () => ext,
    getQuery: () => state.current,
    isContextLost: () => state.lost,
    getParameter() {
      const { disjoint } = state;
      state.disjoint = false;
      return disjoint;
    },
    createQuery: vi.fn(() => {
      const query = { available: false, ns: 2e6 };
      queries.push(query);
      return query;
    }),
    beginQuery: vi.fn((_target: number, query: Query) => {
      expect(state.current).toBeNull();
      query.available = false;
      state.current = query;
    }),
    endQuery: vi.fn(() => {
      expect(state.current).not.toBeNull();
      state.current = null;
    }),
    getQueryParameter: vi.fn((query: Query, key: number) => {
      if (key === gl.QUERY_RESULT_AVAILABLE) return query.available;
      expect(query.available).toBe(true);
      return query.ns;
    }),
    deleteQuery: vi.fn(),
  };
  const pool = new FrameQueryPool(gl as unknown as WebGL2RenderingContext, () => state.now);
  const samples: GpuSample[] = [];
  const issue = (frameId: number) => {
    pool.begin(frameId);
    pool.end();
  };
  return { gl, pool, samples, state, queries, issue };
}

it('queues at most 32 ended intervals, drains them in order and reuses resolved queries', () => {
  const { gl, pool, samples, queries, issue } = fixture();
  expect(FRAME_QUERY_CAPACITY).toBe(32);
  for (let frameId = 1; frameId <= 33; frameId++) issue(frameId);
  expect(pool.pending).toBe(32);
  expect(pool.busySkips).toBe(1);
  expect(gl.createQuery).toHaveBeenCalledTimes(32);
  queries[1].available = true;
  pool.poll(samples);
  expect(samples).toEqual([]);
  expect(gl.getQueryParameter).toHaveBeenCalledExactlyOnceWith(
    queries[0],
    gl.QUERY_RESULT_AVAILABLE,
  );
  queries[0].available = true;
  pool.poll(samples);
  expect(samples).toEqual([
    { frameId: 1, ms: 2 },
    { frameId: 2, ms: 2 },
  ]);
  expect(pool.pending).toBe(30);
  issue(34);
  expect(gl.createQuery).toHaveBeenCalledTimes(32);
  pool.dispose();
  expect(pool.pending).toBe(0);
  expect(gl.deleteQuery).toHaveBeenCalledTimes(32);
  expect(new Set(gl.deleteQuery.mock.calls.map(([query]) => query)).size).toBe(32);
});

it('drops queued queries on disjoint and can collect a fresh interval afterwards', () => {
  const { gl, pool, samples, queries, state, issue } = fixture();
  issue(1);
  issue(2);
  queries[0].available = true;
  state.disjoint = true;
  pool.poll(samples);
  expect(pool.disjoint).toBe(1);
  expect(pool.pending).toBe(0);
  expect(gl.deleteQuery).toHaveBeenCalledTimes(2);
  expect(samples).toEqual([]);
  issue(3);
  queries[2].available = true;
  pool.poll(samples);
  expect(samples).toEqual([{ frameId: 3, ms: 2 }]);
  pool.dispose();
});

it('expires stalled queries and rejects available results with invalid values', () => {
  const { gl, pool, samples, queries, state, issue } = fixture();
  issue(1);
  issue(2);
  state.now = 5000;
  queries[1].available = true;
  queries[1].ns = NaN;
  pool.poll(samples);
  expect(pool.expired).toBe(1);
  expect(pool.invalidResults).toBe(1);
  expect(gl.deleteQuery).toHaveBeenCalledExactlyOnceWith(queries[0]);
  expect(pool.pending).toBe(0);
  expect(samples).toEqual([]);
  pool.dispose();
});

it('forgets active and queued handles on context loss and leaves restoration to a fresh pool', () => {
  const { gl, pool, samples, queries, state, issue } = fixture();
  issue(1);
  pool.begin(2);
  state.lost = true;
  state.current = null;
  pool.end();
  expect(pool.status).toBe('context-lost');
  expect(pool.lostQueries).toBe(2);
  expect(pool.pending).toBe(0);
  pool.poll(samples);
  pool.dispose();
  expect(gl.endQuery).toHaveBeenCalledTimes(1);
  expect(gl.deleteQuery).not.toHaveBeenCalled();

  state.lost = false;
  const fresh = new FrameQueryPool(gl as unknown as WebGL2RenderingContext);
  fresh.begin(3);
  fresh.end();
  queries[2].available = true;
  fresh.poll(samples);
  expect(samples).toEqual([{ frameId: 3, ms: 2 }]);
  fresh.dispose();
});

it('leaves a foreign TIME_ELAPSED query alone', () => {
  const { gl, pool, state } = fixture();
  state.current = { available: false, ns: 0 };
  pool.begin(1);
  expect(pool.conflicts).toBe(1);
  pool.dispose();
  expect(gl.beginQuery).not.toHaveBeenCalled();
  expect(gl.endQuery).not.toHaveBeenCalled();
  expect(gl.deleteQuery).not.toHaveBeenCalled();
});

it('cleans up a WebGL query allocation when beginning it throws', () => {
  const { gl, pool, queries } = fixture();
  gl.beginQuery.mockImplementationOnce(() => {
    throw new Error('test query failure');
  });
  pool.begin(1);
  expect(pool.status).toBe('error');
  expect(pool.errors).toBe(1);
  expect(pool.pending).toBe(0);
  expect(gl.deleteQuery).toHaveBeenCalledExactlyOnceWith(queries[0]);
  expect(gl.endQuery).not.toHaveBeenCalled();
});
