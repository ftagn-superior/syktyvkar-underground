import type { GpuTimerStatus } from '../../apps/client/src/diagnostics/gpu-timer';

type TimerExtension = { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number };
type Query = { query: WebGLQuery; frameId: number; issuedAt: number };
export type GpuSample = { frameId: number; ms: number };

export const FRAME_QUERY_CAPACITY = 32;
const MAX_PENDING_MS = 5000;

/** One non-nested TIME_ELAPSED interval per frame, with asynchronous readback. */
export class FrameQueryPool {
  status: GpuTimerStatus = 'unsupported';
  busySkips = 0;
  disjoint = 0;
  expired = 0;
  lostQueries = 0;
  errors = 0;
  conflicts = 0;
  invalidResults = 0;
  private readonly ext: TimerExtension | null;
  private readonly free: WebGLQuery[] = [];
  private readonly queued: Query[] = [];
  private active?: Query;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly clock = () => performance.now(),
  ) {
    try {
      this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
      if (this.ext) {
        this.status = 'collecting';
        if (!this.currentQuery()) gl.getParameter(this.ext.GPU_DISJOINT_EXT);
      }
    } catch {
      this.ext = null;
      this.status = 'error';
      this.errors++;
    }
  }

  get pending(): number {
    return this.queued.length;
  }

  private currentQuery(): WebGLQuery | null {
    return this.gl.getQuery(this.ext!.TIME_ELAPSED_EXT, this.gl.CURRENT_QUERY);
  }

  begin(frameId: number): void {
    if (this.status !== 'collecting') return;
    try {
      if (this.gl.isContextLost()) return this.contextLost();
      if (this.active || this.currentQuery()) {
        this.conflicts++;
        return;
      }
      if (this.queued.length === FRAME_QUERY_CAPACITY) {
        this.busySkips++;
        return;
      }
      const query = this.free.pop() ?? this.gl.createQuery();
      if (!query) {
        this.errors++;
        return;
      }
      this.active = { query, frameId, issuedAt: this.clock() };
      this.gl.beginQuery(this.ext!.TIME_ELAPSED_EXT, query);
    } catch {
      this.fail();
    }
  }

  end(): void {
    if (!this.active) return;
    try {
      if (this.gl.isContextLost()) return this.contextLost();
      const active = this.active;
      if (this.currentQuery() === active.query) {
        this.gl.endQuery(this.ext!.TIME_ELAPSED_EXT);
        this.queued.push(active);
      } else {
        this.conflicts++;
        this.gl.deleteQuery(active.query);
      }
      this.active = undefined;
    } catch {
      this.fail();
    }
  }

  poll(samples: GpuSample[]): void {
    if (this.status !== 'collecting') return;
    try {
      if (this.gl.isContextLost()) return this.contextLost();
      if (this.currentQuery()) {
        this.conflicts++;
        this.discardQueued();
        return;
      }
      if (this.gl.getParameter(this.ext!.GPU_DISJOINT_EXT)) {
        this.disjoint++;
        this.discardQueued();
        return;
      }
      const now = this.clock();
      for (let oldest = this.queued[0]; oldest; oldest = this.queued[0]) {
        const { query, frameId, issuedAt } = oldest;
        if (this.gl.getQueryParameter(query, this.gl.QUERY_RESULT_AVAILABLE)) {
          const ns: unknown = this.gl.getQueryParameter(query, this.gl.QUERY_RESULT);
          if (typeof ns === 'number' && Number.isFinite(ns) && ns >= 0)
            samples.push({ frameId, ms: ns / 1e6 });
          else this.invalidResults++;
          this.free.push(query);
        } else {
          if (now - issuedAt < MAX_PENDING_MS) break;
          this.expired++;
          this.gl.deleteQuery(query);
        }
        this.queued.shift();
      }
    } catch {
      this.fail();
    }
  }

  private discardQueued(): void {
    for (const { query } of this.queued) this.gl.deleteQuery(query);
    this.queued.length = 0;
  }

  contextLost(): void {
    if (this.status === 'disposed' || this.status === 'context-lost') return;
    this.lostQueries += this.queued.length + Number(!!this.active);
    // The old context owns these invalid handles. The next window uses a new pool.
    this.active = undefined;
    this.queued.length = 0;
    this.free.length = 0;
    this.status = 'context-lost';
  }

  private fail(): void {
    this.errors++;
    this.dispose();
    this.status = 'error';
  }

  dispose(): void {
    try {
      if (this.gl.isContextLost()) return this.contextLost();
      if (this.active) {
        if (this.currentQuery() === this.active.query) this.gl.endQuery(this.ext!.TIME_ELAPSED_EXT);
        this.gl.deleteQuery(this.active.query);
      }
      this.discardQueued();
      for (const query of this.free) this.gl.deleteQuery(query);
    } catch {
      this.errors++;
    } finally {
      this.active = undefined;
      this.queued.length = 0;
      this.free.length = 0;
      this.status = 'disposed';
    }
  }
}
