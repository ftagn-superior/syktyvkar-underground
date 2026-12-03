import { describe, expect, it } from 'vitest';
import { SessionHistory } from '../../apps/client/src/diagnostics/session-history.js';
import { tierCounts } from '../../apps/client/src/diagnostics/preparation-trace.js';
import {
  gpuCoverage,
  measure,
  measureNearResidency,
  stats,
  type Probe,
  type Window,
} from './metrics.js';
import { schedule } from './options.js';
import { counterIntervals, profileSamples, renderTraceSpans } from './cpu.js';
import { distanceComparable, distribution } from './series.js';

describe('perf-city measurements', () => {
  it('summarizes streaming, queue peaks and pause attribution for each window', () => {
    let now = 0;
    const history = new SessionHistory({ clock: () => now });
    const fields = { tier: 'gate', to: 'near' };
    history.measure('group.prepare', 10, 20, {
      ...fields,
      slotWaitMs: 8,
      gateWaitMs: 3,
      httpWaitMs: 2,
      ok: true,
    });
    history.measure('group.prepare', 20, 33, {
      tier: 'periphery',
      to: 'far',
      abortReason: 'slot-preempted',
      wastedMs: 12,
      ok: false,
    });
    history.event(
      'prediction.pause',
      {
        reason: 'area-not-ready',
        blockedBy: 'streaming',
        blockingGroups: 1,
        oldestBlockerStage: 'slot-wait',
        oldestBlockerAgeMs: 14,
      },
      34,
    );
    history.measure('group.handoff', 34, 39, {
      ...fields,
      stage: 'rollback',
      rollbackReason: 'level-changed',
      handoffComplete: false,
    });
    history.measure('group.handoff', 39, 43, {
      ...fields,
      stage: 'rollback',
      rollbackReason: 'level-changed',
      handoffComplete: true,
      wastedMs: 10,
      rollbackMs: 9,
    });
    history.beginFrame(45, 16, true);
    history.addReconcile(5, true, true);
    history.measure('group.handoff', 45, 52, {
      ...fields,
      groupId: 'gate',
      stage: 'commit',
      ok: true,
      handoffComplete: true,
      jobAgeMs: 50,
      preparedToAttachMs: 25,
      attachMs: 5,
      slices: 1,
    });
    now = 53;
    history.endFrame('rendered', 0);
    history.measure('prediction.pause', 34, 60, {
      reason: 'area-not-ready',
      to: 'resumed',
      resyncRoundTripMs: 15,
      resyncTickWaitMs: 4,
      resyncAfterReadyMs: 8,
      criticalReadyToResumeMs: 8,
    });
    history.sample(
      'network.sample',
      {
        httpQueued: 3,
        httpActive: 4,
        slotActiveByTier: { ...tierCounts(), gate: 1, visible: 3 },
        httpPendingByTier: { ...tierCounts(), gate: 1, visible: 2 },
      },
      54,
    );
    now = 80;
    const window: Window = {
      name: 'pass',
      keys: [],
      requestedMs: 75,
      keyHoldWallMs: null,
      start: { atMs: 0, utcMs: 0, position: null },
      end: { atMs: 75, utcMs: 75, position: null },
    };
    const result = measure([history.snapshot()], [window], null).windows[0];
    expect(result.streaming).toMatchObject({
      byTier: {
        gate: {
          preparations: {
            near: { count: 1, succeeded: 1, slotWaitMs: { max: 8 }, gateWaitMs: { max: 3 } },
          },
          activation: { count: 1, jobAgeMs: { max: 50 }, preparedToAttachMs: { max: 25 } },
        },
      },
      cancellations: { 'slot-preempted': { count: 1, wastedMs: 12 } },
      preemptionsByTier: {
        periphery: { count: 1, wastedMs: 12 },
        gate: { count: 0, wastedMs: 0 },
        required: { count: 0 },
        visible: { count: 0 },
        cover: { count: 0 },
      },
      rollbacks: { 'level-changed': { count: 1, wastedMs: 10, rollbackMs: 9 } },
      sampledPeaks: { httpQueue: 3, httpActive: 4, slots: { total: 4, byTier: { gate: 1 } } },
    });
    expect(result.reconcile.reconcileGateFrameMs.max).toBe(5);
    expect(result.predictionPause).toMatchObject({
      slotWaitCount: 1,
      attribution: { streaming: { count: 1, totalMs: 26 } },
      resyncAfterReadyMs: { max: 8 },
      spans: [{ oldestBlockerStage: 'slot-wait', oldestBlockerAgeMs: 14 }],
    });
  });

  it('reads a pre-streaming-diagnostics archive with missing columns and fields', () => {
    const history = new SessionHistory({ clock: () => 10 });
    history.beginFrame(20, 16, true);
    history.endFrame('rendered', 0);
    history.measure('group.prepare', 12, 21, { to: 'near', ok: true });
    const snapshot = history.snapshot();
    const gate = snapshot.frames.columns.indexOf('reconcileGateElapsedMs');
    snapshot.frames.columns.splice(gate, 1);
    for (const sample of snapshot.frames.samples) sample.splice(gate, 1);
    const result = measure(
      [snapshot],
      [
        {
          name: 'old',
          keys: [],
          requestedMs: 40,
          keyHoldWallMs: null,
          start: { atMs: 10, utcMs: 10, position: null },
          end: { atMs: 50, utcMs: 50, position: null },
        },
      ],
      null,
    );
    expect(result.frames[0].reconcileGateMs).toBeNull();
    expect(result.windows[0].streaming.sampledPeaks.httpQueue).toBeNull();
    expect(result.windows[0].predictionPause.resyncRoundTripMs.n).toBe(0);
  });
  it('uses separate maxima for resident near groups and retained placements', () => {
    const history = new SessionHistory();
    history.sample('network.sample', { nearGroups: 12 }, 10);
    history.event('group.handoff', { nearResident: 480 }, 10);
    const snapshot = history.snapshot();
    const at = { atMs: 1, utcMs: 1, position: null };
    const result = measureNearResidency(
      [snapshot],
      [
        {
          name: 'turn1',
          keys: [],
          requestedMs: 1,
          keyHoldWallMs: null,
          start: at,
          end: at,
          memory: { near: 9, jsHeapBytes: null },
        },
      ],
      snapshot.events.records,
    );
    expect(result).toEqual({ nearGroupPeak: 12, nearMemberPeak: 480 });
  });

  it('uses the render callback clock, merges histories and leaves missing GPU values null', () => {
    let now = 0;
    const history = new SessionHistory({
      clock: () => now,
      wallClock: () => now + 1000,
      timeOriginMs: 1000,
    });
    history.setPhase('playing');
    const markers = {
      start: { atMs: 10, utcMs: 1010, position: { x: 1, y: 1, z: 1 } },
      end: { atMs: 50, utcMs: 1050, position: { x: 4, y: 2, z: 5 } },
    };
    const window: Window = {
      name: 'pass',
      keys: ['KeyW'],
      requestedMs: 40,
      keyHoldWallMs: 40,
      ...markers,
    };
    now = 5;
    history.sample('render.sample', { shadowFollowInvalidations: 8, staticRefreshes: 10 }, now);
    now = 11;
    history.beginFrame(now, 17, true);
    history.countGraphicsFrame(true);
    history.countGraphicsFrame(false);
    history.countCameraReads(4, 4);
    history.addPlanning(0.5, true);
    history.countPlanning('selectionPasses');
    history.countPlanning('groupEvaluations', 4);
    history.countPlanning('coverageBuilds');
    history.countPlanning('coverageRevisionSteps');
    now = 12;
    history.measure(
      'group.handoff',
      now - 1,
      now,
      { groupId: 'group-1', reconcileMs: 0.5 },
      'sync-elapsed',
      1,
      true,
    );
    now = 13;
    history.endFrame('rendered', 0.8);
    now = 16;
    history.event('prediction.pause', { reason: 'area-not-ready' });
    now = 25;
    const first = history.snapshot();
    now = 34;
    history.beginFrame(now, 23, true);
    now = 35;
    history.endFrame('rendered', 0.5);
    now = 41;
    history.measure(
      'prediction.pause',
      16,
      now,
      { reason: 'area-not-ready' },
      'async-elapsed',
      null,
      true,
    );
    history.sample('render.sample', { shadowFollowInvalidations: 12, staticRefreshes: 13 }, now);
    now = 51;
    const second = history.snapshot();
    const probe: Probe = {
      frames: [
        {
          timestamp: 9,
          callbacks: [
            { startMs: 10.1, endMs: 13, gpuStatus: 'valid', gpuMs: 3 },
            { startMs: 14, endMs: 15, gpuStatus: 'valid', gpuMs: 0.5 },
          ],
        },
        {
          timestamp: 32,
          callbacks: [{ startMs: 33.9, endMs: 35, gpuStatus: 'disjoint', gpuMs: null }],
        },
      ],
      longTasks: [],
      viewports: [],
      lost: 0,
      disjointEvents: 1,
      buffer: null,
    };
    const result = measure([first, second], [window], probe);
    expect(result.frames).toHaveLength(2);
    expect(result.frames[0].callbackMs).toBeCloseTo(3.9);
    expect(result.frames[0]).toMatchObject({
      graphicsFrameCalls: 2,
      projectionRebuilds: 1,
      cameraMatrixReads: 4,
      viewportReads: 4,
      planningEarlyElapsedMs: 0.5,
      selectionPasses: 1,
      groupEvaluations: 4,
      coverageBuilds: 1,
      coverageRevisionSteps: 1,
    });
    expect(result.frames[1]).toMatchObject({ intervalMs: 23, gpuStatus: 'disjoint', gpuMs: null });
    expect(result.windows[0]).toMatchObject({
      distanceM: 5,
      movingMs: 15,
      frames: {
        graphicsFrameCalls: { n: 2, p50: 1, max: 2 },
        projectionRebuilds: { n: 2, p50: 0.5, max: 1 },
        cameraMatrixReads: { n: 2, p50: 2, p95: 3.8, max: 4 },
        viewportReads: { n: 2, p50: 2, p95: 3.8, max: 4 },
        groupEvaluations: { n: 2, p50: 2, max: 4 },
      },
      reconcile: { count: 1, sumMs: 0.5 },
      shadow: { delta: { shadowFollowInvalidations: 4, staticRefreshes: 3 } },
      gpu: {
        renderedFrames: 2,
        valid: 1,
        lost: 1,
        p50: 3.5,
        coverage: 0.5,
        missing: { disjoint: 1 },
      },
      predictionPause: { count: 1, totalMs: 25 },
      history: { framesComplete: true, eventsComplete: true },
    });

    const beforeColumn = (name: string) => {
      const end = second.frames.columns.indexOf(name);
      expect(end).toBeGreaterThan(0);
      return {
        ...second,
        frames: {
          ...second.frames,
          columns: second.frames.columns.slice(0, end),
          samples: second.frames.samples.map((row) => row.slice(0, end)),
        },
      };
    };
    const baseline = measure([beforeColumn('planningEarlyElapsedMs')], [window], null);
    expect(baseline.frames[0]).toMatchObject({
      cameraMatrixReads: 4,
      viewportReads: 4,
      coverageBuilds: null,
      selectionPasses: null,
    });
    const old = measure([beforeColumn('cameraMatrixReads')], [window], null);
    expect(old.frames[0]).toMatchObject({
      graphicsFrameCalls: 2,
      projectionRebuilds: 1,
      cameraMatrixReads: null,
      viewportReads: null,
      planningEarlyElapsedMs: null,
      selectionPasses: null,
      groupEvaluations: null,
      coverageBuilds: null,
      coverageRevisionSteps: null,
    });
    expect(old.windows[0].frames).toMatchObject({
      cameraMatrixReads: { n: 0, p50: null, p95: null, max: null },
      viewportReads: { n: 0, p50: null, p95: null, max: null },
    });
  });

  it('summarizes idle-steady from the original RAF rows after the first two seconds', () => {
    let now = 0;
    const history = new SessionHistory({ clock: () => now });
    for (const at of [100, 1900, 2000, 3000, 4000]) {
      now = at;
      history.beginFrame(at, 100, true);
      if (at < 2000) history.countPlanning('coverageBuilds');
      history.endFrame('rendered');
    }
    const result = measure(
      [history.snapshot()],
      [
        {
          name: 'idle',
          start: { atMs: 0, utcMs: 10000, position: null },
          end: { atMs: 4000, utcMs: 14000, position: null },
          keys: [],
          requestedMs: 4000,
          keyHoldWallMs: null,
        },
      ],
      null,
    );
    expect(result.frames.map((frame) => frame.window)).toEqual(['idle', 'idle', 'idle', 'idle']);
    expect(result.windows[1]).toMatchObject({
      name: 'idle-steady',
      derivedFrom: 'idle',
      start: { atMs: 2000, utcMs: 12000 },
      frames: { n: 2, coverageBuilds: { n: 2, max: 0 } },
    });
  });

  it('sums every reconcile in the same frame once, including adoption', () => {
    let now = 0;
    const history = new SessionHistory({ clock: () => now });
    const handoff = (
      startMs: number,
      endMs: number,
      groupId: string,
      reconcileMs: number,
      reconcileCount?: number,
    ) => {
      now = endMs;
      history.measure(
        'group.handoff',
        startMs,
        endMs,
        { groupId, reconcileMs, reconcileCount, to: 'near' },
        'sync-elapsed',
        history.frameId,
        true,
      );
    };

    now = 10;
    history.beginFrame(now, 10, true);
    history.measure('group.reconcile', 10, 12, { groupId: 'west' });
    history.measure('group.reconcile', 14, 17, { groupId: 'west' });
    handoff(10, 18, 'west', 5, 2);
    handoff(18, 22, 'east', 4);
    history.measure('group.adopt', 22, 24, { reconcileMs: 2 });
    now = 24;
    history.endFrame('rendered', 1);
    const first = history.snapshot();

    now = 125;
    history.beginFrame(now, 115, true);
    handoff(125, 131, 'north', 6, 1);
    history.endFrame('rendered', 2);
    now = 140;
    history.beginFrame(now, 15, true);
    history.endFrame('rendered', 3);
    handoff(150, 170, 'outside-frame', 20, 1);
    handoff(180, 185, 'outside-window', 5, 1);
    const window: Window = {
      name: 'pass',
      keys: [],
      requestedMs: 170,
      keyHoldWallMs: null,
      start: { atMs: 5, utcMs: 5, position: null },
      end: { atMs: 175, utcMs: 175, position: null },
    };

    const result = measure([first, history.snapshot()], [window], null);
    expect(result.windows[0].reconcile).toMatchObject({
      count: 6,
      sumMs: 37,
      maxMs: 20,
      reconcileFrameMaxMs: 11,
    });
    expect(result.windows[0].frames.slow).toMatchObject([
      {
        frameId: 2,
        intervalMs: 115,
        reconcileMs: 6,
        previousRenderSubmitMs: 1,
        renderSubmitMs: 2,
        nextRenderSubmitMs: 3,
        lastCommitGroupId: 'north',
      },
    ]);
  });

  it('keeps exact per-frame totals and reports synchronous pause frames separately', () => {
    let now = 0;
    const history = new SessionHistory({ clock: () => now });
    now = 10;
    history.beginFrame(now, 10, true);
    history.addReconcile(2, false);
    history.addReconcile(3, false);
    history.endFrame('rendered', 1);
    now = 20;
    history.event('prediction.pause', { reason: 'area-not-ready' });
    now = 30;
    history.beginFrame(now, 20, true);
    history.addReconcile(70, true);
    now = 100;
    history.measure('group.handoff', 30, now, {
      groupId: 'gating',
      reconcileMs: 70,
      pauseSync: true,
      retainOpMaxMs: 62,
      retainAsset1: 'house',
      retainAsset1Ms: 62,
    });
    history.endFrame('rendered', 2);
    now = 155;
    history.beginFrame(now, 125, true);
    history.endFrame('rendered', 3);
    now = 160;
    history.measure('prediction.pause', 20, now, {
      reason: 'area-not-ready',
      prepareToResumeMs: 30,
      to: 'resumed',
    });
    now = 180;
    const window: Window = {
      name: 'pass',
      keys: ['KeyW'],
      requestedMs: 165,
      keyHoldWallMs: 165,
      start: { atMs: 5, utcMs: 5, position: null },
      end: { atMs: 170, utcMs: 170, position: null },
    };
    const [pass] = measure([history.snapshot()], [window], null).windows;
    expect(pass.reconcile).toMatchObject({
      count: 3,
      sumMs: 75,
      reconcileFrameMaxMs: 70,
      reconcileFrameOutsidePauseMaxMs: 5,
      reconcileFrameSyncPauseMaxMs: 70,
      syncPauseFrames: [{ frameId: 2, reconcileMs: 70 }],
      slowReconcileOutsidePause: 0,
      slowReconcileSyncPause: 1,
      retainOpMaxMs: 62,
      expensiveRetainAssets: [{ assetId: 'house', ms: 62 }],
    });
    expect(pass.frames.slow).toMatchObject([
      { frameId: 3, previousReconcileMs: 70, previousReconcilePauseSync: true, cause: 'reconcile' },
    ]);
    expect(pass.predictionPause).toMatchObject({ totalMs: 140, prepareToResumeMaxMs: 30 });
  });

  it('counts missing GPU results against rendered frames and never replaces absent samples with zero', () => {
    expect(
      gpuCoverage([
        { outcome: 'rendered', gpuStatus: 'notIssued', gpuMs: null },
        { outcome: 'rendered', gpuStatus: 'valid', gpuMs: 0 },
        { outcome: 'deferred', gpuStatus: null, gpuMs: null },
      ]),
    ).toMatchObject({ coverage: 0.5, valid: 1, missing: { notIssued: 1, disjoint: 0 } });
    expect(stats([null, undefined]).p50).toBeNull();
    expect(distribution([9.9, 10, 10.1]).spread).toBeCloseTo(0.02);
    expect(distanceComparable(100, 90)).toBe(true);
    expect(distanceComparable(100, 89)).toBe(false);
  });

  it('alternates ref pairs, deduplicates A/A controls, and primes a standalone warm CPU pass', () => {
    const plan = schedule(
      {
        modes: ['gpu', 'control', 'cpu'],
        entries: ['cold', 'warm'],
        cpuEntries: ['warm'],
        repeats: 2,
      },
      [
        { label: 'A', sha: 'aaa' },
        { label: 'B', sha: 'aaa' },
      ],
    );
    expect(plan.filter((r) => r.mode === 'gpu').map((r) => r.label + '/' + r.entry)).toEqual([
      'A/cold',
      'A/warm',
      'B/cold',
      'B/warm',
      'B/cold',
      'B/warm',
      'A/cold',
      'A/warm',
    ]);
    expect(plan.filter((r) => r.mode === 'control').map((r) => r.label)).toEqual([
      'A',
      'A',
      'A',
      'A',
    ]);
    expect(
      plan
        .filter((r) => r.mode === 'cpu')
        .slice(0, 2)
        .map((r) => [r.entry, r.primer]),
    ).toEqual([
      ['cold', true],
      ['warm', false],
    ]);
  });

  it('converts Windows raw inverse timer and Chrome process CPU without mixing their scales', () => {
    const sample = (ms: number, elapsed: bigint, idle: bigint, cpuMs: number, started = '1') => ({
      processorUtcMs: ms,
      processUtcMs: ms + 15,
      queryStartedUtcMs: ms - 5,
      errors: {},
      processors: ['0,0', '0,_Total', '_Total'].map((name) => ({
        name,
        time100ns: (94668480000000000n + elapsed).toString(),
        idle100ns: idle.toString(),
        utility: '',
        utilityBase: '',
        performance: '',
        performanceBase: '',
      })),
      processes: [{ pid: 3, started, name: 'chrome', kind: 'chrome/browser', cpuMs }],
    });
    const first = sample(10000, 0n, 10000n, 100),
      second = sample(10250, 2500000n, 2511000n, 225);
    const [window] = counterIntervals([first, second], 8);
    expect(window.logical).toEqual([
      { name: '0,0', busyPct: 0, intervalMs: 250, utilityPct: null, performancePct: null },
    ]);
    expect(window.chrome.usage).toMatchObject({ cpuMs: 125, coreEquiv: 0.5, machinePct: 6.25 });
    expect(
      counterIntervals([first, sample(10250, 2500000n, 1010000n, 500, 'pid-reused')], 8)[0].chrome,
    ).toMatchObject({ usage: null, exitedProcesses: [3], missingCurrentPids: [3] });
  });
});

it('reads ProfileChunk events from the sampler thread for the renderer Profile id', () => {
  const renderer = { pid: 7, tid: 71, ts: 11000, ph: 'P', id: '0x1' };
  const makeChunk = (tid: number, id: string, functionName: string) => ({
    ...renderer,
    tid,
    id,
    name: 'ProfileChunk',
    ts: 13000,
    args: {
      data: {
        cpuProfile: {
          nodes: [
            { id: 7, callFrame: { functionName: '_makeEffect' }, children: [8] },
            { id: 8, callFrame: { functionName, lineNumber: 23 } },
          ],
          samples: [8],
        },
        timeDeltas: [2000],
      },
    },
  });
  const result = profileSamples(
    [
      { ...renderer, name: 'Profile' },
      makeChunk(220, '0x1', 'reconcileNear'),
      makeChunk(221, '0x2', 'unrelated'),
    ],
    7,
    71,
    1,
  );
  expect(result).toEqual([
    {
      startMs: 10,
      endMs: 12,
      name: 'reconcileNear',
      line: 24,
      url: null,
      category: 'depth-effect',
    },
  ]);
});

it('matches nested effect calls and preparation across callback boundaries in the trace', () => {
  const mark = (ts: number, message: string) => ({
    name: 'TimeStamp',
    ph: 'I',
    pid: 7,
    tid: 71,
    ts,
    args: { data: { message } },
  });
  const marks = [
    mark(1000, 'su:f4:group-prepare:start:8'),
    mark(2000, 'su:f5:effect-depth:start'),
    mark(4000, 'su:f5:effect-depth:end'),
    mark(6000, 'su:f0:group-prepare:end:8'),
    mark(6500, 'su:f0:group-prepare:end:9'),
  ];
  expect(renderTraceSpans(marks, 7, 71, 0)).toEqual([
    { startMs: 2, endMs: 4, operation: 'effect-depth', source: 'trace', frameId: 5, endFrameId: 5 },
    {
      startMs: 1,
      endMs: 6,
      operation: 'group-prepare',
      source: 'trace',
      frameId: 4,
      endFrameId: 0,
    },
  ]);
});

it('attributes a long interval to depth work in the preceding callback', () => {
  const history = new SessionHistory();
  history.beginFrame(10, 10, true);
  history.effect('depth', true, 12, 46, { meshPrefix: 'tree-batch' });
  history.effect('main', true, 46, 49);
  history.staticShadow(40, true);
  history.renderCoverage(80, 90);
  history.endFrame('rendered', 58);
  history.beginFrame(160, 150, true);
  history.endFrame('rendered', 2);
  const result = measure(
    [history.snapshot()],
    [
      {
        name: 'turn1',
        keys: ['KeyQ'],
        requestedMs: 200,
        keyHoldWallMs: 200,
        start: { atMs: 0, utcMs: 0, position: null },
        end: { atMs: 200, utcMs: 200, position: null },
      },
    ],
    null,
  );
  expect(result.windows[0].frames.slow[0].cause).toBe('render:depth-effect');
  expect(result.windows[0].frames.renderWork).toMatchObject({
    effectsCreated: { total: 2 },
    depthEffectsCreated: { total: 1 },
    staticIncomplete: { total: 1 },
    shownRadius: { max: 80 },
    readyRadius: { max: 90 },
  });
  expect(result.windows[0].effectEvents).toMatchObject([
    { frameId: 1, fields: { meshPrefix: 'tree-batch' } },
  ]);
});
