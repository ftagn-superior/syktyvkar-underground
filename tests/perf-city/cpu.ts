import type { Browser, CDPSession } from 'playwright';
import { createWriteStream } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync } from 'node:zlib';
import { powershell, psFlags, type Host } from './host.js';
import { delay, startChild, stopChild, until, writeJson, type Child } from './process.js';
import { overlap, type Measurements, type Span } from './metrics.js';

const stepMs = 250;
export const traceCategories = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'blink.user_timing',
  'toplevel',
  'gpu',
  'gpu.angle',
  'v8.execute',
  'disabled-by-default-v8.cpu_profiler',
];
type TraceComplete = { stream?: string; dataLossOccurred: boolean };

async function saveTrace(cdp: CDPSession, handle: string, file: string) {
  async function* chunks() {
    for (;;) {
      const part = (await cdp.send('IO.read', { handle, size: 1024 * 1024 })) as {
        base64Encoded?: boolean;
        data: string;
        eof: boolean;
      };
      yield Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
      if (part.eof) break;
    }
  }
  try {
    await pipeline(Readable.from(chunks()), createWriteStream(file));
  } finally {
    await cdp.send('IO.close', { handle }).catch(() => undefined);
  }
}

export async function startCpu(
  browser: Browser,
  chromePid: number,
  serverPid: number | null,
  out: string,
  signal: AbortSignal,
) {
  const traceFile = join(out, 'trace.json.gz');
  const countersFile = join(out, 'counters.jsonl');
  const samplerStop = join(out, '.sampler-stop');
  const cdp = await browser.newBrowserCDPSession();
  let traceIssue: string | null = null;
  let samplerIssue: string | null =
    process.platform === 'win32' ? null : 'Windows CIM unavailable on this OS';
  let sampler: Child | undefined;
  let active = false;
  try {
    if (process.platform === 'win32') {
      sampler = await startChild(
        powershell,
        [
          ...psFlags,
          '-ChromePid',
          String(chromePid),
          '-ServerPid',
          String(serverPid ?? 0),
          '-StepMs',
          String(stepMs),
          '-OutputPath',
          countersFile,
          '-StopPath',
          samplerStop,
        ],
        join(out, 'counters.log'),
      );
      try {
        await until(
          async () => ((await stat(countersFile).catch(() => null))?.size ? true : null),
          'Windows CPU sampler did not emit a first reading',
          20_000,
          signal,
          sampler,
        );
      } catch (error) {
        samplerIssue = String(error);
      }
    }
    signal.throwIfAborted();
    try {
      await cdp.send('Tracing.start', {
        traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: traceCategories },
        transferMode: 'ReturnAsStream',
        streamFormat: 'json',
        streamCompression: 'gzip',
      });
      active = true;
    } catch (error) {
      traceIssue = String(error);
    }
    return {
      async finish() {
        let dataLoss = false;
        try {
          if (sampler) await writeFile(samplerStop, '');
          if (active) {
            const completed = new Promise<TraceComplete>((resolve) =>
              cdp.once('Tracing.tracingComplete', resolve),
            );
            await cdp.send('Tracing.end');
            const timeout = new AbortController();
            try {
              const result = await Promise.race([
                completed,
                delay(45_000, timeout.signal).then(() => {
                  throw new Error('Chrome trace flush timed out');
                }),
              ]);
              dataLoss = result.dataLossOccurred ?? false;
              if (!result.stream) throw new Error('Chrome did not return the trace stream');
              await saveTrace(cdp, result.stream, traceFile);
            } finally {
              timeout.abort();
            }
          }
        } catch (error) {
          traceIssue = String(error);
        } finally {
          if (sampler) {
            if (
              !(await Promise.race([
                sampler.exited.then(() => true),
                delay(1200).then(() => false),
              ]))
            )
              await stopChild(sampler);
            const result = await sampler.exited;
            await rm(samplerStop, { force: true });
            if (result.code !== 0 && !samplerIssue)
              samplerIssue = 'Windows CPU sampler exited early; see counters.log';
          }
          await cdp.detach().catch(() => undefined);
        }
        let counters = (await readFile(countersFile, 'utf8').catch(() => '')).trim();
        if (counters && !counters.endsWith('}')) {
          counters = counters.slice(0, counters.lastIndexOf('\n'));
          samplerIssue ??= 'Last CPU sample was truncated';
        }
        return {
          traceFile: traceIssue ? null : traceFile,
          dataLoss,
          traceIssue,
          samplerIssue,
          samples: counters
            ? counters.split(/\r?\n/).map((line) => JSON.parse(line) as RawCounters)
            : [],
        };
      },
    };
  } catch (error) {
    if (sampler) await stopChild(sampler);
    await cdp.detach().catch(() => undefined);
    throw error;
  }
}

type RawProcessor = {
  name: string;
  idle100ns: string;
  time100ns: string;
  utility: string;
  utilityBase: string;
  performance: string;
  performanceBase: string;
};
type RawProcess = {
  pid: number;
  started: string | null;
  name: string;
  kind: string;
  cpuMs: number | null;
};
type RawCounters = {
  processorUtcMs: number;
  processUtcMs: number;
  queryStartedUtcMs: number;
  processors: RawProcessor[] | null;
  processes: RawProcess[];
  errors: Record<string, string>;
};
function delta(current: string, previous: string) {
  if (!/^\d+$/.test(current) || !/^\d+$/.test(previous)) return null;
  const diff = BigInt(current) - BigInt(previous);
  return diff >= 0n ? Number(diff) : null;
}
function processorDelta(a: RawProcessor, b: RawProcessor) {
  const time = delta(b.time100ns, a.time100ns);
  const idle = delta(b.idle100ns, a.idle100ns);
  const ratio = (value: 'utility' | 'performance', base: 'utilityBase' | 'performanceBase') => {
    const n = delta(b[value], a[value]),
      d = delta(b[base], a[base]);
    return n === null || !d ? null : n / d;
  };
  return {
    busyPct: time && idle !== null ? Math.min(100, Math.max(0, 100 * (1 - idle / time))) : null,
    intervalMs: time === null ? null : time / 10_000,
    utilityPct: ratio('utility', 'utilityBase'),
    performancePct: ratio('performance', 'performanceBase'),
  };
}

export function counterIntervals(samples: RawCounters[], logical: number) {
  return samples.slice(1).map((current, i) => {
    const previous = samples[i];
    const raw =
      previous.processors && current.processors
        ? current.processors.map((b) => {
            const a = previous.processors?.find((x) => x.name === b.name);
            return {
              name: b.name,
              ...(a
                ? processorDelta(a, b)
                : { busyPct: null, intervalMs: null, utilityPct: null, performancePct: null }),
            };
          })
        : null;
    const intervalMs = current.processUtcMs - previous.processUtcMs;
    const former = new Map(previous.processes.map((p) => [p.pid, p]));
    const proc = current.processes.map((p) => {
      const old = former.get(p.pid);
      const cpuMs =
        old &&
        old.started &&
        old.started === p.started &&
        old.cpuMs !== null &&
        p.cpuMs !== null &&
        p.cpuMs >= old.cpuMs
          ? p.cpuMs - old.cpuMs
          : null;
      return { ...p, cpuMs };
    });
    const usage = (cpuMs: number) => ({
      cpuMs,
      coreEquiv: intervalMs > 0 ? cpuMs / intervalMs : null,
      machinePct: intervalMs > 0 && logical > 0 ? (100 * cpuMs) / (intervalMs * logical) : null,
    });
    const chrome = proc.filter((p) => p.kind.startsWith('chrome/'));
    const tracked = (rows: typeof proc) => {
      const values = rows.flatMap((p) => (p.cpuMs === null ? [] : [p.cpuMs]));
      return values.length
        ? {
            ...usage(values.reduce((a, b) => a + b, 0)),
            measuredProcesses: values.length,
            totalProcesses: rows.length,
          }
        : null;
    };
    return {
      startUtcMs: previous.processorUtcMs,
      endUtcMs: current.processorUtcMs,
      stepMs: current.processorUtcMs - previous.processorUtcMs,
      processStartUtcMs: previous.processUtcMs,
      processEndUtcMs: current.processUtcMs,
      processIntervalMs: intervalMs,
      logical: raw?.filter((row) => !/_Total$/i.test(row.name)) ?? null,
      total: raw?.find((row) => row.name === '_Total') ?? null,
      chrome: {
        usage: current.errors.chromeTree || previous.errors.chromeTree ? null : tracked(chrome),
        byType: Object.fromEntries(
          [...new Set(chrome.map((p) => p.kind.slice(7)))].map((type) => [
            type,
            tracked(chrome.filter((p) => p.kind === 'chrome/' + type)),
          ]),
        ),
        observedProcesses: chrome.length,
        missingCurrentPids: chrome.filter((p) => p.cpuMs === null).map((p) => p.pid),
        exitedProcesses: previous.processes
          .filter(
            (p) =>
              p.kind.startsWith('chrome/') &&
              !chrome.some((c) => c.pid === p.pid && c.started === p.started),
          )
          .map((p) => p.pid),
      },
      server: tracked(proc.filter((p) => p.kind === 'server')),
      sampler: tracked(proc.filter((p) => p.kind === 'sampler')),
      other: proc
        .filter((p) => p.kind === 'other' && p.cpuMs !== null)
        .sort((a, b) => b.cpuMs! - a.cpuMs!)
        .slice(0, 5)
        .map((p) => ({ pid: p.pid, name: p.name, ...usage(p.cpuMs!) })),
      errors: current.errors,
    };
  });
}

type ProfileNode = {
  id: number;
  children?: number[];
  parent?: number;
  callFrame?: { functionName?: string; url?: string; lineNumber?: number };
};
type TraceEvent = {
  name: string;
  cat?: string;
  ph: string;
  pid: number;
  tid: number;
  ts: number;
  dur?: number;
  id?: string;
  args?: {
    name?: string;
    data?: {
      message?: string;
      cpuProfile?: { nodes?: ProfileNode[]; samples?: number[] };
      timeDeltas?: number[];
    };
  };
};
type ClockProbe = { offsetMs: number; uncertaintyMs: number; pageMs: number; utcMs: number };

function traceSpans(events: TraceEvent[], pid: number, tid: number, offsetMs: number) {
  const spans: Span[] = [];
  for (const event of events
    .filter(
      (e) =>
        e.pid === pid &&
        e.tid === tid &&
        e.ph === 'X' &&
        (e.name === 'RunTask' || e.name === 'ThreadControllerImpl::RunTask') &&
        (e.dur ?? 0) > 0,
    )
    .sort((a, b) => a.ts - b.ts || b.dur! - a.dur!)) {
    const startMs = event.ts / 1000 - offsetMs,
      endMs = startMs + event.dur! / 1000;
    if (endMs <= (spans.at(-1)?.endMs ?? -Infinity)) continue;
    spans.push({ startMs, endMs });
  }
  return spans;
}

export function profileSamples(events: TraceEvent[], pid: number, tid: number, offsetMs: number) {
  const profiles = events.filter((e) => e.pid === pid && e.tid === tid && e.name === 'Profile');
  // Chrome emits Profile on the sampled thread and ProfileChunk on its sampling worker.
  const chunks = events.filter((e) => e.pid === pid && e.name === 'ProfileChunk');
  const samples: (Span & {
    name: string;
    url: string | null;
    line: number | null;
    category: string;
  })[] = [];
  for (const head of profiles) {
    const parts = chunks.filter((e) => e.id === head.id).sort((a, b) => a.ts - b.ts);
    const nodes = new Map(
      parts.flatMap((p) => p.args?.data?.cpuProfile?.nodes ?? []).map((node) => [node.id, node]),
    );
    const parents = new Map<number, number>();
    for (const { id, parent, children } of nodes.values()) {
      if (parent !== undefined) parents.set(id, parent);
      for (const child of children ?? []) parents.set(child, id);
    }
    const categories = new Map<number, string>();
    const category = (id: number) => {
      const cached = categories.get(id);
      if (cached) return cached;
      const stack: string[] = [];
      for (
        let cursor: number | undefined = id;
        cursor !== undefined && stack.length < 128;
        cursor = parents.get(cursor)
      )
        stack.push(nodes.get(cursor)?.callFrame?.functionName ?? '');
      const matches = (pattern: RegExp) => stack.some((fn) => pattern.test(fn));
      const label = matches(/\(garbage collector\)|\b(?:Minor|Major)GC\b/i)
        ? 'gc'
        : matches(/(?:bufferData|bufferSubData|texImage|texSubImage|compressedTexImage)/)
          ? 'upload'
          : matches(/_makeEffect|isReadyForSubMesh.*ShadowDepthWrapper/)
            ? 'depth-effect'
            : matches(/createEffect|_processShaderCodeAsync|ProcessIncludes|_prepareEffect/)
              ? 'main-effect'
              : matches(/_renderSubMeshForShadowMap|publishStatic/)
                ? 'shadow-map'
                : matches(
                      /prepareWork|prepareShaders|prepareRecipe|forceCompilation|loadAssetContainer|loadWorldCell/,
                    )
                  ? 'prepare'
                  : 'other';
      categories.set(id, label);
      return label;
    };
    // Profile.ts shares the translated trace clock. Embedded V8 startTime may use another domain.
    let cursor = head.ts / 1000 - offsetMs;
    for (const part of parts) {
      const row = part.args?.data;
      const ids = row?.cpuProfile?.samples ?? [],
        deltas = row?.timeDeltas ?? [];
      if (ids.length !== deltas.length) break;
      for (let i = 0; i < ids.length; i++) {
        const startMs = cursor;
        cursor += deltas[i] / 1000;
        const frame = nodes.get(ids[i])?.callFrame;
        if (frame && frame.functionName !== '(idle)' && cursor > startMs)
          samples.push({
            startMs,
            endMs: cursor,
            name: frame.functionName || '(anonymous)',
            category: category(ids[i]),
            url: frame.url || null,
            line:
              typeof frame.lineNumber === 'number' && frame.lineNumber >= 0
                ? frame.lineNumber + 1
                : null,
          });
      }
    }
  }
  return samples;
}

type Operation = Span & {
  operation: string;
  source: 'trace' | 'V8 samples';
  frameId?: number;
  endFrameId?: number;
};

export function renderTraceSpans(events: TraceEvent[], pid: number, tid: number, offsetMs: number) {
  const starts = new Map<string, { startMs: number; frameId: number }[]>();
  const operations: Operation[] = [];
  for (const event of events) {
    if (event.pid !== pid || event.tid !== tid || event.name !== 'TimeStamp') continue;
    const mark = /^su:f(\d+):([a-z-]+):(start|end)(?::(\d+))?$/.exec(
      event.args?.data?.message ?? '',
    );
    if (!mark) continue;
    const [, id, operation, edge, scope] = mark;
    const frameId = Number(id);
    const at = event.ts / 1000 - offsetMs;
    const key = scope ? `${operation}:${scope}` : `${operation}:${id}`;
    if (edge === 'start') {
      const stack = starts.get(key) ?? [];
      stack.push({ startMs: at, frameId });
      starts.set(key, stack);
    } else {
      const stack = starts.get(key);
      const start = stack?.pop();
      if (!stack?.length) starts.delete(key);
      if (start && at >= start.startMs)
        operations.push({ ...start, endMs: at, operation, source: 'trace', endFrameId: frameId });
    }
  }
  return operations;
}

function traceAttribution(
  events: TraceEvent[],
  rendered: Operation[],
  profile: ReturnType<typeof profileSamples>,
  offsetMs: number,
  rendererPid: number,
  rendererTid: number,
) {
  const gpu: Operation[] = [];
  const gc: Operation[] = [];
  for (const event of events) {
    if (event.ph !== 'X' || !(event.dur && event.dur > 0)) continue;
    const { name, ts, dur, pid, tid } = event;
    const span = { startMs: ts / 1000 - offsetMs, endMs: (ts + dur) / 1000 - offsetMs };
    if (name === 'GPUTask' || name.includes('ANGLEPlatformImpl::RunWorkerTask'))
      gpu.push({
        ...span,
        operation: name === 'GPUTask' ? 'gpu-task' : 'angle-worker',
        source: 'trace',
      });
    if (pid === rendererPid && tid === rendererTid && /^(?:MinorGC|MajorGC)$/.test(name))
      gc.push({ ...span, operation: 'gc', source: 'trace' });
  }
  const sampled: Operation[] = [];
  for (const sample of profile) {
    const previous = sampled.at(-1);
    if (previous?.operation === sample.category && sample.startMs === previous.endMs)
      previous.endMs = sample.endMs;
    else
      sampled.push({
        startMs: sample.startMs,
        endMs: sample.endMs,
        operation: sample.category,
        source: 'V8 samples',
      });
  }
  const indivisible = [
    ...gpu,
    ...gc,
    ...sampled.filter((s) =>
      ['depth-effect', 'main-effect', 'upload', 'prepare'].includes(s.operation),
    ),
  ];
  const top = (span: Span) =>
    indivisible
      .map((op) => ({ ...op, overlapMs: overlap(span, op), durationMs: op.endMs - op.startMs }))
      .filter((op) => op.overlapMs > 0)
      .sort((a, b) => b.overlapMs - a.overlapMs)
      .slice(0, 3);
  return {
    gpuTaskCount: gpu.filter((op) => op.operation === 'gpu-task').length,
    angleWorkerCount: gpu.filter((op) => op.operation === 'angle-worker').length,
    top,
    summarize(span: Span) {
      const estimates: Record<string, number> = {};
      let total = 0;
      for (const op of sampled) {
        const ms = overlap(span, op);
        if (!ms) continue;
        total += ms;
        estimates[op.operation] = (estimates[op.operation] ?? 0) + ms;
      }
      return {
        sampledMainThreadMs: total,
        sampledStacks: Object.entries(estimates)
          .map(([operation, ms]) => ({ operation, ms, fraction: ms / total }))
          .sort((a, b) => b.ms - a.ms),
        markedPhases: rendered.filter(
          (op) => overlap(span, op) > 0 && !op.operation.startsWith('effect-'),
        ),
        topOperations: top(span),
      };
    },
  };
}

function sampledFunctions(task: Span, samples: ReturnType<typeof profileSamples>) {
  const functions = new Map<
    string,
    { name: string; url: string | null; line: number | null; selfMsEstimate: number }
  >();
  for (const { startMs, endMs, name, url, line } of samples) {
    const ms = overlap(task, { startMs, endMs });
    if (!ms) continue;
    const key = JSON.stringify([name, url, line]);
    const entry = functions.get(key) ?? { name, url, line, selfMsEstimate: 0 };
    entry.selfMsEstimate += ms;
    functions.set(key, entry);
  }
  return [...functions.values()].sort((a, b) => b.selfMsEstimate - a.selfMsEstimate).slice(0, 5);
}

export async function correlateCpu(
  out: string,
  cpu: Awaited<ReturnType<Awaited<ReturnType<typeof startCpu>>['finish']>>,
  measured: Measurements,
  clock: { before: ClockProbe; after: ClockProbe; timeOriginUtcMs: number },
  host: Host,
) {
  let traceIssue = cpu.traceIssue;
  let events: TraceEvent[] = [];
  if (cpu.traceFile) {
    try {
      events = JSON.parse(gunzipSync(await readFile(cpu.traceFile)).toString('utf8')).traceEvents;
      if (!Array.isArray(events)) throw new Error('Invalid Chrome trace');
    } catch (error) {
      events = [];
      traceIssue = String(error);
    }
  }
  const names = new Map(
    events.filter((e) => e.name === 'thread_name').map((e) => [`${e.pid}:${e.tid}`, e.args?.name]),
  );
  const routeWindows = measured.windows.filter((window) => !window.derivedFrom);
  const marks = routeWindows.flatMap((window) =>
    (['start', 'end'] as const).map((boundary) => {
      const name = `su-perf:${window.name}:${boundary}`;
      const mark = events.find(
        (e) =>
          e.name === name &&
          e.cat?.includes('blink.user_timing') &&
          names.get(`${e.pid}:${e.tid}`) === 'CrRendererMain',
      );
      return {
        name,
        pageMs: window[boundary].atMs,
        traceUs: mark?.ts ?? null,
        offsetMs: mark ? mark.ts / 1000 - window[boundary].atMs : null,
        pid: mark?.pid,
        tid: mark?.tid,
      };
    }),
  );
  const offsets = marks
    .flatMap((m) => (m.offsetMs === null ? [] : [m.offsetMs]))
    .sort((a, b) => a - b);
  const sameThread =
    offsets.length === marks.length &&
    marks.every((m) => m.pid === marks[0].pid && m.tid === marks[0].tid);
  const offsetMs = sameThread ? (offsets[Math.floor(offsets.length / 2)] ?? null) : null;
  const markerSpreadMs = offsets.length > 1 ? offsets.at(-1)! - offsets[0] : null;
  if (offsetMs === null && !traceIssue)
    traceIssue = 'Route marks were missing or used different renderer threads';
  const driftMs = Math.abs(clock.after.offsetMs - clock.before.offsetMs);
  const pageToUtcOffsetMs = clock.before.offsetMs;
  const utc = (ms: number) => clock.timeOriginUtcMs + ms + pageToUtcOffsetMs;
  const page = (ms: number) => ms - clock.timeOriginUtcMs - pageToUtcOffsetMs;
  const traceTime = (ms: number) => (offsetMs === null ? null : (ms + offsetMs) * 1000);
  const range = {
    startMs: routeWindows[0].start.atMs,
    endMs: routeWindows.at(-1)!.end.atMs,
  };
  const mainTasks =
    offsetMs === null ? null : traceSpans(events, marks[0].pid!, marks[0].tid!, offsetMs);
  if (mainTasks && mainTasks.length === 0) traceIssue ??= 'Renderer RunTask events unavailable';
  const profile =
    offsetMs === null ? [] : profileSamples(events, marks[0].pid!, marks[0].tid!, offsetMs);
  const renderSpans =
    offsetMs === null ? [] : renderTraceSpans(events, marks[0].pid!, marks[0].tid!, offsetMs);
  const attribution =
    offsetMs === null
      ? null
      : traceAttribution(events, renderSpans, profile, offsetMs, marks[0].pid!, marks[0].tid!);
  const tasks =
    mainTasks
      ?.filter((task) => task.endMs - task.startMs >= 50 && overlap(task, range) > 0)
      .map((task) => ({
        ...task,
        durationMs: task.endMs - task.startMs,
        estimatedSelfTime: profile.length ? sampledFunctions(task, profile) : null,
      })) ?? null;
  const gpuThreads = [...names.entries()]
    .filter(([, name]) => name === 'CrGpuMain')
    .map(([key]) => key.split(':').map(Number));
  const gpuSpans =
    offsetMs === null || !gpuThreads.length
      ? null
      : gpuThreads.flatMap(([pid, tid]) => traceSpans(events, pid, tid, offsetMs));
  const spanSum = (spans: Span[], window: Span) =>
    spans.reduce((ms, span) => ms + overlap(span, window), 0);
  const markedSubmits = new Map(
    renderSpans.filter((op) => op.operation === 'render-submit').map((op) => [op.frameId, op]),
  );
  const submits = measured.frames.flatMap((frame) =>
    frame.renderSubmitMs === null || frame.workElapsedMs === null
      ? []
      : [
          {
            frameId: frame.frameId,
            endMs: frame.atMs + frame.workElapsedMs,
            startMs: frame.atMs + frame.workElapsedMs - frame.renderSubmitMs,
          },
        ].map((estimate) => markedSubmits.get(frame.frameId) ?? estimate),
  );
  const intervals = counterIntervals(cpu.samples, host.logicalProcessors);
  const windows = intervals.map((row, index) => {
    const span = { startMs: page(row.startUtcMs), endMs: page(row.endUtcMs) };
    const frames = measured.frames.filter((f) => f.atMs >= span.startMs && f.atMs < span.endMs);
    const clips = frames.flatMap((f) => f.intervalMs ?? []);
    return {
      index,
      ...row,
      ...span,
      startTraceUs: traceTime(span.startMs),
      endTraceUs: traceTime(span.endMs),
      frames: frames.length,
      maxFrameIntervalMs: clips.length ? Math.max(...clips) : null,
      longTaskMs: tasks ? spanSum(tasks, span) : null,
      reconcileMs: spanSum(measured.reconciles, span),
      renderSubmitMs: spanSum(submits, span),
      gpuMainTaskMs: gpuSpans ? spanSum(gpuSpans, span) : null,
    };
  });
  const slowFrames = [...measured.frames]
    .filter((f) => f.intervalMs !== null)
    .sort((a, b) => b.intervalMs! - a.intervalMs!);
  const top = new Map(
    slowFrames.filter((f, i) => i < 10 || f.intervalMs! > 100).map((f) => [f.frameId, f]),
  );
  const topSubmit = [...measured.frames]
    .filter((f) => f.renderSubmitMs !== null)
    .sort((a, b) => b.renderSubmitMs! - a.renderSubmitMs!)
    .slice(0, 5);
  const frameIds = new Set(measured.frames.map((f) => f.frameId));
  const newestFirst = [...measured.frames].reverse();
  const topReconcile = measured.reconciles
    .filter((r) => r.frameId !== null && frameIds.has(r.frameId))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 5);
  for (const frame of [
    ...topSubmit,
    ...measured.frames.filter((f) => topReconcile.some((r) => r.frameId === f.frameId)),
  ]) {
    top.set(frame.frameId, frame);
  }
  const byFrame = new Map(measured.frames.map((f) => [f.frameId, f]));
  const spikes = [...top.values()]
    .sort((a, b) => a.atMs - b.atMs)
    .map((frame) => {
      const span = {
        startMs: frame.atMs - (frame.intervalMs ?? 0),
        endMs: frame.atMs + (frame.workElapsedMs ?? 0),
      };
      const atUtc = utc(frame.atMs);
      const preceding = byFrame.get(frame.frameId - 1);
      const previousCallbackEnd = preceding
        ? preceding.atMs + (preceding.workElapsedMs ?? 0)
        : span.startMs;
      const submit = markedSubmits.get(frame.frameId);
      return {
        ...frame,
        utcMs: atUtc,
        traceUs: traceTime(frame.atMs),
        reconcile: measured.reconciles.filter(
          (r) => r.frameId === frame.frameId || overlap(r, span) > 0,
        ),
        longTasks: tasks?.filter((t) => overlap(t, span) > 0) ?? null,
        attribution: attribution && {
          ...attribution.summarize(span),
          renderSubmit: submit ? attribution.summarize(submit) : null,
          beforeCallback: attribution.summarize({
            startMs: Math.max(span.startMs, previousCallbackEnd),
            endMs: frame.atMs,
          }),
        },
        predictionPause: measured.pauses.filter((p) => overlap(p, span) > 0),
        logicalCounterWindow:
          windows.find((w) => atUtc >= w.startUtcMs && atUtc < w.endUtcMs)?.index ?? null,
        processCounterWindow:
          windows.find((w) => atUtc >= w.processStartUtcMs && atUtc < w.processEndUtcMs)?.index ??
          null,
      };
    });
  const counterCoverage = measured.windows.map((passage) => {
    const span = { startMs: passage.start.atMs, endMs: passage.end.atMs };
    const seen = windows.filter((w) => overlap(w, span) > 0);
    return {
      window: passage.name,
      intervals: seen.length,
      withLogicalProcessors: seen.filter(
        (w) =>
          w.logical?.length === host.logicalProcessors &&
          w.logical.every((p) => p.busyPct !== null),
      ).length,
      withChrome: seen.filter((w) => w.chrome.usage !== null).length,
    };
  });
  const countersAvailable =
    !cpu.samplerIssue &&
    counterCoverage
      .filter((w) => routeWindows.some((window) => window.name === w.window))
      .every((w) => w.withLogicalProcessors > 0 && w.withChrome > 0);
  const result = {
    schema: 'su.perf-city.cpu/1',
    sources: {
      logicalProcessors: 'Get-CimInstance Win32_PerfRawData_Counters_ProcessorInformation',
      topology: 'Win32_Processor',
      chromeTree: 'Win32_Process.ParentProcessId',
      processCpu: 'System.Diagnostics.Process.TotalProcessorTime',
      trace: 'Chrome CDP Tracing',
      ranges: {
        busyPct: '0–100 per logical processor, system-wide (inverse idle counter, clamped)',
        performanceAndUtilityPct: 'raw AVERAGE_BULK delta / base delta, may exceed 100',
        cpuMs: 'process CPU time across threads within the wall-clock interval, ms',
        coreEquiv: 'cpuMs / processIntervalMs, one unit per fully busy logical processor',
        machinePct: '100 × coreEquiv / logicalProcessors',
      },
    },
    physicalCores: host.physicalCores,
    logicalProcessors: host.logicalProcessors,
    nominalStepMs: stepMs,
    trace: {
      categories: traceCategories,
      issue: traceIssue,
      dataLoss: cpu.dataLoss,
      rendererPid: sameThread ? marks[0].pid : null,
      rendererTid: sameThread ? marks[0].tid : null,
      gpuThreads,
      gpuMainTaskMs: gpuSpans ? spanSum(gpuSpans, range) : null,
      profileSamples: profile.length || null,
      markedSpans: renderSpans.length,
      gpuTasks: attribution?.gpuTaskCount ?? null,
      angleWorkerTasks: attribution?.angleWorkerCount ?? null,
      topOperations:
        attribution?.top(range).map((op) => ({
          ...op,
          frameId:
            op.frameId || newestFirst.find((frame) => frame.atMs <= op.startMs)?.frameId || null,
        })) ?? null,
      longTasks: tasks?.length ?? null,
    },
    counterStatus: countersAvailable
      ? 'reported'
      : (cpu.samplerIssue ?? 'No complete Windows counter intervals'),
    clock: {
      ...clock,
      marks,
      traceOffsetMs: offsetMs,
      markerSpreadMs,
      driftMs,
      pageToUtcOffsetMs,
      flags: [
        markerSpreadMs !== null && markerSpreadMs > 1 ? 'trace-clock-spread' : null,
        driftMs > 5 ? 'utc-clock-drift' : null,
      ].filter(Boolean),
    },
    counterCoverage,
    windows,
    spikes,
    longTasks: tasks,
  };
  await writeJson(join(out, 'correlation.json'), result);
  return {
    traceIssue,
    traceDataLoss: cpu.dataLoss,
    traceClockSpreadMs: markerSpreadMs,
    utcClockDriftMs: driftMs,
    logicalCountersAvailable: countersAvailable,
    counterStatus: result.counterStatus,
    profileSamples: result.trace.profileSamples,
    longTasks: result.trace.longTasks,
  };
}
