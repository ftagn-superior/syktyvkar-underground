import { canonicalJson } from '../../packages/contracts/src/index.js';
import type { runBrowser } from './browser.js';
import type { Host } from './host.js';
import { baselineSha, layoutIdentity, sha256 } from './layout.js';
import { isMovement, isPass, stats, type Passage } from './metrics.js';
import type { Options, Slot } from './options.js';
import type { Ref, Stand } from './stand.js';

const schema = 'su.perf-city.series/1';
export type Harness = {
  commit: string;
  dirty: boolean;
  routeId: string;
  routeVersion: number;
  routeSha256: string;
};
export type RunIdentity = Slot & {
  id: string;
  ordinal: number;
  seriesId: string;
  startedAt: string;
  cooldownMs: number;
};
export type LayoutInput = ReturnType<typeof layoutIdentity> & { sha256: string; file: string };
const fingerprint = (input: unknown) => sha256(canonicalJson(input));

export function makeRun(
  data: Awaited<ReturnType<typeof runBrowser>>,
  stand: Stand,
  ref: Ref,
  run: RunIdentity,
  harness: Harness,
  host: Host,
  layout: LayoutInput,
) {
  const { endReport, passages, render, browser } = data;
  const client = endReport.build,
    server = endReport.server.build;
  const reasons = new Set(data.issues);
  if (!data.cleanShutdown) reasons.add('chrome-shutdown-ungraceful');
  if (ref.worktree || client.dirty !== false || server?.dirty !== false) reasons.add('dirty-build');
  if (
    client.commit !== ref.sha ||
    server?.commit !== client.commit ||
    server?.buildId !== client.buildId ||
    stand.info.serverBuild?.buildId !== client.buildId
  )
    reasons.add('build-identity-mismatch');
  const world = {
    ...endReport.publication,
    protocolVersion: endReport.server.protocolVersion,
    mapManifestSha256: stand.manifestSha256,
    authoredManifestSha256: stand.imported?.authoredManifestSha256 ?? null,
    layoutSnapshotSha256: layout.sha256,
    imported: stand.imported,
    spawn: data.spawn,
  };
  const worldFingerprint = fingerprint({
    worldId: world.worldId,
    layoutSnapshotSha256: layout.sha256,
    layoutRevision: world.layoutRevision,
    layoutHash: world.layoutHash,
    mapVersion: world.mapVersion,
    assetReleaseVersion: world.assetReleaseVersion,
    protocolVersion: world.protocolVersion,
    manifest: world.mapManifestSha256,
    authored: world.authoredManifestSha256,
  });
  // The extent follows player/camera position. Compare the projection settings above it.
  const { drawRadius: _observedRadius, bloom, azimuth, ...projectionAndRenderer } = render;
  const turning = passages.some((p) => p.turn);
  const { patchedPasses: _shaderCount, ...bloomSettings } = bloom;
  const environmentFingerprint = fingerprint({
    route: [harness.routeId, harness.routeVersion, harness.routeSha256],
    host: [
      host.platform,
      host.model,
      host.cpu,
      host.physicalCores,
      host.logicalProcessors,
      host.osRelease,
      host.windows?.osBuild ?? null,
      host.windows?.family ?? null,
      host.gpu,
      host.driver,
      host.refreshHz,
      host.ac,
      host.powerPlanGuid,
      host.displayWidth,
      host.displayHeight,
      host.windows?.appliedDpi ?? null,
    ],
    browser: [
      browser.product,
      browser.revision,
      browser.flags,
      browser.renderer,
      browser.webgl?.attributes ?? null,
    ],
    render: { ...projectionAndRenderer, ...(turning ? {} : { azimuth }), bloom: bloomSettings },
    ...(data.delayedResource
      ? {
          delay: {
            glob: data.delayedResource.glob,
            ms: data.delayedResource.ms,
            path: data.delayedResource.evidence?.path ?? null,
          },
        }
      : {}),
    spawnHorizontal: data.spawn
      ? [Math.round(data.spawn.x * 10), Math.round(data.spawn.z * 10)]
      : null,
    cooldownMs: run.cooldownMs,
  });
  const windows = passages.map((passage) => {
    const problems = [];
    if (!passage.history.framesComplete) problems.push('frames-incomplete');
    if (!passage.history.eventsComplete || !passage.history.transitionsComplete)
      problems.push('events-incomplete');
    const gpuComparable = adequateGpu(passage.gpu);
    if (passage.gpu && !gpuComparable) problems.push('gpu-coverage-low');
    return {
      ...passage,
      validity: {
        comparable: reasons.size === 0 && problems.length === 0 && !run.primer,
        reasons: problems,
      },
    };
  });
  return {
    schema: 'su.perf-city.run/1',
    harness,
    run,
    host,
    world,
    worldFingerprint,
    environmentFingerprint,
    build: {
      requestedRef: ref.ref,
      expectedSha: ref.sha,
      worktree: ref.worktree,
      ...client,
      serverBuild: server,
    },
    browser: {
      ...browser,
      profile: run.entry === 'cold' ? 'fresh' : 'reused',
      cleanShutdown: data.cleanShutdown,
    },
    render,
    entry: data.entry,
    delayedResource: data.delayedResource,
    visual: data.visual,
    nearResidency: data.nearResidency,
    network: {
      rttMs: data.rttMs,
      stand: stand.url,
      topology: 'loopback, guest alone',
      serverPid: stand.serverPid,
    },
    cpu: data.cpu,
    passes: windows.filter(isPass),
    stationary: windows.filter((w) => !isPass(w)),
    validity: {
      comparable:
        reasons.size === 0 &&
        !run.primer &&
        run.mode !== 'cpu' &&
        windows.filter(isPass).every((w) => w.validity.comparable),
      reasons: [
        ...new Set([...reasons, ...windows.filter(isPass).flatMap((w) => w.validity.reasons)]),
      ],
    },
  };
}

export type Run = ReturnType<typeof makeRun>;
type WindowResult = Run['passes'][number];
export type Outcome = { run: RunIdentity; file: string; result: Run | null; error?: string };

export function distribution(values: (number | null | undefined)[]) {
  const t = stats(values);
  return {
    ...t,
    spread: t.p50 && t.min !== null && t.max !== null ? (t.max - t.min) / t.p50 : null,
  };
}

export const percentDelta = (before: number, after: number) =>
  before ? (after - before) / before : null;
export function distanceComparable(a: number | null, b: number | null) {
  return a !== null && b !== null && a > 0 && Math.abs(a - b) / a <= 0.1;
}

function adequateGpu(
  gpu: { coverage: number | null; disjointFraction: number | null } | null | undefined,
) {
  return gpu != null && (gpu.coverage ?? 0) >= 0.9 && (gpu.disjointFraction ?? 1) <= 0.05;
}

const allWindows = (run: Run) => [...run.passes, ...run.stationary];
type Pair = { run: Run; passage: WindowResult };
const groupBy = <T>(values: T[], key: (value: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const k = key(value),
      group = groups.get(k);
    if (group) group.push(value);
    else groups.set(k, [value]);
  }
  return [...groups.values()];
};

const metrics = {
  gpuP50Ms: (p: Passage) => p.gpu?.p50,
  gpuMovingP50Ms: (p: Passage) => (adequateGpu(p.gpu?.moving) ? p.gpu!.moving!.p50 : null),
  gpuCoverage: (p: Passage) => p.gpu?.coverage,
  distanceM: (p: Passage) => p.distanceM,
  intervalP50Ms: (p: Passage) => p.frames.intervalMs.p50,
  intervalP95Ms: (p: Passage) => p.frames.intervalMs.p95,
  intervalP99Ms: (p: Passage) => p.frames.intervalMs.p99,
  intervalMaxMs: (p: Passage) => p.frames.intervalMs.max,
  callbackP50Ms: (p: Passage) => p.frames.callbackMs.p50,
  workP50Ms: (p: Passage) => p.frames.workElapsedMs.p50,
  renderSubmitP95Ms: (p: Passage) => p.frames.renderSubmitMs.p95,
  renderSubmitP99Ms: (p: Passage) => p.frames.renderSubmitMs.p99,
  renderSubmitMaxMs: (p: Passage) => p.frames.renderSubmitMs.max,
  rafIntervalP99Ms: (p: Passage) => p.frames.rafIntervalMs.p99,
  rafIntervalMaxMs: (p: Passage) => p.frames.rafIntervalMs.max,
  depthEffectsCreated: (p: Passage) => p.frames.renderWork.depthEffectsCreated.total,
  staticShadowMaxMs: (p: Passage) => p.frames.renderWork.staticShadowMs.max,
  coverageDropMaxM: (p: Passage) => p.coverage.maxDropM,
  nearGroups: (p: Passage) => p.memory?.near,
  jsHeapBytes: (p: Passage) => p.memory?.jsHeapBytes,
  geometryPeakBytes: (p: Passage) => p.memory?.geometryPeak?.geometryBytes,
  streamingResidentBytes: (p: Passage) => p.memory?.residencyBytes?.totalBytes,
  streamingPeakBytes: (p: Passage) => p.memory?.residencyBytes?.peakBytes,
  compiledEffects: (p: Passage) => p.memory?.compiledEffects,
  shadowPins: (p: Passage) => p.memory?.shadowPins,
  reconcileMaxMs: (p: Passage) => p.reconcile.maxMs,
  reconcileFrameMaxMs: (p: Passage) => p.reconcile.reconcileFrameMaxMs,
  reconcileFrameOutsidePauseMaxMs: (p: Passage) => p.reconcile.reconcileFrameOutsidePauseMaxMs,
  reconcileCommitFrameOutsidePauseMaxMs: (p: Passage) =>
    p.reconcile.reconcileCommitFrameOutsidePauseMaxMs,
  reconcileFrameSyncPauseMaxMs: (p: Passage) => p.reconcile.reconcileFrameSyncPauseMaxMs,
  slowReconcileOutsidePause: (p: Passage) => p.reconcile.slowReconcileOutsidePause,
  slowReconcileSyncPause: (p: Passage) => p.reconcile.slowReconcileSyncPause,
  pauseMs: (p: Passage) => p.predictionPause.totalMs,
  pausePrepareToResumeMaxMs: (p: Passage) => p.predictionPause.prepareToResumeMaxMs,
};
type Metric = keyof typeof metrics;
const metricNames = Object.keys(metrics) as Metric[];

function aggregates(pairs: Pair[], grouping: 'label' | 'commit') {
  return groupBy(pairs, ({ run, passage }) =>
    JSON.stringify([
      run.build[grouping === 'label' ? 'requestedRef' : 'expectedSha'],
      grouping === 'label' ? run.run.label : null,
      run.run.mode,
      run.run.entry,
      passage.name,
    ]),
  ).map((group) => {
    const { run, passage } = group[0];
    const accepted = group.filter(
      (v) => v.passage.validity.comparable && v.run.run.mode !== 'cpu' && !v.run.run.primer,
    );
    const environment = [...new Set(accepted.map((p) => p.run.environmentFingerprint))];
    const worlds = [...new Set(accepted.map((p) => p.run.worldFingerprint))];
    const compatible = environment.length === 1 && worlds.length === 1 ? accepted : [];
    const collect = (metric: Metric, values: Pair[]) =>
      distribution(values.map((p) => metrics[metric](p.passage)));
    return {
      label: grouping === 'label' ? run.run.label : null,
      sha: run.build.expectedSha,
      mode: run.run.mode,
      entry: run.run.entry,
      window: passage.name,
      moving: isMovement(passage.keys),
      turning: !!passage.turn,
      n: compatible.length,
      total: group.length,
      environment: environment.length === 1 ? environment[0] : null,
      world: worlds.length === 1 ? worlds[0] : null,
      metrics: Object.fromEntries(
        metricNames.map((metric) => [metric, collect(metric, compatible)]),
      ) as Record<Metric, ReturnType<typeof distribution>>,
      observedGpuCoverage: collect('gpuCoverage', group),
      exclusions: [
        ...new Set(
          group.flatMap(({ run, passage }) => [
            ...run.validity.reasons,
            ...passage.validity.reasons,
            ...(run.run.primer ? ['primer'] : []),
          ]),
        ),
      ],
    };
  });
}

type Aggregate = ReturnType<typeof aggregates>[number];
type Reference = {
  schema: string;
  byCommit: Aggregate[];
  noise: { entry: string; window: string; metric: Metric; spread: number | null }[];
};

function compare(
  base: Aggregate,
  candidate: Aggregate,
  metric: Metric,
  referenceNoise: number | null,
  reasons: string[],
) {
  const a = base.metrics[metric],
    b = candidate.metrics[metric];
  const delta = a.p50 === null || b.p50 === null ? null : b.p50 - a.p50;
  const deltaFraction = a.p50 === null || b.p50 === null ? null : percentDelta(a.p50, b.p50);
  const noiseBand = Math.max(a.spread ?? 0, b.spread ?? 0, referenceNoise ?? 0);
  const enoughRepeats = a.n >= 2 && b.n >= 2;
  const turnMetric =
    base.turning && /^(?:rafInterval|interval|renderSubmit)(?:Max|P95|P99)Ms$/.test(metric);
  const rangesOverlap =
    a.min !== null && a.max !== null && b.min !== null && b.max !== null
      ? a.min <= b.max && b.min <= a.max
      : null;
  const verdict =
    reasons.length || deltaFraction === null || !enoughRepeats
      ? 'not-comparable'
      : (turnMetric && rangesOverlap) || Math.abs(deltaFraction) <= noiseBand
        ? 'within-noise'
        : deltaFraction < 0
          ? 'better'
          : 'worse';
  return {
    metric,
    a: a.p50,
    b: b.p50,
    delta,
    deltaFraction,
    noiseBand,
    rangesOverlap,
    verdict,
    reasons: enoughRepeats ? reasons : [...reasons, 'insufficient-repeats'],
  };
}

export function summarize(
  options: Options,
  refs: Ref[],
  host: Host,
  harness: Harness,
  layout: LayoutInput,
  outcomes: Outcome[],
  reference: Reference | null,
  status: 'running' | 'completed' | 'failed',
) {
  const runs = outcomes.flatMap((o) => (o.result ? [o.result] : []));
  const pairs = runs
    .filter((r) => !r.run.primer)
    .flatMap((run) => allWindows(run).map((passage) => ({ run, passage })));
  const byLabel = aggregates(pairs, 'label'),
    byCommit = aggregates(pairs, 'commit');
  const issues = new Set<string>();
  if (new Set(runs.map((r) => [r.browser.product, r.browser.revision].join('@'))).size > 1)
    issues.add('chrome-version-changed');
  const worlds = new Set(runs.map((r) => r.worldFingerprint));
  if (worlds.size > 1 && !options.allowWorldDiff) issues.add('world-mismatch');
  const environments = new Set(
    runs.filter((r) => !r.run.primer).map((r) => r.environmentFingerprint),
  );
  if (environments.size > 1) issues.add('environment-mismatch');

  const noise = byCommit
    .filter((a) => a.mode === 'gpu')
    .flatMap((a) =>
      (['gpuP50Ms', 'gpuMovingP50Ms'] satisfies Metric[])
        .filter((metric) => metric !== 'gpuMovingP50Ms' || a.moving)
        .map((metric) => {
          const values = a.metrics[metric];
          return {
            sha: a.sha,
            entry: a.entry,
            window: a.window,
            metric,
            n: values.n,
            spread: values.n >= 2 ? values.spread : null,
            withinWarmTarget:
              a.entry === 'warm' &&
              metric === 'gpuP50Ms' &&
              a.moving &&
              values.n >= 2 &&
              values.spread !== null
                ? values.spread <= 0.03
                : null,
          };
        }),
    );

  const referenceStatus = byCommit
    .filter((a) => a.sha === baselineSha && a.mode === 'gpu')
    .map((current) => {
      const previous = reference?.byCommit?.find(
        (a) =>
          a.sha === baselineSha &&
          a.mode === current.mode &&
          a.entry === current.entry &&
          a.window === current.window,
      );
      const old = previous?.metrics.gpuP50Ms,
        now = current.metrics.gpuP50Ms;
      const matches =
        !!previous &&
        current.environment !== null &&
        previous.environment === current.environment &&
        previous.world === current.world;
      const delta = old?.p50 && now.p50 !== null ? percentDelta(old.p50, now.p50) : null;
      const drift = reference
        ? !matches || delta === null || old?.spread == null
          ? 'unverified'
          : Math.abs(delta) > old.spread
            ? 'environment-drift'
            : 'within-noise'
        : 'no-reference';
      return { entry: current.entry, window: current.window, matches, deltaFraction: delta, drift };
    });
  if (
    referenceStatus.some((row) => row.drift === 'environment-drift' || (reference && !row.matches))
  )
    issues.add('environment-drift');

  const comparisons = byLabel
    .filter((a) => a.label === 'A')
    .flatMap((base) => {
      const other = byLabel.find(
        (b) =>
          b.label === 'B' &&
          b.mode === base.mode &&
          b.entry === base.entry &&
          b.window === base.window,
      );
      if (!other || base.mode === 'cpu') return [];
      const reasons = [...issues];
      if (!base.n || !other.n) reasons.push('no-eligible-runs');
      else if (base.n < options.repeats || other.n < options.repeats)
        reasons.push('incomplete-repeats');
      if (!base.environment || base.environment !== other.environment)
        reasons.push('environment-mismatch');
      const worldMismatch = base.world !== other.world;
      if (worldMismatch && !options.allowWorldDiff) reasons.push('world-mismatch');
      const aRows = pairs.filter(
        (v) =>
          v.run.run.label === 'A' &&
          v.run.run.mode === base.mode &&
          v.run.run.entry === base.entry &&
          v.passage.name === base.window &&
          v.passage.validity.comparable,
      );
      const bRows = pairs.filter(
        (v) =>
          v.run.run.label === 'B' &&
          v.run.run.mode === base.mode &&
          v.run.run.entry === base.entry &&
          v.passage.name === base.window &&
          v.passage.validity.comparable,
      );
      const distances = aRows.flatMap((a) => {
        const b = bRows.find((v) => v.run.run.repeat === a.run.run.repeat);
        return b
          ? [
              {
                repeat: a.run.run.repeat,
                a: a.passage.distanceM,
                b: b.passage.distanceM,
                match: distanceComparable(a.passage.distanceM, b.passage.distanceM),
              },
            ]
          : [];
      });
      const distanceMismatch =
        base.moving && (!distances.length || distances.some((row) => !row.match));
      const turnMismatch =
        base.turning &&
        aRows.some(({ run, passage }) => {
          const otherTurn = bRows.find((candidate) => candidate.run.run.repeat === run.run.repeat)
            ?.passage.turn;
          if (!otherTurn || !passage.turn) return true;
          const tolerance = passage.turn.start.mode === 'first-person' ? 1 : 12;
          const delta = otherTurn.start.azimuth - passage.turn.start.azimuth;
          const startDegrees = (Math.atan2(Math.sin(delta), Math.cos(delta)) * 180) / Math.PI;
          return (
            Math.abs(startDegrees) > tolerance ||
            Math.abs(passage.turn.observedDeg - otherTurn.observedDeg) > tolerance
          );
        });
      const metrics =
        base.mode === 'gpu'
          ? metricNames.filter(
              (m) =>
                !['gpuCoverage', 'distanceM'].includes(m) &&
                (m !== 'gpuMovingP50Ms' || base.moving),
            )
          : metricNames.filter(
              (m) =>
                !m.startsWith('gpu') &&
                !m.startsWith('rafInterval') &&
                !['callbackP50Ms', 'distanceM'].includes(m),
            );
      return [
        {
          mode: base.mode,
          entry: base.entry,
          window: base.window,
          aSha: base.sha,
          bSha: other.sha,
          distances,
          distanceMismatch,
          turnMismatch,
          worldMismatch,
          metrics: metrics.map((metric) => {
            const refBand =
              reference?.noise?.find(
                (row) =>
                  row.entry === base.entry && row.window === base.window && row.metric === metric,
              )?.spread ?? null;
            return compare(base, other, metric, refBand, [
              ...reasons,
              ...(distanceMismatch && metric !== 'gpuMovingP50Ms' ? ['distance-mismatch'] : []),
              ...(turnMismatch ? ['turn-path-mismatch'] : []),
            ]);
          }),
        },
      ];
    });

  const control = (options.route.segments.some((segment) => segment.visual) ? [] : byCommit)
    .filter((a) => a.mode === 'gpu' && a.entry === 'warm')
    .flatMap((gpu) => {
      const plain = byCommit.find(
        (p) =>
          p.sha === gpu.sha &&
          p.mode === 'control' &&
          p.entry === gpu.entry &&
          p.window === gpu.window,
      );
      if (!plain) return [];
      const distanceMismatch =
        gpu.moving && !distanceComparable(plain.metrics.distanceM.p50, gpu.metrics.distanceM.p50);
      const valid =
        !distanceMismatch &&
        gpu.world === plain.world &&
        gpu.environment === plain.environment &&
        gpu.n >= 2 &&
        plain.n >= 2;
      return [
        {
          sha: gpu.sha,
          distanceMismatch,
          window: gpu.window,
          n: { gpu: gpu.n, control: plain.n },
          metrics: (['intervalP50Ms', 'intervalP95Ms', 'workP50Ms'] satisfies Metric[]).map(
            (metric) => {
              const withProbe = gpu.metrics[metric].p50,
                withoutProbe = plain.metrics[metric].p50;
              const relative =
                valid && withProbe !== null && withoutProbe !== null
                  ? percentDelta(withoutProbe, withProbe)
                  : null;
              const band = Math.max(
                gpu.metrics[metric].spread ?? 0,
                plain.metrics[metric].spread ?? 0,
              );
              return {
                metric,
                withProbe,
                withoutProbe,
                deltaFraction: relative,
                noiseBand: band,
                overheadAboveNoise: relative === null ? null : Math.abs(relative) > band,
              };
            },
          ),
        },
      ];
    });

  return {
    schema,
    status,
    seriesId: options.seriesId,
    harness,
    host,
    layout,
    settings: {
      route: options.route,
      quality: options.quality,
      mode: options.modes,
      repeats: options.repeats,
      entries: options.entries,
      cpuEntries: options.cpuEntries,
      width: options.width,
      height: options.height,
      refreshHz: options.refreshHz,
      resourceDelay: options.resourceDelay,
      preCooldownMs: options.preCooldownMs,
      cooldownMs: options.cooldownMs,
      allowWorldDiff: options.allowWorldDiff,
      smoke: options.smoke,
    },
    refs: refs.map((ref) => {
      const run = runs.find((r) => r.run.label === ref.label);
      return {
        label: ref.label,
        ref: ref.ref,
        sha: ref.sha,
        buildId: run?.build.buildId ?? null,
        world: run?.world ?? null,
      };
    }),
    issues: [...issues],
    order: outcomes.map((o) => ({
      ...o.run,
      file: o.file,
      comparable: o.result?.validity.comparable ?? false,
      reasons: o.result?.validity.reasons ?? [],
      error: o.error ?? null,
    })),
    byLabel,
    byCommit,
    entryByLabel: groupBy(
      runs.filter((r) => !r.run.primer),
      (run) => [run.run.label, run.run.mode, run.run.entry].join(':'),
    ).map((group) => {
      const sample = group[0].run;
      const valid = group.filter((run) => run.validity.comparable);
      return {
        label: sample.label,
        mode: sample.mode,
        entry: sample.entry,
        n: valid.length,
        joinToPlayingMs: stats(valid.map((run) => run.entry.joinToPlayingMs)),
        longTaskMaxMs: stats(valid.map((run) => run.entry.longTaskMaxMs)),
        firstTwoSecondsIntervalMaxMs: stats(
          valid.map((run) => run.entry.firstTwoSeconds.intervalMs.max),
        ),
        nearGroupPeak: stats(valid.map((run) => run.nearResidency.nearGroupPeak)),
        nearMemberPeak: stats(valid.map((run) => run.nearResidency.nearMemberPeak)),
      };
    }),
    noise,
    comparisons,
    control,
    referenceStatus,
  };
}
export type Series = ReturnType<typeof summarize>;

export function summaryMarkdown(series: Series) {
  const number = (value: number | null | undefined) => (value == null ? '—' : value.toFixed(2));
  const pct = (value: number | null | undefined) =>
    value == null ? '—' : (100 * value).toFixed(2) + '%';
  const lines = [
    '# Серия perf:city',
    '',
    `Мир ${series.settings.route.world}, layout ${series.layout.revision}, SHA-256 \`${series.layout.sha256}\`. Статус ${series.status}.`,
    '',
    '| Ref | Режим | Вход | Отрезок | Валидные повторы | GPU p50, мс | Покрытие GPU в записях | rAF p95, мс | Reconcile вне пауз max, мс | Синхронно в паузах max, мс | Длинные reconcile вне пауз / синхронно, max | От подготовки до снятия паузы max, мс |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...series.byLabel.map(
      (a) =>
        `| ${a.label} (${a.sha.slice(0, 8)}) | ${a.mode} | ${a.entry} | ${a.window} | ${a.n}/${a.total} | ${number(a.metrics.gpuP50Ms.p50)} | ${pct(a.observedGpuCoverage.p50)} | ${number(a.metrics.intervalP95Ms.p50)} | ${number(a.metrics.reconcileFrameOutsidePauseMaxMs.max)} | ${number(a.metrics.reconcileFrameSyncPauseMaxMs.max)} | ${a.metrics.slowReconcileOutsidePause.max ?? '—'}/${a.metrics.slowReconcileSyncPause.max ?? '—'} | ${number(a.metrics.pausePrepareToResumeMaxMs.max)} |`,
    ),
    '',
    '## Полоса шума GPU',
    '',
    ...series.noise.map(
      (n) =>
        `- ${n.sha.slice(0, 8)} / ${n.entry} / ${n.window} / ${n.metric} — ${pct(n.spread)}, n=${n.n}`,
    ),
    '',
    '## Сопоставление',
    '',
    ...series.comparisons.flatMap((c) =>
      c.metrics
        .filter((m) =>
          [
            'gpuP50Ms',
            'gpuMovingP50Ms',
            'intervalP95Ms',
            'reconcileMaxMs',
            'reconcileFrameMaxMs',
            'reconcileFrameOutsidePauseMaxMs',
            'reconcileFrameSyncPauseMaxMs',
            'slowReconcileOutsidePause',
            'slowReconcileSyncPause',
            'pauseMs',
            'pausePrepareToResumeMaxMs',
          ].includes(m.metric),
        )
        .map(
          (m) =>
            `- ${c.mode} / ${c.entry} / ${c.window} / ${m.metric} — ${m.verdict}, Δ ${pct(m.deltaFraction)}, полоса ${pct(m.noiseBand)}${m.reasons.length ? ' (' + m.reasons.join(', ') + ')' : ''}`,
        ),
    ),
    '',
    '## Исключения',
    '',
    ...series.issues.map((issue) => '- ' + issue),
    ...series.order
      .filter((o) => o.error || o.reasons.length)
      .map((o) => `- ${o.id} — ${o.error ?? o.reasons.join(', ')}`),
  ];
  return lines.join('\n') + '\n';
}
