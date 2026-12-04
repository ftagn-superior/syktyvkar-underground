import { readFile } from 'node:fs/promises';

const [, , exportPath, serverPath, serverBeforePath] = process.argv;
if (!exportPath) {
  console.error(
    'Usage: node tools/diagnostics/s94-summary.mjs <export.json> [server.json [server-before.json]]',
  );
  process.exit(1);
}
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const report = await read(exportPath);
const server = serverPath ? await read(serverPath) : {};
const serverBefore = serverBeforePath ? await read(serverBeforePath) : {};
const { frames = {}, transitions = {}, events = {}, samples = {}, clock } = report.history ?? {};
const number = (value) => typeof value === 'number' && Number.isFinite(value);
const ms = (value) => (number(value) ? `${value.toFixed(1)} ms` : 'n/a');
const n = (value) => (number(value) ? value.toFixed(2) : 'n/a');
const percent = (part, total) => (total ? `${n((100 * part) / total)}%` : 'n/a');
const sum = (values) => values.filter(number).reduce((total, value) => total + value, 0);
const max = (values) => (values.some(number) ? Math.max(...values.filter(number)) : undefined);
const percentile = (values, p) => {
  const sorted = values.filter(number).toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
};
const distribution = (values) =>
  [percentile(values, 0.5), percentile(values, 0.95), max(values)].map(ms).join(' / ');
const rate = (count, duration) => (duration > 0 ? `${n((count * 60_000) / duration)}/min` : 'n/a');
const counts = (values) =>
  Object.entries(Object.groupBy(values, (value) => value ?? 'unknown'))
    .map(([value, entries]) => `${value} ${entries.length}`)
    .join(', ') || '0';

const observations = transitions.records ?? events.records ?? [];
const timeline = events.records ?? [];
const hasS94 = !!report.metrics?.streamingGate;
const hasPauseHistory = Array.isArray(transitions.records ?? events.records);
const lookup = (name) => (frames.columns ?? []).indexOf(name);
const rows = (frames.samples ?? []).map((row) => ({
  id: row[lookup('frameId')],
  phase: frames.phases?.[row[lookup('phase')]],
  areaPlan: row[lookup('areaPlan')] === 1,
  moving: row[lookup('moving')] === 1,
  interval: row[lookup('intervalMs')],
  reason: frames.waitReasons?.[row[lookup('waitReason')]],
  gate: row[lookup('reconcileGateElapsedMs')],
  reconcile: row[lookup('reconcileElapsedMs')],
  pausedBudget: row[lookup('reconcilePauseSync')] === 1,
  nearCommits: row[lookup('nearCommits')],
  render: row[lookup('renderSubmitElapsedMs')],
}));
const live = (row) => !!row && !row.areaPlan && ['playing', 'waiting'].includes(row.phase);
const liveRows = rows.filter(live);
const intervals = rows
  .slice(1)
  .flatMap((row, i) =>
    live(rows[i]) && number(row.interval) ? [{ frame: rows[i], ms: row.interval }] : [],
  );
const frameWindow = sum(intervals.map((row) => row.ms));
const isCommit = (row) =>
  row.nearCommits === undefined ? observedCommitFrames.has(row.id) : row.nearCommits > 0;
const long = (limit) => intervals.filter((row) => row.ms > limit);
const longLabel = (limit) => {
  const entries = long(limit);
  return `${entries.length} (${rate(entries.length, frameWindow)})`;
};

const byName = (records, name) => records.filter((e) => e.name === name);
const transitionStart = observations[0]?.atMs;
const transitionEnd = clock?.export?.monoMs ?? observations.at(-1)?.atMs;
let transitionWindow = 0;
const first = observations[0];
let phase = first?.name === 'connection.state' ? first.fields.from : first?.phase;
let cursor = transitionStart;
for (const event of observations) {
  if (event.name !== 'connection.state') continue;
  if (['playing', 'waiting'].includes(phase)) transitionWindow += event.atMs - cursor;
  phase = event.fields.to;
  cursor = event.atMs;
}
if (number(cursor) && number(transitionEnd) && ['playing', 'waiting'].includes(phase))
  transitionWindow += transitionEnd - cursor;

const pauseEvents = byName(observations, 'prediction.pause');
const started = new Map(
  pauseEvents
    .filter((e) => e.timing === 'instant')
    .map((e) => [`${e.atMs}:${e.fields.reason}`, e.fields]),
);
const pauses = pauseEvents
  .filter((e) => e.fields.to === 'resumed')
  .map((e) => ({
    ...e,
    fields: { ...started.get(`${e.startMs}:${e.fields.reason}`), ...e.fields },
  }));
const area = pauses.filter(
  (e) =>
    e.fields.reason === 'area-not-ready' &&
    !e.fields.areaPlan &&
    [undefined, 'streaming'].includes(e.fields.waitReason ?? e.fields.blockedBy),
);
const nearPending = area.filter((e) => e.fields.nearPendingGroups > 0);
const nearOnly = nearPending.filter(
  ({ fields: f }) => f.blockingCells === 0 && f.uncoveredGroups === 0 && f.blockingGroups > 0,
);
const stalls = pauses.filter((e) => e.fields.reason === 'ack-or-patch-stall');
const cascades = stalls.filter((e) =>
  area.some((a) => e.startMs >= a.atMs && e.startMs - a.atMs <= 2000),
);
const network = byName(samples.records ?? [], 'network.sample');
const gauges = (field) => network.map((e) => e.fields[field]);
const commits = byName(timeline, 'group.reconcile').filter(
  (e) => e.fields.stage === 'commit' && e.fields.to === 'near' && e.fields.ok,
);
const observedCommitFrames = new Set(commits.map((e) => e.frameId).filter(number));
const canIdentifyCommits = lookup('nearCommits') >= 0 || observedCommitFrames.size > 0;
const gateSlices = byName(timeline, 'group.handoff').filter((e) => e.fields.gating);
const cover = byName(observations, 'area.near-cover');
const coverAges = cover.map((e) => e.fields.requestedAgeMs);
const banners = byName(observations, 'area.banner');
const shown = banners.filter((e) => e.fields.suppressed === false);
const outside = shown.filter(
  (e) => !e.fields.areaPlan && ['loading', 'network'].includes(e.fields.kind),
);
const prepares = byName(timeline, 'group.prepare').filter((e) => !e.fields.publication);
const nearPrepares = prepares.filter((e) => e.fields.to === 'near');
const aborted = nearPrepares.filter(
  (e) => e.fields.code === 'ABORTED' && e.fields.abortReason === 'level-changed',
);
const eventWindow = (timeline.at(-1)?.atMs ?? 0) - (timeline[0]?.atMs ?? 0);
const lastPrepare = new Map();
let repeatDownloads = 0;
for (const event of prepares.toSorted((a, b) => a.startMs - b.startMs)) {
  const key = `${event.fields.scopeId}:${event.fields.groupId}`;
  if (event.startMs - lastPrepare.get(key) <= 60_000 && event.fields.httpMs > 0) repeatDownloads++;
  lastPrepare.set(key, event.startMs);
}
const cache = gauges('cacheBytes').filter(number);
const cacheLimit = 64 * 1024 * 1024;
const memory = (bytes) => (number(bytes) ? `${n(bytes / 2 ** 20)} MiB` : 'n/a');
const corrections = byName(timeline, 'prediction.correction');
const nearCorrections = corrections.filter(
  (e) => e.fields.correctionM > 1 && e.fields.nearestPlayerM < 2,
);
const current = (value, fallback = 'n/a') => value ?? fallback;
const present = (value) => (hasS94 ? value : 'n/a');
const resyncs = server.resyncs ?? server.room?.resyncs;
const resyncDelta =
  number(resyncs) && number(serverBefore.resyncs) && resyncs >= serverBefore.resyncs
    ? resyncs - serverBefore.resyncs
    : undefined;
const loop = server.eventLoop ?? server.loopDelay;

console.log(
  `S-94 | gate ${current(report.metrics?.streamingGate)} | frames ${ms(frameWindow || undefined)} of gameplay | transitions ${ms(transitionWindow || undefined)} of gameplay | events ${ms(eventWindow || undefined)}`,
);
console.log(
  `Overwritten records | frames ${current(frames.overwritten)} | transitions ${current(transitions.overwritten)} | events ${current(events.overwritten)} | samples ${current(samples.overwritten)}`,
);
console.log('| Metric | Retained observations |\n| --- | --- |');
function row(label, value) {
  console.log(`| ${label} | ${value} |`);
}
row(
  'Movement pauses from streaming, count / total',
  hasPauseHistory
    ? `${area.length} / ${ms(sum(area.map((e) => e.durationMs)))} (${rate(area.length, transitionWindow)})`
    : 'n/a',
);
row(
  'Pauses with pending near (including simultaneous blockers) / only near',
  present(`${nearPending.length} / ${nearOnly.length}`),
);
row(
  'Waiting frames outside a plan',
  percent(liveRows.filter((e) => e.phase === 'waiting').length, liveRows.length),
);
row(
  'Wait wall time outside a plan by reason (frame intervals)',
  frames.waitReasons
    ?.map((reason) => {
      const elapsed = sum(intervals.filter((e) => e.frame.reason === reason).map((e) => e.ms));
      return `${reason} ${ms(elapsed)} (${percent(elapsed, frameWindow)})`;
    })
    .join(', ') ?? 'n/a',
);
row(
  'Gate reconcile peak (ordinary / paused)',
  [false, true]
    .map((paused) => ms(max(rows.filter((e) => e.pausedBudget === paused).map((e) => e.gate))))
    .join(' / '),
);
row(
  'All reconcile peak / gate slice max / slice overrun max',
  [
    max(rows.map((e) => e.reconcile)),
    max(gateSlices.map((e) => e.durationMs)),
    max(gateSlices.map((e) => e.fields.budgetOverrunMs)),
  ]
    .map(ms)
    .join(' / '),
);
row('Near commit (p50 / p95 / max)', distribution(commits.map((e) => e.durationMs)));
row(
  'Render submission in a near commit frame (p50 / p95 / max)',
  distribution(rows.filter(isCommit).map((e) => e.render)),
);
row('Intervals >250 ms / >500 ms', frameWindow ? `${longLabel(250)} / ${longLabel(500)}` : 'n/a');
row(
  'Intervals >250 ms after gate work / after near commit',
  `${lookup('reconcileGateElapsedMs') < 0 ? 'n/a' : long(250).filter(({ frame }) => frame.gate > 0).length} / ${canIdentifyCommits ? long(250).filter(({ frame }) => isCommit(frame)).length : 'n/a'}`,
);
row(
  'Intervals >100 ms moving, without near commit',
  lookup('moving') < 0
    ? 'n/a'
    : rate(long(100).filter(({ frame }) => frame.moving && !isCommit(frame)).length, frameWindow),
);
row(
  'Banners shown by kind and reason',
  present(counts(shown.map((e) => `${e.fields.kind}/${e.fields.waitReason ?? 'none'}`))),
);
row(
  'Banners suppressed by kind',
  present(counts(banners.filter((e) => e.fields.suppressed).map((e) => e.fields.kind))),
);
row('Banner visible time (p50 / p95 / max)', distribution(shown.map((e) => e.fields.visibleMs)));
row(
  'Loading + network banners outside a plan',
  present(`${outside.length} (${rate(outside.length, transitionWindow)})`),
);
row(
  'Loading banners outside a plan without a movement-readiness blocker',
  present(
    outside.filter(
      ({ fields: f }) =>
        f.kind === 'loading' &&
        (f.waitReason !== 'streaming' || !(f.blockingCells > 0 || f.uncoveredGroups > 0)),
    ).length,
  ),
);
row(
  'Stalls, count / total / trigger',
  hasPauseHistory
    ? `${stalls.length} / ${ms(sum(stalls.map((e) => e.durationMs)))} / ${stalls.some((e) => e.fields.trigger) ? counts(stalls.map((e) => e.fields.trigger)) : 'n/a'}`
    : 'n/a',
);
row(
  'Stall RTT / patch age',
  [
    distribution(stalls.map((e) => e.fields.rttMs)),
    distribution(stalls.map((e) => e.fields.patchAgeMs)),
  ].join(' • '),
);
row(
  'Stalls within 2 s of an area resume / history or ACK stalls with patch age <200 ms',
  `${hasPauseHistory ? cascades.length : 'n/a'} / ${present(
    stalls.filter(
      ({ fields: f }) => ['history-age', 'ack-age'].includes(f.trigger) && f.patchAgeMs < 200,
    ).length,
  )}`,
);
row(
  'Far cover count / duration / request age',
  present(
    `${cover.length} (${rate(cover.length, transitionWindow)}) / ${distribution(cover.map((e) => e.durationMs))} / ${distribution(coverAges)}`,
  ),
);
row(
  'Far cover p95 when near was requested <500 ms earlier',
  ms(
    percentile(
      cover.filter((e) => e.fields.requestedAgeMs < 500).map((e) => e.durationMs),
      0.95,
    ),
  ),
);
row(
  'Near prepares aborted by level change / lost decode per minute',
  `${percent(aborted.length, nearPrepares.length)} / ${eventWindow > 0 ? ms((60_000 * sum(aborted.map((e) => e.fields.decodeMs))) / eventWindow) : 'n/a'}`,
);
row(
  'Near abort causes / decode p95',
  `${aborted.some((e) => e.fields.levelCause) ? counts(aborted.map((e) => e.fields.levelCause)) : 'n/a'} / ${ms(
    percentile(
      nearPrepares.map((e) => e.fields.decodeMs),
      0.95,
    ),
  )}`,
);
row(
  'Streaming peak / resident p90 / JS heap / cache peak',
  [
    report.streaming?.residencyBytes?.peakBytes ?? max(gauges('streamingPeakBytes')),
    percentile(gauges('streamingResidentBytes'), 0.9),
    report.measurements?.jsHeap?.usedBytes,
    max(cache),
  ]
    .map(memory)
    .join(' / '),
);
row(
  'Cache ≥90% of limit (network samples) / repeat prepares with HTTP within 60 s',
  `${percent(cache.filter((bytes) => bytes >= cacheLimit * 0.9).length, cache.length)} / ${percent(repeatDownloads, prepares.length)}`,
);
row('Corrections >1 m with another player <2 m away', present(nearCorrections.length));
row('Server resyncs (cumulative / delta)', `${current(resyncs)} / ${current(resyncDelta)}`);
row(
  'Server event loop p95 / p99 / max',
  [loop?.p95Ms, loop?.p99Ms, loop?.maxMs].map(ms).join(' / '),
);
row('Editor selection after entering far cover', 'manual');
