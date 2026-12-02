import { basename, join } from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { runBrowser, chromeFlags, locateChrome } from './browser.js';
import { inspectHost } from './host.js';
import { renderWorkColumns } from './metrics.js';
import { baselineSha, baselineLayoutSha, layoutIdentity, readLayout } from './layout.js';
import { baselineRouteSha, readOptions, schedule, usage } from './options.js';
import { delay, writeJson } from './process.js';
import {
  makeRun,
  summarize,
  summaryMarkdown,
  type Harness,
  type LayoutInput,
  type Outcome,
  type RunIdentity,
} from './series.js';
import {
  buildCache,
  createOutput,
  freePort,
  git,
  prepareBuild,
  resolveRefs,
  testDatabase,
  withStand,
} from './stand.js';

async function main(signal: AbortSignal) {
  const options = await readOptions(process.argv.slice(2));
  if (!options) {
    console.log(usage);
    return;
  }
  const input = await readLayout(options.layout, options.layoutSha, options.route.world);
  const layout: LayoutInput = {
    ...layoutIdentity(input.snapshot),
    sha256: input.digest,
    file: basename(options.layout),
  };
  const refs = await resolveRefs(options.refs);
  if (!options.url) testDatabase();
  const chrome = await locateChrome(options.chrome);
  const flags = chromeFlags(options);
  const [host, commit, gitStatus] = await Promise.all([
    inspectHost(),
    git(['rev-parse', 'HEAD']),
    git(['status', '--porcelain']),
  ]);
  const harness: Harness = {
    commit,
    dirty: gitStatus.length > 0,
    routeId: options.route.id,
    routeVersion: options.route.version,
    routeSha256: options.routeSha,
  };
  const ref = options.reference ? JSON.parse(await readFile(options.reference, 'utf8')) : null;
  if (
    ref &&
    (ref.schema !== 'su.perf-city.series/1' ||
      ref.status !== 'completed' ||
      !Array.isArray(ref.byCommit))
  )
    throw new Error('--reference must be a completed perf-city series or baseline summary');
  const outcomes: Outcome[] = [];
  const summary = (status: Parameters<typeof summarize>[7]) =>
    summarize(options, refs, host, harness, layout, outcomes, ref, status);
  const update = async (status: Parameters<typeof summarize>[7]) => {
    const series = summary(status);
    await writeJson(join(options.out, 'series.json'), series);
    await writeFile(join(options.out, 'summary.md'), summaryMarkdown(series));
    return series;
  };
  await mkdir(buildCache, { recursive: true });
  const seriesLock = join(buildCache, '..', '.active-series');
  await mkdir(seriesLock).catch((error) => {
    if (error.code === 'EEXIST') throw new Error(`Another perf-city series holds ${seriesLock}`);
    throw error;
  });
  let outCreated = false;
  const runtime = join(options.out, '.runtime');
  try {
    await createOutput(options.out);
    outCreated = true;
    const profiles = join(runtime, 'profiles');
    const stagedLayout = join(runtime, 'layout.json');
    await mkdir(profiles, { recursive: true });
    await writeFile(stagedLayout, input.bytes);
    await update('running');
    for (const target of new Map(refs.map((ref) => [ref.directory, ref])).values())
      await prepareBuild(target, signal);
    const port = options.url ? 0 : await freePort();
    for (const [index, slot] of schedule(options, refs).entries()) {
      signal.throwIfAborted();
      const target = refs.find((ref) => ref.label === slot.label)!;
      const pair = `${slot.mode}-${slot.label}-${slot.repeat}`;
      const id = `${String(index + 1).padStart(3, '0')}-${pair}-${slot.entry}`;
      const out = join(options.out, 'runs', id);
      await mkdir(out, { recursive: true });
      const run: RunIdentity = {
        ...slot,
        id,
        ordinal: index + 1,
        seriesId: options.seriesId,
        startedAt: new Date().toISOString(),
        cooldownMs: options.cooldownMs,
      };
      console.log(
        `Run ${id} (${target.sha.slice(0, 8)})${slot.primer ? ' — warm cache primer' : ''}`,
      );
      const file = 'runs/' + id + '/run.json';
      try {
        const profile = join(profiles, pair);
        if (slot.entry === 'cold') await mkdir(profile);
        const runHost = host.platform === 'win32' ? await inspectHost() : host;
        const result = await withStand(
          target,
          options,
          input.snapshot,
          stagedLayout,
          port,
          out,
          signal,
          async (stand) => {
            // Let the test host cool after restoring the layout and publishing the room.
            await delay(index ? options.cooldownMs : options.preCooldownMs, signal);
            run.startedAt = new Date().toISOString();
            const data = await runBrowser(
              chrome,
              flags,
              profile,
              options,
              stand,
              runHost,
              slot.primer ? 'control' : slot.mode,
              out,
              signal,
            );
            const columns = [
              'frameId',
              'atMs',
              'intervalMs',
              'workElapsedMs',
              'renderSubmitMs',
              'planningMs',
              'outcome',
              'phase',
              'callbackMs',
              'rafIntervalMs',
              'gpuMs',
              'gpuStatus',
              'window',
              'reconcileMs',
              'reconcileSlices',
              'reconcilePauseSync',
              'graphicsFrameCalls',
              'projectionRebuilds',
              'cameraMatrixReads',
              'viewportReads',
              'planningEarlyElapsedMs',
              'selectionPasses',
              'groupEvaluations',
              'coverageBuilds',
              'coverageRevisionSteps',
              ...renderWorkColumns,
            ] as const;
            await writeJson(join(out, 'frames.json'), {
              schema: 'su.perf-city.frames/1',
              columns,
              rows: data.frames.map((frame) => columns.map((column) => frame[column])),
            });
            const record = makeRun(data, stand, target, run, harness, runHost, layout);
            await writeJson(join(out, 'run.json'), record);
            return record;
          },
        );
        outcomes.push({ run, file, result });
        // A warm run must restart after a proven orderly Chrome shutdown.
        if (
          slot.entry === 'cold' &&
          !result.browser.cleanShutdown &&
          (slot.mode === 'cpu' ? options.cpuEntries : options.entries).includes('warm')
        )
          throw new Error('Chrome did not close cleanly before the requested warm launch');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const prior = outcomes.find((o) => o.run.id === run.id);
        if (prior) prior.error = message;
        else {
          await writeJson(join(out, 'run.json'), {
            schema: 'su.perf-city.run/1',
            run,
            harness,
            build: { requestedRef: target.ref, expectedSha: target.sha },
            error: message,
            validity: { comparable: false, reasons: ['run-failed'] },
          });
          outcomes.push({ run, file, result: null, error: message });
        }
        throw error;
      }
      await update('running');
    }
    const series = await update('completed');
    const gpuRuns = outcomes.flatMap((o) =>
      o.result?.run.mode === 'gpu' && !o.run.primer ? [o.result] : [],
    );
    const controls = outcomes.flatMap((o) =>
      o.result?.run.mode === 'control' && !o.run.primer ? [o.result] : [],
    );
    const referenceSuite =
      refs.length === 2 &&
      refs.every((r) => r.sha === baselineSha && !r.worktree) &&
      options.repeats >= 3 &&
      options.quality === 'standard' &&
      options.routeSha === baselineRouteSha &&
      options.layoutSha === baselineLayoutSha &&
      options.cooldownMs >= 60_000 &&
      options.preCooldownMs >= 120_000 &&
      options.entries.length === 2 &&
      gpuRuns.length === 4 * options.repeats &&
      controls.length === 2 * options.repeats &&
      [...gpuRuns, ...controls].every(
        (r) => r.validity.comparable && r.stationary.every((p) => p.validity.comparable),
      ) &&
      !series.issues.length;
    if (referenceSuite)
      await writeJson(join(options.out, 'baseline-1104c52b.json'), {
        ...series,
        order: series.order.map(({ file: _file, ...run }) => run),
        artifactPolicy: 'Raw artifacts accompany S-64',
      });
    const diagnosticRuns = outcomes.flatMap((o) => (o.result?.cpu ? [o.result] : []));
    const rejected = outcomes.some(
      ({ result, run }) =>
        !run.primer &&
        result &&
        (run.mode === 'cpu' ? result.validity.reasons.length > 0 : !result.validity.comparable),
    );
    if (
      rejected ||
      series.issues.length ||
      diagnosticRuns.some((r) => !r.cpu?.logicalCountersAvailable)
    )
      process.exitCode = 2;
    console.log(`Perf-city evidence: ${options.out}`);
  } catch (error) {
    if (outCreated) await update('failed');
    throw error;
  } finally {
    try {
      if (outCreated)
        await rm(runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } finally {
      await rm(seriesLock, { recursive: true, force: true });
    }
  }
}

const controller = new AbortController();
const abort = (name: NodeJS.Signals) => controller.abort(new Error(`Stopped on ${name}`));
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
try {
  await main(controller.signal);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
}
