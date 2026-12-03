import type { SessionHistory } from '../../apps/client/src/diagnostics/session-history.js';
import {
  PREPARATION_TIERS,
  type TierCounts,
} from '../../apps/client/src/diagnostics/preparation-trace.js';
import type { WorldView } from '../../apps/client/src/rendering/world-view.js';

export type History = ReturnType<SessionHistory['snapshot']>;
export type Observation = History['events']['records'][number];
export type Position = { x: number; y: number; z: number };
export type Marker = { atMs: number; utcMs: number; position: Position | null };
export type CameraSample = ReturnType<WorldView['performanceCamera']>;
export type MemorySample = Partial<ReturnType<WorldView['performanceMemory']>> & {
  jsHeapBytes: number | null;
  near: number | null;
};
export type Window = {
  name: string;
  derivedFrom?: string;
  start: Marker;
  end: Marker;
  keys: string[];
  requestedMs: number;
  keyHoldWallMs: number | null;
  turn?: {
    targetDeg: number;
    observedDeg: number;
    wallMs: number;
    corrections?: number;
    start: CameraSample;
    end: CameraSample;
  };
  memory?: MemorySample | null;
};
export const isMovement = (keys: string[]) => keys.some((key) => /^Key[WASD]$/.test(key));
export const isPass = (window: Window) => window.keys.length > 0 || !!window.turn;
export type GpuStatus =
  | 'valid'
  | 'notIssued'
  | 'disjoint'
  | 'expired'
  | 'contextLost'
  | 'invalid'
  | 'queryConflict'
  | 'pendingAtEnd'
  | 'unsupported'
  | 'noContext'
  | 'unmatched';
export type Probe = {
  frames: {
    timestamp: number;
    callbacks: {
      startMs: number;
      endMs: number;
      gpuMs: number | null;
      gpuStatus: GpuStatus;
    }[];
  }[];
  longTasks: { startTime: number; duration: number }[] | null;
  viewports: { atMs: number; width: number; height: number; dpr: number; hidden: boolean }[];
  lost: number;
  disjointEvents: number;
  buffer: { width: number; height: number } | null;
};
export type Frame = {
  frameId: number;
  atMs: number;
  intervalMs: number | null;
  workElapsedMs: number | null;
  renderSubmitMs: number | null;
  reconcileMs: number | null;
  reconcileGateMs: number | null;
  reconcileSlices: number | null;
  reconcilePauseSync: boolean;
  planningMs: number | null;
  planningEarlyElapsedMs: number | null;
  selectionPasses: number | null;
  groupEvaluations: number | null;
  coverageBuilds: number | null;
  coverageRevisionSteps: number | null;
  graphicsFrameCalls: number | null;
  projectionRebuilds: number | null;
  cameraMatrixReads: number | null;
  viewportReads: number | null;
  outcome: string;
  phase: string;
  callbackMs: number | null;
  rafIntervalMs: number | null;
  gpuMs: number | null;
  gpuStatus: GpuStatus | null;
  window: string;
} & RenderWork;
export const renderWorkColumns = [
  'effectsCreated',
  'effectsCreatedMs',
  'depthEffectsCreated',
  'depthEffectsCreatedMs',
  'staticShadowMs',
  'staticRefresh',
  'staticIncomplete',
  'shownRadius',
  'readyRadius',
] as const satisfies readonly History['frames']['columns'][number][];
type RenderWork = Record<(typeof renderWorkColumns)[number], number | null>;
export type Span = { startMs: number; endMs: number };
const pauseNumberFields = [
  'blockingCells',
  'blockingGroups',
  'oldestBlockerAgeMs',
  'resyncRoundTripMs',
  'resyncTickWaitMs',
  'resyncAfterReadyMs',
  'criticalReadyToResumeMs',
] as const;
const pauseTextFields = ['blockedBy', 'oldestBlockerId', 'oldestBlockerStage'] as const;
export type Pause = Span & {
  reason: string | null;
  openEnded: boolean;
  prepareToResumeMs?: number;
  preparedDuringPause?: boolean;
} & Partial<Record<(typeof pauseNumberFields)[number], number>> &
  Partial<Record<(typeof pauseTextFields)[number], string>>;
const spanOf = (window: Window) => ({ startMs: window.start.atMs, endMs: window.end.atMs });
const inside = (at: number, span: Span) => at >= span.startMs && at < span.endMs;
export const overlap = (a: Span, b: Span) =>
  Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export function stats(values: (number | null | undefined)[]) {
  const valuesSorted = values
    .filter((x): x is number => x != null && Number.isFinite(x))
    .sort((a, b) => a - b);
  const n = valuesSorted.length;
  const percentile = (q: number) => {
    if (!n) return null;
    const i = (n - 1) * q;
    const lo = valuesSorted[Math.floor(i)],
      hi = valuesSorted[Math.ceil(i)];
    return lo + (hi - lo) * (i % 1);
  };
  return {
    n,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: valuesSorted.at(-1) ?? null,
    min: valuesSorted[0] ?? null,
    mean: n ? sum(valuesSorted) / n : null,
  };
}

function unique<T>(items: T[], key: (item: T) => number) {
  return [...new Map(items.map((item) => [key(item), item])).values()].sort(
    (a, b) => key(a) - key(b),
  );
}

function clockCoverage(ranges: Span[], target: Span) {
  let through = target.startMs;
  for (const range of ranges.sort((a, b) => a.startMs - b.startMs)) {
    if (range.startMs > through) break;
    through = Math.max(through, range.endMs);
  }
  return through >= target.endMs;
}
const numberField = (fields: Observation['fields'], key: keyof Observation['fields']) => {
  const value = fields[key];
  return typeof value === 'number' ? value : undefined;
};

function pauseFields(fields: Observation['fields']) {
  const details: Partial<Pause> = {};
  for (const key of pauseNumberFields) {
    const value = numberField(fields, key);
    if (value !== undefined) details[key] = value;
  }
  for (const key of pauseTextFields) {
    const value = fields[key];
    if (typeof value === 'string') details[key] = value;
  }
  return details;
}

function readPauses(records: Observation[], endMs: number) {
  const pauses: Pause[] = [];
  let open: Observation | undefined;
  for (const record of records) {
    if (record.name !== 'prediction.pause') continue;
    const reason = typeof record.fields.reason === 'string' ? record.fields.reason : null;
    if (record.startMs === undefined) open = record;
    else {
      const prepareToResumeMs = record.fields.prepareToResumeMs;
      const preparedDuringPause = record.fields.preparedDuringPause;
      pauses.push({
        ...(open && open.fields.reason === record.fields.reason ? pauseFields(open.fields) : {}),
        ...pauseFields(record.fields),
        startMs: record.startMs,
        endMs: record.atMs,
        reason,
        openEnded: false,
        ...(typeof prepareToResumeMs === 'number' ? { prepareToResumeMs } : {}),
        ...(typeof preparedDuringPause === 'boolean' ? { preparedDuringPause } : {}),
      });
      open = undefined;
    }
  }
  if (open && endMs > open.atMs)
    pauses.push({
      ...pauseFields(open.fields),
      startMs: open.atMs,
      endMs,
      openEnded: true,
      reason: typeof open.fields.reason === 'string' ? open.fields.reason : null,
    });
  return pauses;
}

function matchFrames(histories: History[], windows: Window[], probe: Probe | null) {
  const byId = new Map<
    number,
    Omit<Frame, 'callbackMs' | 'gpuMs' | 'gpuStatus' | 'rafIntervalMs' | 'window'>
  >();
  for (const { frames } of histories) {
    const index = (name: History['frames']['columns'][number]) => frames.columns.indexOf(name);
    const id = index('frameId'),
      at = index('atMs'),
      interval = index('intervalMs');
    const work = index('workElapsedMs'),
      submit = index('renderSubmitElapsedMs');
    const reconcile = index('reconcileElapsedMs'),
      gate = index('reconcileGateElapsedMs'),
      slices = index('reconcileSlices'),
      pauseSync = index('reconcilePauseSync');
    const planning = index('planningElapsedMs'),
      outcome = index('renderOutcome'),
      phase = index('phase');
    const calls = index('graphicsFrameCalls'),
      builds = index('projectionRebuilds'),
      matrices = index('cameraMatrixReads'),
      viewport = index('viewportReads');
    const early = index('planningEarlyElapsedMs'),
      passes = index('selectionPasses'),
      evaluations = index('groupEvaluations'),
      coverage = index('coverageBuilds'),
      revisions = index('coverageRevisionSteps');
    const renderWork = renderWorkColumns.map((key) => [key, index(key)] as const);
    for (const row of frames.samples) {
      byId.set(row[id]!, {
        ...(Object.fromEntries(renderWork.map(([key, i]) => [key, row[i] ?? null])) as RenderWork),
        frameId: row[id]!,
        atMs: row[at]!,
        intervalMs: row[interval],
        workElapsedMs: row[work],
        renderSubmitMs: row[submit],
        reconcileMs: row[reconcile] ?? null,
        reconcileGateMs: row[gate] ?? null,
        reconcileSlices: row[slices] ?? null,
        reconcilePauseSync: row[pauseSync] === 1,
        planningMs: row[planning],
        planningEarlyElapsedMs: row[early] ?? null,
        selectionPasses: row[passes] ?? null,
        groupEvaluations: row[evaluations] ?? null,
        coverageBuilds: row[coverage] ?? null,
        coverageRevisionSteps: row[revisions] ?? null,
        graphicsFrameCalls: row[calls] ?? null,
        projectionRebuilds: row[builds] ?? null,
        cameraMatrixReads: row[matrices] ?? null,
        viewportReads: row[viewport] ?? null,
        outcome: frames.renderOutcomes[row[outcome]!] ?? 'unknown',
        phase: frames.phases[row[phase]!] ?? 'unknown',
      });
    }
  }
  let cursor = 0;
  const frames: Frame[] = [];
  const probeFrames = probe?.frames ?? [];
  for (const frame of [...byId.values()].sort((a, b) => a.frameId - b.frameId)) {
    const window = windows.find((w) => inside(frame.atMs, spanOf(w)));
    if (!window) continue;
    while ((probeFrames[cursor]?.callbacks.at(-1)?.endMs ?? Infinity) < frame.atMs - 0.001)
      cursor++;
    const candidate = probeFrames[cursor];
    const matched = candidate?.callbacks.some(
      (c) => frame.atMs >= c.startMs - 0.001 && frame.atMs <= c.endMs + 0.001,
    )
      ? candidate
      : null;
    const statuses = matched?.callbacks.map((c) => c.gpuStatus);
    const status = !statuses
      ? 'unmatched'
      : statuses.includes('disjoint')
        ? 'disjoint'
        : (statuses.find((status) => status !== 'valid') ?? 'valid');
    frames.push({
      ...frame,
      window: window.name,
      rafIntervalMs:
        matched && cursor ? matched.timestamp - probeFrames[cursor - 1].timestamp : null,
      callbackMs: matched ? sum(matched.callbacks.map((c) => c.endMs - c.startMs)) : null,
      gpuStatus: probe && frame.outcome === 'rendered' ? status : null,
      gpuMs:
        status === 'valid' && frame.outcome === 'rendered'
          ? sum(matched!.callbacks.map((c) => c.gpuMs!))
          : null,
    });
  }
  return frames;
}

const preparationFields = [
  'slotWaitMs',
  'gateWaitMs',
  'httpWaitMs',
  'httpMs',
  'verifyMs',
  'decodeMs',
  'compileMs',
  'warmMs',
  'sharedWaitMs',
] as const;
const activationFields = ['jobAgeMs', 'preparedToAttachMs', 'attachMs', 'slices'] as const;

function summarizeFields<K extends keyof Observation['fields']>(
  records: Observation[],
  keys: readonly K[],
) {
  return Object.fromEntries(
    keys.map((key) => [key, stats(records.map(({ fields }) => numberField(fields, key)))]),
  ) as Record<K, ReturnType<typeof stats>>;
}

function summarizeReasons(records: Observation[], key: 'abortReason' | 'rollbackReason') {
  const reasons = new Map<string, { count: number; wastedMs: number; rollbackMs: number }>();
  for (const { fields } of records) {
    const reason = fields[key];
    if (typeof reason !== 'string') continue;
    const count = reasons.get(reason) ?? { count: 0, wastedMs: 0, rollbackMs: 0 };
    count.count++;
    count.wastedMs += numberField(fields, 'wastedMs') ?? 0;
    count.rollbackMs += numberField(fields, 'rollbackMs') ?? 0;
    reasons.set(reason, count);
  }
  return Object.fromEntries(reasons);
}

function streamingSummary(events: Observation[], samples: Observation[], span: Span) {
  // Attribute each job once, to the window in which it settles or commits.
  const preparations: Observation[] = [],
    handoffs: Observation[] = [];
  for (const event of events) {
    if (!inside(event.atMs, span)) continue;
    if (event.name === 'group.prepare' || event.name === 'cell.prepare') preparations.push(event);
    else if (
      event.name === 'group.adopt' ||
      (event.name === 'group.handoff' && event.fields.handoffComplete === true)
    )
      handoffs.push(event);
  }
  const queue = samples.filter((s) => inside(s.atMs, span));
  const queuePeak = (
    key: 'slotActiveByTier' | 'slotPendingByTier' | 'publicationActiveByTier' | 'httpPendingByTier',
  ) => {
    const values = queue.flatMap(({ fields }) => fields[key] ?? []);
    return {
      total: stats(values.map((counts) => sum(Object.values(counts)))).max,
      byTier: Object.fromEntries(
        PREPARATION_TIERS.map((tier) => [tier, stats(values.map((counts) => counts[tier])).max]),
      ) as Record<keyof TierCounts, number | null>,
    };
  };
  const byTier = PREPARATION_TIERS.flatMap((tier) => {
    const jobs = preparations.filter(({ fields }) => fields.tier === tier);
    const commits = handoffs.filter(
      ({ fields }) => fields.tier === tier && fields.stage === 'commit' && fields.ok === true,
    );
    if (!jobs.length && !commits.length) return [];
    const kinds = ['cell', 'near', 'far', 'publication'] as const;
    return [
      [
        tier,
        {
          preparations: Object.fromEntries(
            kinds.flatMap((kind) => {
              const batch = jobs.filter(({ name, fields }) =>
                fields.publication === true
                  ? kind === 'publication'
                  : kind === (name === 'cell.prepare' ? 'cell' : fields.to),
              );
              if (!batch.length) return [];
              return [
                [
                  kind,
                  {
                    count: batch.length,
                    succeeded: batch.filter(({ fields }) => fields.ok === true).length,
                    elapsedMs: stats(batch.map((event) => event.durationMs)),
                    ...summarizeFields(batch, preparationFields),
                  },
                ],
              ] as const;
            }),
          ),
          activation: { count: commits.length, ...summarizeFields(commits, activationFields) },
        },
      ],
    ] as const;
  });
  const cancellations = [...preparations, ...handoffs];
  const preemptionsByTier = Object.fromEntries(
    PREPARATION_TIERS.map((tier) => {
      const preemptions = cancellations.filter(
        ({ fields }) => fields.tier === tier && fields.abortReason === 'slot-preempted',
      );
      return [
        tier,
        {
          count: preemptions.length,
          wastedMs: sum(preemptions.map(({ fields }) => numberField(fields, 'wastedMs') ?? 0)),
        },
      ];
    }),
  );
  return {
    byTier: Object.fromEntries(byTier),
    cancellations: summarizeReasons(cancellations, 'abortReason'),
    preemptionsByTier,
    rollbacks: summarizeReasons(handoffs, 'rollbackReason'),
    sampledPeaks: {
      httpQueue: stats(queue.map(({ fields }) => numberField(fields, 'httpQueued'))).max,
      oldestHttpQueuedMs: stats(
        queue.map(({ fields }) => numberField(fields, 'oldestHttpQueuedMs')),
      ).max,
      httpPendingByTier: queuePeak('httpPendingByTier').byTier,
      httpActive: stats(queue.map(({ fields }) => numberField(fields, 'httpActive'))).max,
      slots: queuePeak('slotActiveByTier'),
      slotsPending: queuePeak('slotPendingByTier'),
      publicationSlots: queuePeak('publicationActiveByTier'),
      residentBytes: stats(queue.map(({ fields }) => numberField(fields, 'streamingResidentBytes')))
        .max,
      runningPeakBytes: stats(queue.map(({ fields }) => numberField(fields, 'streamingPeakBytes')))
        .max,
    },
  };
}

export function gpuCoverage(frames: Pick<Frame, 'outcome' | 'gpuStatus' | 'gpuMs'>[]) {
  const rendered = frames.filter((f) => f.outcome === 'rendered');
  const valid = rendered.filter((f) => f.gpuStatus === 'valid' && f.gpuMs !== null).length;
  const missing = Object.fromEntries(
    (
      [
        'notIssued',
        'disjoint',
        'expired',
        'contextLost',
        'invalid',
        'queryConflict',
        'pendingAtEnd',
        'unsupported',
        'noContext',
        'unmatched',
      ] satisfies GpuStatus[]
    ).map((status) => [status, rendered.filter((row) => row.gpuStatus === status).length]),
  );
  return {
    renderedFrames: rendered.length,
    valid,
    lost: rendered.length - valid,
    missing,
    coverage: rendered.length ? valid / rendered.length : null,
    disjointFraction: rendered.length ? missing.disjoint / rendered.length : null,
  };
}

function shadowDelta(samples: Observation[], span: Span) {
  const before = samples.filter((s) => s.atMs <= span.startMs).at(-1);
  const after = samples.filter((s) => s.atMs <= span.endMs).at(-1);
  const fields = [
    'staticRefreshes',
    'staticDiscarded',
    'staticFallbacks',
    ...['Caster', 'SunStep', 'Follow', 'Resize', 'Quality', 'Retry', 'Context'].map(
      (x) => 'shadow' + x + 'Invalidations',
    ),
  ];
  return {
    source: 'render.sample, last sample at or before each boundary',
    startSampleMs: before?.atMs ?? null,
    endSampleMs: after?.atMs ?? null,
    delta: Object.fromEntries(
      fields.map((key) => {
        const field = key as keyof Observation['fields'];
        const a = before?.fields[field],
          b = after?.fields[field];
        return [key, typeof a === 'number' && typeof b === 'number' && a <= b ? b - a : null];
      }),
    ),
  };
}

export function measure(histories: History[], windows: Window[], probe: Probe | null) {
  const events = unique(
    histories.flatMap((h) => [...h.events.records, ...h.transitions.records]),
    (r) => r.sequence,
  );
  const allSamples = unique(
    histories.flatMap((h) => h.samples.records),
    (r) => r.sequence,
  );
  const samples = allSamples.filter((r) => r.name === 'render.sample');
  const networkSamples = allSamples.filter((r) => r.name === 'network.sample');
  const frames = matchFrames(histories, windows, probe);
  const pauses = readPauses(events, windows.at(-1)!.end.atMs);
  const peaks = events.filter((e) => e.name === 'group.reconcile' && e.durationMs !== undefined);
  // The enclosing records carry every reconcile. Individual stage spans are sampled.
  const reconciles = events
    .filter(
      (e) =>
        (e.name === 'group.handoff' || e.name === 'group.adopt') &&
        typeof e.fields.reconcileMs === 'number',
    )
    .map((e) => {
      const ms = e.fields.reconcileMs as number;
      const count = typeof e.fields.reconcileCount === 'number' ? e.fields.reconcileCount : 1;
      const peak =
        count === 1
          ? peaks.find(
              (p) =>
                p.frameId === e.frameId &&
                p.fields.groupId === e.fields.groupId &&
                p.fields.scopeId === e.fields.scopeId &&
                p.durationMs === ms &&
                p.atMs <= e.atMs &&
                (p.startMs ?? p.atMs) >= (e.startMs ?? e.atMs) &&
                p.sequence < e.sequence,
            )
          : undefined;
      return {
        startMs: peak?.startMs ?? Math.max(e.startMs ?? 0, e.atMs - ms),
        endMs: peak?.atMs ?? e.atMs,
        ms,
        count,
        frameId: e.frameId,
        groupId: e.fields.groupId ?? null,
        fields: e.fields,
        source: peak ? 'group.reconcile' : `${e.name} (span within observation estimated)`,
      };
    });
  const reconcileByFrame = new Map<number, number>();
  const reconcileCounts = new Map<number, number>();
  const syncPause = new Set<number>();
  for (const { frameId, ms, count, fields } of reconciles) {
    if (frameId === null) continue;
    reconcileByFrame.set(frameId, (reconcileByFrame.get(frameId) ?? 0) + ms);
    reconcileCounts.set(frameId, (reconcileCounts.get(frameId) ?? 0) + count);
    if (fields.pauseSync === true) syncPause.add(frameId);
  }
  for (const frame of frames) {
    if (frame.reconcilePauseSync) syncPause.add(frame.frameId);
    // Older builds still use the enclosing handoff events.
    if (frame.reconcileMs === null) {
      frame.reconcileMs = reconcileByFrame.get(frame.frameId) ?? null;
      frame.reconcileSlices = reconcileCounts.get(frame.frameId) ?? null;
    }
    frame.reconcilePauseSync = syncPause.has(frame.frameId);
  }
  const framesById = new Map(frames.map((frame) => [frame.frameId, frame]));
  const paused = (frame: Frame) =>
    frame.reconcilePauseSync || pauses.some((pause) => inside(frame.atMs, pause));
  const commitsByFrame = new Map<number, string>();
  for (const { name, fields, frameId } of events)
    if (
      frameId !== null &&
      name === 'group.handoff' &&
      fields.ok !== false &&
      (fields.stage === undefined || fields.stage === 'commit') &&
      typeof fields.groupId === 'string' &&
      (fields.to === 'far' || fields.to === 'near')
    )
      commitsByFrame.set(frameId, fields.groupId);
  const continuity = (ring: 'events' | 'transitions' | 'frames', span: Span) =>
    clockCoverage(
      histories.map((h) => ({
        startMs: h[ring].overwritten ? (h[ring].startMs ?? Infinity) : h.clock.start.monoMs,
        endMs: h.clock.export.monoMs,
      })),
      span,
    );
  // Keep the original frame tags while also summarizing the steady part of the idle window.
  const idle = windows.find((window) => window.name === 'idle' && !window.keys.length);
  const idleSteady =
    idle &&
    idle.end.atMs - idle.start.atMs > 2000 &&
    !windows.some((window) => window.name === 'idle-steady')
      ? {
          ...idle,
          name: 'idle-steady',
          derivedFrom: idle.name,
          start: { atMs: idle.start.atMs + 2000, utcMs: idle.start.utcMs + 2000, position: null },
          requestedMs: Math.max(0, idle.requestedMs - 2000),
        }
      : undefined;
  const summarizedWindows = windows.flatMap((window) =>
    window === idle && idleSteady ? [window, idleSteady] : [window],
  );
  const passages = summarizedWindows.map((window) => {
    const span = spanOf(window);
    const rows = frames.filter((f) =>
      window === idleSteady ? inside(f.atMs, span) : f.window === window.name,
    );
    const frameIds = new Set(rows.map((f) => f.frameId));
    const intervals = rows.map((r) => r.intervalMs);
    const distribution = stats(intervals);
    const clippedPauses = pauses
      .map((p) => ({ ...p, ms: overlap(p, span) }))
      .filter((p) => p.ms > 0);
    const endedPauses = clippedPauses.filter((p) => !p.openEnded && inside(p.endMs, span));
    const attribution = new Map<string, { count: number; totalMs: number }>();
    for (const pause of clippedPauses) {
      if (!pause.blockedBy) continue;
      const current = attribution.get(pause.blockedBy) ?? { count: 0, totalMs: 0 };
      current.count++;
      current.totalMs += pause.ms;
      attribution.set(pause.blockedBy, current);
    }
    const shifts = reconciles.filter((e) =>
      e.frameId === null ? inside(e.endMs, span) : frameIds.has(e.frameId),
    );
    const unframed = shifts.filter((e) => e.frameId === null);
    const normalFrames = rows.filter((frame) => !paused(frame));
    const synchronousFrames = rows.filter((frame) => frame.reconcilePauseSync);
    const expensive = new Map<string, number>();
    for (const { fields } of shifts)
      for (const rank of [1, 2, 3] as const) {
        const id = fields[`retainAsset${rank}`],
          ms = fields[`retainAsset${rank}Ms`];
        if (typeof id === 'string' && typeof ms === 'number')
          expensive.set(id, Math.max(expensive.get(id) ?? 0, ms));
      }
    const slow = rows
      .filter((f) => f.intervalMs !== null && f.intervalMs > 100)
      .map((frame) => {
        const { frameId, intervalMs, renderSubmitMs, reconcileMs } = frame;
        // The interval ending at N includes synchronous work submitted by N-1.
        const previous = framesById.get(frameId - 1);
        const previousReconcileMs =
          previous?.reconcileMs ?? reconcileByFrame.get(frameId - 1) ?? null;
        const previousRenderSubmitMs = previous?.renderSubmitMs ?? null;
        const previousReconcilePauseSync = syncPause.has(frameId - 1);
        const heavyReconcile = (previousReconcileMs ?? 0) >= 40;
        const heavySubmit = (previousRenderSubmitMs ?? 0) >= 40;
        const depthMs = previous?.depthEffectsCreatedMs ?? 0;
        const mainMs = Math.max(0, (previous?.effectsCreatedMs ?? 0) - depthMs);
        const staticMs = Math.max(0, (previous?.staticShadowMs ?? 0) - depthMs);
        const attributed = Math.max(depthMs, mainMs, staticMs);
        const renderCause =
          attributed < 4
            ? 'render'
            : attributed === depthMs
              ? 'render:depth-effect'
              : attributed === mainMs
                ? 'render:main-effect'
                : 'render:static-shadow';
        return {
          frameId,
          intervalMs,
          reconcileMs,
          previousReconcileMs,
          previousReconcilePauseSync,
          previousInPause: previous ? paused(previous) : previousReconcilePauseSync,
          previousRenderSubmitMs,
          renderSubmitMs,
          nextRenderSubmitMs: framesById.get(frameId + 1)?.renderSubmitMs ?? null,
          lastCommitGroupId: commitsByFrame.get(frameId) ?? commitsByFrame.get(frameId - 1) ?? null,
          cause: heavyReconcile
            ? heavySubmit
              ? `reconcile+${renderCause}`
              : 'reconcile'
            : heavySubmit
              ? renderCause
              : previous?.effectsCreated == null
                ? 'other'
                : 'gap',
        };
      });
    const distanceM =
      window.start.position && window.end.position
        ? Math.hypot(
            window.end.position.x - window.start.position.x,
            window.end.position.z - window.start.position.z,
          )
        : null;
    const moving = isMovement(window.keys)
      ? rows.filter((row) => !pauses.some((p) => inside(row.atMs, p)))
      : null;
    const gpu = probe && {
      ...gpuCoverage(rows),
      ...stats(rows.map((row) => row.gpuMs)),
      moving: moving ? { ...gpuCoverage(moving), ...stats(moving.map((row) => row.gpuMs)) } : null,
    };
    return {
      ...window,
      distanceM,
      movingMs: isMovement(window.keys)
        ? Math.max(0, span.endMs - span.startMs - sum(clippedPauses.map((p) => p.ms)))
        : 0,
      frames: {
        n: rows.length,
        intervalMs: distribution,
        rafIntervalMs: stats(rows.map((r) => r.rafIntervalMs)),
        avgFps: distribution.mean ? 1000 / distribution.mean : null,
        aboveMs: Object.fromEntries(
          [33.3, 50, 100].map((ms) => [ms, intervals.filter((i) => i !== null && i > ms).length]),
        ),
        slow,
        callbackMs: stats(rows.map((r) => r.callbackMs)),
        workElapsedMs: stats(rows.map((r) => r.workElapsedMs)),
        renderSubmitMs: stats(rows.map((r) => r.renderSubmitMs)),
        renderWork: Object.fromEntries(
          renderWorkColumns.map((key) => {
            const values = rows.flatMap((row) => row[key] ?? []);
            return [key, { ...stats(values), total: values.length ? sum(values) : null }];
          }),
        ) as Record<keyof RenderWork, ReturnType<typeof stats> & { total: number | null }>,
        planningMs: stats(rows.map((r) => r.planningMs)),
        planningEarlyElapsedMs: stats(rows.map((r) => r.planningEarlyElapsedMs)),
        selectionPasses: stats(rows.map((r) => r.selectionPasses)),
        groupEvaluations: stats(rows.map((r) => r.groupEvaluations)),
        coverageBuilds: stats(rows.map((r) => r.coverageBuilds)),
        coverageRevisionSteps: stats(rows.map((r) => r.coverageRevisionSteps)),
        graphicsFrameCalls: stats(rows.map((r) => r.graphicsFrameCalls)),
        projectionRebuilds: stats(rows.map((r) => r.projectionRebuilds)),
        cameraMatrixReads: stats(rows.map((r) => r.cameraMatrixReads)),
        viewportReads: stats(rows.map((r) => r.viewportReads)),
      },
      gpu,
      reconcile: {
        count: sum(rows.map((f) => f.reconcileSlices ?? 0)) + sum(unframed.map((x) => x.count)),
        sumMs: sum(rows.map((f) => f.reconcileMs ?? 0)) + sum(unframed.map((x) => x.ms)),
        maxMs: stats(shifts.map((x) => x.ms)).max,
        reconcileFrameMaxMs: stats(rows.map((f) => f.reconcileMs)).max,
        reconcileFrameOutsidePauseMaxMs: stats(normalFrames.map((f) => f.reconcileMs)).max,
        reconcileCommitFrameOutsidePauseMaxMs: stats(
          normalFrames.filter((f) => commitsByFrame.has(f.frameId)).map((f) => f.reconcileMs),
        ).max,
        reconcileGateFrameMs: stats(rows.map((f) => f.reconcileGateMs)),
        reconcileFrameSyncPauseMaxMs: stats(synchronousFrames.map((f) => f.reconcileMs)).max,
        syncPauseFrames: synchronousFrames.map(({ frameId, reconcileMs }) => ({
          frameId,
          reconcileMs,
        })),
        slowReconcileOutsidePause: slow.filter((f) => f.cause === 'reconcile' && !f.previousInPause)
          .length,
        slowReconcileSyncPause: slow.filter(
          (f) => f.cause === 'reconcile' && f.previousReconcilePauseSync,
        ).length,
        retainOpMaxMs: stats(
          shifts.map(({ fields }) =>
            typeof fields.retainOpMaxMs === 'number' ? fields.retainOpMaxMs : null,
          ),
        ).max,
        expensiveRetainAssets: [...expensive]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([assetId, ms]) => ({ assetId, ms })),
        budgetOverrunMaxMs: stats(
          shifts.map(({ fields }) =>
            typeof fields.budgetOverrunMs === 'number' ? fields.budgetOverrunMs : null,
          ),
        ).max,
        top: shifts.sort((a, b) => b.ms - a.ms).slice(0, 5),
        peaks: peaks.filter((p) => inside(p.atMs, span)),
      },
      predictionPause: {
        count: clippedPauses.length,
        slotWaitCount: clippedPauses.filter(
          (pause) => pause.reason === 'area-not-ready' && pause.oldestBlockerStage === 'slot-wait',
        ).length,
        totalMs: sum(clippedPauses.map((p) => p.ms)),
        maxMs: stats(clippedPauses.map((p) => p.ms)).max,
        prepareToResumeMaxMs: stats(endedPauses.map((p) => p.prepareToResumeMs)).max,
        attribution: Object.fromEntries(attribution),
        criticalReadyToResumeMs: stats(endedPauses.map((p) => p.criticalReadyToResumeMs)),
        resyncRoundTripMs: stats(endedPauses.map((p) => p.resyncRoundTripMs)),
        resyncTickWaitMs: stats(endedPauses.map((p) => p.resyncTickWaitMs)),
        resyncAfterReadyMs: stats(endedPauses.map((p) => p.resyncAfterReadyMs)),
        spans: clippedPauses,
      },
      streaming: streamingSummary(events, networkSamples, span),
      shadow: shadowDelta(samples, span),
      coverage: {
        aboveReadyFrames: rows.filter(
          (f) =>
            f.shownRadius !== null &&
            f.readyRadius !== null &&
            f.shownRadius > f.readyRadius + 0.001,
        ).length,
        maxDropM: stats(
          rows.flatMap((f) => {
            const previous = framesById.get(f.frameId - 1)?.shownRadius;
            return f.shownRadius == null || previous == null
              ? []
              : [Math.max(0, previous - f.shownRadius)];
          }),
        ).max,
      },
      effectEvents: events.filter(
        (event) => event.name === 'render.effect' && inside(event.atMs, span),
      ),
      drawCallsP50: stats(
        samples
          .filter((s) => inside(s.atMs, span))
          .map((s) => (typeof s.fields.drawCalls === 'number' ? s.fields.drawCalls : null)),
      ).p50,
      history: {
        framesOverwritten: histories.at(-1)!.frames.overwritten,
        framesComplete: continuity('frames', span) && rows.length > 0,
        eventsComplete: continuity('events', span),
        transitionsComplete: continuity('transitions', span),
      },
      longTasks:
        probe?.longTasks?.filter(
          (task) =>
            overlap(span, { startMs: task.startTime, endMs: task.startTime + task.duration }) > 0,
        ) ?? null,
    };
  });
  return {
    frames,
    windows: passages,
    events,
    samples,
    reconciles,
    pauses,
  };
}

export type Measurements = ReturnType<typeof measure>;
export type Passage = Measurements['windows'][number];

export function measureNearResidency(
  histories: History[],
  windows: Window[],
  events: Observation[],
) {
  const groups = [
    ...windows.map((w) => w.memory?.near),
    ...histories.flatMap((h) =>
      h.samples.records
        .filter((record) => record.name === 'network.sample')
        .map((record) =>
          typeof record.fields.nearGroups === 'number' ? record.fields.nearGroups : null,
        ),
    ),
  ];
  // The handoff event counts retained near members (placements), not representations.
  const members = events.map(({ fields }) =>
    typeof fields.nearResident === 'number' ? fields.nearResident : null,
  );
  return { nearGroupPeak: stats(groups).max, nearMemberPeak: stats(members).max };
}

export function measureEntry(
  histories: History[],
  probe: Probe | null,
  join: number,
  playing: number,
) {
  const marker = (atMs: number) => ({ atMs, utcMs: 0, position: null });
  const frames = matchFrames(
    histories,
    [
      {
        name: 'entry',
        keys: [],
        requestedMs: 2000,
        keyHoldWallMs: null,
        start: marker(playing),
        end: marker(playing + 2000),
      },
    ],
    probe,
  );
  const longTasks =
    probe?.longTasks?.filter(
      ({ startTime, duration }) => startTime < playing && startTime + duration > join,
    ) ?? null;
  return {
    joinToPlayingMs: playing - join,
    longTasks,
    longTaskMaxMs: longTasks ? stats(longTasks.map((task) => task.duration)).max : null,
    firstTwoSeconds: {
      rafIntervalMs: stats(frames.map((frame) => frame.rafIntervalMs)),
      intervalMs: stats(frames.map((frame) => frame.intervalMs)),
      renderSubmitMs: stats(frames.map((frame) => frame.renderSubmitMs)),
    },
  };
}
