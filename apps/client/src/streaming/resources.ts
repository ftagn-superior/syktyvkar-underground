import {
  decodeGraphicsPack,
  findManifestCell,
  type GraphicsLevel,
  type WorldManifest,
} from '@su/contracts';
import {
  PREPARATION_TIERS,
  tierCounts,
  type PreparationObservation,
  type PreparationPhase,
  type PreparationTrace,
} from '../diagnostics/preparation-trace';

const aborted = () => new DOMException('Resource request cancelled', 'AbortError');
type HttpPhase = Extract<PreparationPhase, 'httpWaitMs' | 'httpMs' | 'verifyMs'>;
type Consumer = {
  resolve: (bytes: Uint8Array) => void;
  reject: (error: unknown) => void;
  detach: () => void;
  observation?: PreparationObservation;
  finishPhase?: () => void;
};
// Leave time for an area failure to reach the server before its preparation deadline.
const RETRY_DELAYS = [500, 1000, 2000, 4000];
type Job = {
  pauses: number;
  timer?: ReturnType<typeof setTimeout>;
  unreachable?: boolean;
  path: string;
  priority: number;
  controller: AbortController;
  consumers: Set<Consumer>;
  enqueuedAt: number;
  startedAt?: number;
  phase?: HttpPhase;
};
/** Session-owned, content-addressed LRU. Contexts never authorize access through cache keys. */
export class VerifiedByteCache {
  private readonly entries = new Map<string, Uint8Array>();
  private bytes = 0;
  private readonly packs = new Map<string, readonly (readonly [string, string])[]>();
  private witnessedFiles = 0;
  private disposed = false;
  constructor(readonly limit = 64 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid byte cache budget');
  }
  get(hash: string): Uint8Array | undefined {
    const value = this.entries.get(hash);
    if (value) {
      this.entries.delete(hash);
      this.entries.set(hash, value);
    }
    return value;
  }
  has(hash: string): boolean {
    return this.entries.has(hash);
  }
  set(hash: string, value: Uint8Array): void {
    if (this.disposed || value.byteLength > this.limit) return;
    this.delete(hash);
    this.entries.set(hash, value);
    this.bytes += value.byteLength;
    while (this.bytes > this.limit) this.delete(this.entries.keys().next().value!);
  }
  delete(hash: string): void {
    const value = this.entries.get(hash);
    if (value) this.bytes -= value.byteLength;
    this.entries.delete(hash);
  }
  hasVerifiedPack(hash: string, manifest: WorldManifest, allowed: ReadonlySet<string>): boolean {
    const entries = this.packs.get(hash);
    if (
      !entries ||
      !entries.every(
        ([path, expected]) =>
          allowed.has(path) &&
          Object.hasOwn(manifest.files, path) &&
          manifest.files[path] === expected &&
          this.has(expected),
      )
    )
      return false;
    this.packs.delete(hash);
    this.packs.set(hash, entries);
    return true;
  }
  rememberVerifiedPack(hash: string, paths: Iterable<string>, manifest: WorldManifest): void {
    const entries = [...paths].map((path) => [path, manifest.files[path]] as const);
    if (this.disposed || entries.length > 4096) return;
    this.witnessedFiles -= this.packs.get(hash)?.length ?? 0;
    this.packs.delete(hash);
    this.packs.set(hash, entries);
    this.witnessedFiles += entries.length;
    // Metadata is bounded independently, and a witness hits only while all bytes
    // still exist in the same session LRU. Never retain old URL generations.
    while (this.packs.size > 128 || this.witnessedFiles > 4096) {
      const oldest = this.packs.keys().next().value!;
      this.witnessedFiles -= this.packs.get(oldest)!.length;
      this.packs.delete(oldest);
    }
  }
  clear(): void {
    this.entries.clear();
    this.packs.clear();
    this.witnessedFiles = 0;
    this.bytes = 0;
  }
  diagnostics() {
    return { cacheBytes: this.bytes, cacheEntries: this.entries.size };
  }
  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
export interface ResourceOptions {
  cache?: VerifiedByteCache;
  fetch?: typeof fetch;
  cacheBytes?: number;
}

/** One immutable world version. Only verified bytes enter the bounded LRU. */
export class VerifiedResources {
  private readonly cache: VerifiedByteCache;
  private readonly ownsCache: boolean;
  private readonly jobs = new Map<string, Job>();
  private readonly fetcher: typeof fetch;
  private readonly packPaths: Set<string>;
  private running = 0;
  private peakRunning = 0;
  private disposed = false;
  private downloads = 0;
  private unavailable = false;
  get needsRetry(): boolean {
    return this.unavailable;
  }
  private retries = 0;
  private cacheHits = 0;
  private responseBodyBytes = 0;
  private readonly http: {
    path: string;
    startedAt: number;
    ms: number;
    status: number;
    bodyBytes: number;
    cache: RequestCache;
    error?: string;
  }[] = [];
  constructor(
    readonly manifest: WorldManifest,
    private readonly baseUrl: string,
    options: ResourceOptions = {},
  ) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.ownsCache = !options.cache;
    this.cache = options.cache ?? new VerifiedByteCache(options.cacheBytes);
    this.packPaths = new Set([
      ...(manifest.graphics?.groups.flatMap((g) => g.far.packs ?? []) ?? []),
      ...(manifest.cells ?? []).flatMap((cell) => [
        ...(cell.graphicsPacks ?? []),
        ...(cell.physicsPacks ?? []),
      ]),
    ]);
  }
  read(
    path: string,
    signal?: AbortSignal,
    priority = 0,
    observation?: PreparationObservation,
  ): Promise<Uint8Array> {
    if (this.disposed || signal?.aborted) return Promise.reject(aborted());
    if (!Object.hasOwn(this.manifest.files, path))
      return Promise.reject(new Error(`Unlisted resource: ${path}`));
    const cached = this.cache.get(this.manifest.files[path]);
    if (cached) {
      this.cacheHits++;
      return Promise.resolve(cached.slice());
    }
    let job = this.jobs.get(path);
    if (!job) {
      if (this.jobs.size >= 512) return Promise.reject(new Error('Resource queue budget exceeded'));
      job = {
        path,
        priority,
        controller: new AbortController(),
        consumers: new Set(),
        enqueuedAt: performance.now(),
        pauses: 0,
        phase: 'httpWaitMs',
      };
      this.jobs.set(path, job);
    }
    job.priority = Math.min(job.priority, priority);
    const selected = job;
    const promise = new Promise<Uint8Array>((resolve, reject) => {
      const cancel = () => {
        selected.consumers.delete(consumer);
        consumer.detach();
        reject(aborted());
        if (!selected.consumers.size) {
          clearTimeout(selected.timer);
          selected.controller.abort();
          if (this.jobs.get(path) === selected) this.jobs.delete(path);
        }
      };
      const consumer: Consumer = {
        resolve,
        reject,
        detach: () => {
          consumer.finishPhase?.();
          signal?.removeEventListener('abort', cancel);
        },
        observation,
        finishPhase: selected.phase ? observation?.trace?.begin(selected.phase) : undefined,
      };
      selected.consumers.add(consumer);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    this.pump();
    return promise;
  }
  /** Packs change transport only: callers can still read every original file after LRU eviction. */
  async prefetchGraphics(
    cellId: string,
    signal?: AbortSignal,
    priority = 0,
    observation?: PreparationObservation,
  ): Promise<void> {
    return this.prefetchPack(cellId, 'graphics', signal, priority, observation);
  }
  /** Original collision files remain the fallback for older manifests and LRU eviction. */
  async prefetchPhysics(
    cellId: string,
    signal?: AbortSignal,
    priority = 0,
    observation?: PreparationObservation,
  ): Promise<void> {
    return this.prefetchPack(cellId, 'physics', signal, priority, observation);
  }
  async prefetchGroup(
    groupId: string,
    level: GraphicsLevel,
    signal?: AbortSignal,
    observation?: PreparationObservation,
  ): Promise<void> {
    const group = this.manifest.graphics?.groups.find((g) => g.groupId === groupId);
    if (!group) throw new Error(`Unknown graphics group: ${groupId}`);
    // Near dependencies are filtered by actual owner-cell member IDs by CellStreamer.
    // Cell packs can contain neighbours and must never be used by a far request.
    if (level === 'near') return;
    const allowed = new Set(group.far.resources.flatMap((r) => [r.modelFile, r.partsFile]));
    for (const pack of group.far.packs ?? []) {
      const entries = decodeGraphicsPack(await this.read(pack, signal, 0, observation));
      for (const [path, bytes] of entries) {
        if (
          !allowed.has(path) ||
          (await this.digest(bytes, observation?.trace)) !== this.manifest.files[path]
        )
          throw new Error('Invalid far pack entry');
      }
      signal?.throwIfAborted();
      for (const [path, bytes] of entries) this.cacheVerified(path, bytes.slice());
    }
  }
  private async prefetchPack(
    cellId: string,
    kind: 'graphics' | 'physics',
    signal?: AbortSignal,
    priority = 0,
    observation?: PreparationObservation,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) throw aborted();
    const cell = findManifestCell(this.manifest, cellId);
    if (!cell) throw new Error(`Unknown ${kind} cell: ${cellId}`);
    const packs = kind === 'graphics' ? cell.graphicsPacks : cell.physicsPacks;
    if (!packs?.length) return;
    const allowed = new Set(
      cell.assetIds.flatMap((id) => {
        const asset = this.manifest.assets[id];
        return kind === 'physics'
          ? [asset.collisionFile]
          : asset.modelFile
            ? [asset.modelFile, asset.partsFile]
            : [asset.partsFile];
      }),
    );
    for (const pack of packs) {
      if ([...allowed].every((path) => this.cache.has(this.manifest.files[path]))) break;
      if (this.cache.hasVerifiedPack(this.manifest.files[pack], this.manifest, allowed)) continue;
      const entries = decodeGraphicsPack(await this.read(pack, signal, priority, observation));
      // Validate the entire envelope before adding anything to the asset cache.
      for (const [path, bytes] of entries) {
        if (this.disposed || signal?.aborted) throw aborted();
        if (!allowed.has(path)) throw new Error(`Unexpected ${kind} pack entry: ${path}`);
        if ((await this.digest(bytes, observation?.trace)) !== this.manifest.files[path])
          throw new Error(`${kind} pack entry SHA-256 mismatch: ${path}`);
      }
      if (this.disposed || signal?.aborted) throw aborted();
      this.cache.rememberVerifiedPack(this.manifest.files[pack], entries.keys(), this.manifest);
      for (const [path, bytes] of entries) {
        this.cacheVerified(path, bytes.slice());
        // A neighboring cell may already be waiting for this same individual file.
        const job = this.jobs.get(path);
        if (!job) continue;
        this.jobs.delete(path);
        clearTimeout(job.timer);
        job.controller.abort();
        for (const consumer of job.consumers) {
          consumer.detach();
          consumer.resolve(bytes.slice());
        }
        job.consumers.clear();
      }
    }
  }
  private cacheVerified(path: string, bytes: Uint8Array): void {
    this.cache.set(this.manifest.files[path], bytes);
  }
  private pump() {
    while (!this.disposed && this.running < 4) {
      const job = [...this.jobs.values()]
        .filter((item) => item.startedAt === undefined && item.timer === undefined)
        .sort((a, b) => a.priority - b.priority)[0];
      if (!job) break;
      job.startedAt = performance.now();
      this.running++;
      this.peakRunning = Math.max(this.peakRunning, this.running);
      void this.download(job)
        .then(
          (bytes) => {
            if (this.jobs.get(job.path) === job) this.jobs.delete(job.path);
            if (this.disposed || job.controller.signal.aborted) return;
            // Only extracted files occupy the LRU; retaining envelopes would double raw memory.
            if (!this.packPaths.has(job.path)) this.cacheVerified(job.path, bytes);
            for (const consumer of job.consumers) {
              consumer.detach();
              consumer.resolve(bytes.slice());
            }
          },
          (error: unknown) => {
            if (job.unreachable && !job.controller.signal.aborted && !this.disposed) {
              if (job.pauses < RETRY_DELAYS.length) {
                // Release the HTTP slot during backoff and spread simultaneous reconnects.
                job.startedAt = undefined;
                this.setPhase(job, 'httpWaitMs');
                const delay = RETRY_DELAYS[job.pauses++] * (0.75 + Math.random() / 2);
                job.timer = setTimeout(() => {
                  job.timer = undefined;
                  this.pump();
                }, delay);
                return;
              }
              this.unavailable = true;
            }
            if (this.jobs.get(job.path) === job) this.jobs.delete(job.path);
            for (const consumer of job.consumers) {
              consumer.detach();
              consumer.reject(error);
            }
          },
        )
        .finally(() => {
          if (this.jobs.get(job.path) !== job) job.consumers.clear();
          this.running--;
          this.pump();
        });
    }
  }
  /** A successful discovery or a manual retry wakes pending reads immediately. */
  retry(): void {
    this.unavailable = false;
    for (const job of this.jobs.values()) {
      if (job.timer === undefined) continue;
      clearTimeout(job.timer);
      job.timer = undefined;
      job.pauses = 0;
    }
    this.pump();
  }
  private setPhase(job: Job, phase?: HttpPhase) {
    job.phase = phase;
    for (const consumer of job.consumers) {
      consumer.finishPhase?.();
      consumer.finishPhase = phase ? consumer.observation?.trace?.begin(phase) : undefined;
    }
  }
  private async download(job: Job): Promise<Uint8Array> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (job.controller.signal.aborted) throw aborted();
      job.unreachable = false;
      this.downloads++;
      const sample = {
        path: job.path,
        startedAt: performance.now(),
        ms: 0,
        status: 0,
        bodyBytes: 0,
        cache: (attempt ? 'reload' : 'default') as RequestCache,
        error: undefined as string | undefined,
      };
      let bytes: Uint8Array;
      this.setPhase(job, 'httpMs');
      try {
        const response = await this.fetcher(`${this.baseUrl}${job.path}`, {
          signal: job.controller.signal,
          cache: sample.cache,
        });
        sample.status = response.status;
        if (!response.ok) throw new Error(`Resource HTTP ${response.status}: ${job.path}`);
        bytes = new Uint8Array(await response.arrayBuffer());
        sample.bodyBytes = bytes.byteLength;
        this.responseBodyBytes += bytes.byteLength;
      } catch (error) {
        job.unreachable = error instanceof TypeError || [502, 503, 504].includes(sample.status);
        sample.error = String(error);
        throw error;
      } finally {
        this.setPhase(job);
        sample.ms = performance.now() - sample.startedAt;
        this.http.push(sample);
        if (this.http.length > 256) this.http.shift();
      }
      if (bytes.byteLength > 8 * 1024 * 1024)
        throw new Error(`Resource byte budget exceeded: ${job.path}`);
      this.setPhase(job, 'verifyMs');
      let hash: string;
      try {
        hash = await this.digest(bytes);
      } finally {
        this.setPhase(job);
      }
      if (hash === this.manifest.files[job.path]) return bytes;
      if (!attempt) this.retries++;
    }
    throw new Error(`Resource version/SHA-256 mismatch: ${job.path}`);
  }
  private async digest(bytes: Uint8Array, trace?: PreparationTrace): Promise<string> {
    const finish = trace?.begin('verifyMs');
    try {
      const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes).buffer);
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    } finally {
      finish?.();
    }
  }
  invalidate(path: string) {
    if (Object.hasOwn(this.manifest.files, path)) this.cache.delete(this.manifest.files[path]);
  }
  counters() {
    return {
      ...this.cache.diagnostics(),
      pending: this.jobs.size,
      httpActive: this.running,
      httpPeak: this.peakRunning,
      downloads: this.downloads,
      integrityRetries: this.retries,
      cacheHits: this.cacheHits,
      responseBodyBytes: this.responseBodyBytes,
    };
  }
  queueSample() {
    const httpPendingByTier = tierCounts();
    const now = performance.now();
    let httpQueued = 0;
    let oldestHttpQueuedMs = 0;
    for (const job of this.jobs.values()) {
      if (job.startedAt !== undefined) continue;
      httpQueued++;
      oldestHttpQueuedMs = Math.max(oldestHttpQueuedMs, now - job.enqueuedAt);
      const consumers = [...job.consumers];
      const tier = PREPARATION_TIERS.find((candidate) =>
        consumers.some((consumer) => consumer.observation?.tier === candidate),
      );
      if (tier) httpPendingByTier[tier]++;
    }
    return { httpQueued, oldestHttpQueuedMs, httpPendingByTier };
  }
  diagnostics() {
    return {
      ...this.counters(),
      byteDefinition:
        'Decoded HTTP resource bodies, including retries; not compressed transfer or WebSocket bytes.',
      http: this.http.slice(),
    };
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.controller.abort();
      for (const consumer of job.consumers) {
        consumer.detach();
        consumer.reject(aborted());
      }
      job.consumers.clear();
    }
    this.jobs.clear();
    if (this.ownsCache) this.cache.clear();
  }
}
