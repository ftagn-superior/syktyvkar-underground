import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Constants } from '@babylonjs/core/Engines/constants';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { validateWorldManifest } from '../../packages/contracts/src/index';
import { locateChrome } from '../perf-city/browser';
import { inspectHost } from '../perf-city/host';
import { FRAME_QUERY_CAPACITY } from './frame-queries';
import { expectedTerrainLast } from './terrain-order-check';
import {
  bracketDelta,
  distribution,
  layerOrder,
  matchesLayer,
  scenarioLayers,
  standardTarget,
  type Scenario,
  type Variant,
} from './metrics';
import type { PassBench } from './scene';

const usage =
  'pnpm perf:c0 [--suite c0|effects|standard|all] [--world-dir dist/worlds/ring-block] [--chrome path]\n' +
  '  [--out path] [--sample-ms 5000] [--load-timeout-ms 180000] [--software --smoke] [--serve]\n' +
  '  Standard: [--terrain-order [--visual-only]] [--zoom 1|3] [--time 12|0]';
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    suite: { type: 'string', default: 'c0' },
    'world-dir': { type: 'string', default: 'dist/worlds/ring-block' },
    chrome: { type: 'string' },
    out: { type: 'string' },
    software: { type: 'boolean' },
    smoke: { type: 'boolean' },
    serve: { type: 'boolean' },
    'terrain-order': { type: 'boolean' },
    'visual-only': { type: 'boolean' },
    zoom: { type: 'string' },
    time: { type: 'string' },
    'sample-ms': { type: 'string' },
    'load-timeout-ms': { type: 'string', default: '180000' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
const suite = values.suite;
if (suite !== 'c0' && suite !== 'effects' && suite !== 'standard' && suite !== 'all')
  throw new Error(usage);
const orderMode = !!values['terrain-order'];
const visualOnly = !!values['visual-only'];
const standardZoom = values.zoom ?? '3';
const standardTime = values.time ?? '12';
if (suite !== 'standard' && (orderMode || values.zoom || values.time)) throw new Error(usage);
if (visualOnly && (!orderMode || values.serve)) throw new Error(usage);
if (!['1', '3'].includes(standardZoom) || !['12', '0'].includes(standardTime))
  throw new Error(usage);
const fullViewport = suite === 'standard' ? [1920, 1080] : [1440, 900];
const [width, height] = values.smoke ? [320, suite === 'standard' ? 180 : 200] : fullViewport;
const timeout = Number(values['load-timeout-ms']);
if (!Number.isInteger(timeout) || timeout < 1000) throw new Error('Invalid load timeout');
const sampleMs = Number(values['sample-ms'] ?? (values.smoke ? 650 : 5000));
if (!Number.isInteger(sampleMs) || sampleMs < 500) throw new Error('Invalid sample duration');
const plan = values.smoke
  ? { repeats: 1, warmMs: 300, sampleMs }
  : { repeats: 2, warmMs: 1800, sampleMs };
const worldDir = resolve(values['world-dir']!);
const manifestBytes = await readFile(join(worldDir, 'manifest.json'));
const manifest = validateWorldManifest(JSON.parse(manifestBytes.toString('utf8')));
if (manifest.worldId !== 'ring-block') throw new Error('Use an authored ring-block publication');
const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
const out = resolve(
  values.out ?? join('output/perf-c0', new Date().toISOString().replaceAll(/[:.]/g, '-')),
);
await mkdir(dirname(out), { recursive: true });
await mkdir(out);
const bundle = await build({
  entryPoints: ['tests/perf-c0/scene.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
});
const app = bundle.outputFiles[0].contents;
const html = `<!doctype html><meta charset="utf-8"><title>S-66 preview loading</title>
<style>body{margin:0;background:#101820}canvas{display:block;width:${width}px;height:${height}px}
#labels{display:none}</style><canvas id="bench" width="${width}" height="${height}"></canvas>
<div id="labels"></div><script type="module" src="/app.js"></script>`;
const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  try {
    if (path === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8').end(html);
    } else if (path === '/app.js') {
      res.setHeader('content-type', 'text/javascript').end(app);
    } else if (path === '/world/manifest.json') {
      res.setHeader('content-type', 'application/json').end(manifestBytes);
    } else if (path.startsWith('/world/') && Object.hasOwn(manifest.files, path.slice(7))) {
      res.end(await readFile(join(worldDir, path.slice(7))));
    } else if (path === '/favicon.ico') {
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end();
    }
  } catch {
    res.writeHead(500).end();
  }
});
await new Promise<void>((ready, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', ready);
});
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Fixture did not bind to loopback');
const origin = 'http://127.0.0.1:' + address.port;
const scenarios: Scenario[] = suite === 'all' ? ['c0', 'effects'] : [suite];
const zoom = { c0: '1', effects: '4', standard: standardZoom };
const url = (scenario: Scenario, capture: boolean) => {
  const query = new URLSearchParams({
    scenario,
    initialZoom: zoom[scenario],
    time: scenario === 'standard' ? standardTime : '12',
    terrainOrder: orderMode ? '1' : '0',
    timeout: String(timeout),
    capture: capture ? '1' : '0',
  });
  return origin + '/?' + query;
};

type Trial = Awaited<ReturnType<PassBench['measure']>>;
type Result = ReturnType<typeof summarize>;
type Block = {
  name: Scenario;
  baseline: PassBench['baseline'];
  baselineShadowRefresh: PassBench['baselineShadowRefresh'];
  defaultOrder?: PassBench['baseline'];
  passport: PassBench['passport'];
  browserErrors: string[];
  trials: (Result & { repeat: number })[];
};

function withoutLayer(inventory: Block['baseline'], variant: Variant) {
  return inventory.commands
    .filter((command) => !('api' in command) || !matchesLayer(command, variant))
    .map((command) =>
      variant === 'sky-clear' && 'color' in command && command.target === 0
        ? { ...command, color: false }
        : command,
    );
}

function staticShadowDraws(inventory: Block['baselineShadowRefresh'], variant: Variant) {
  return inventory?.commands.filter(
    (c) => 'api' in c && c.shadow === 'static' && matchesLayer(c, variant),
  ).length;
}

function summarize(trial: Trial, hardware: boolean, block: Block) {
  const frames = trial.timestamps;
  const gpu = distribution(trial.gpu.map(({ ms }) => ms));
  const draws = distribution(frames.map((f) => f.drawCalls));
  const triangles = distribution(frames.map((f) => f.activeIndices / 3));
  const raf = distribution(frames.slice(1).map((f, index) => f.atMs - frames[index].atMs));
  const coverage = trial.requestedIntervals ? gpu.n / trial.requestedIntervals : 0;
  const expectedCommands =
    trial.variant === 'terrain-order-default'
      ? block.defaultOrder!.commands
      : withoutLayer(block.baseline, trial.variant);
  const commandInvariant =
    JSON.stringify(expectedCommands) === JSON.stringify(trial.inventory.commands);
  const shadowInvariant =
    trial.timedStaticRefreshes === 0 &&
    !trial.inventory.commands.some((c) => 'api' in c && c.shadow === 'static') &&
    (orderMode
      ? trial.staticRefreshes === block.passport.shadowMaps.staticRefreshes
      : JSON.stringify(
          block.baselineShadowRefresh && withoutLayer(block.baselineShadowRefresh, trial.variant),
        ) === JSON.stringify(trial.shadowRefresh?.commands ?? null));
  const drawInvariant =
    draws.min === draws.max && draws.min === expectedCommands.filter((c) => 'api' in c).length;
  const constraints = [
    ...(hardware ? [] : ['non-hardware run']),
    ...(trial.queries.status === 'collecting' ? [] : [trial.queries.status]),
    ...(trial.hidden ? ['hidden page'] : []),
    ...(trial.framebuffer.width === width && trial.framebuffer.height === height
      ? []
      : ['framebuffer changed']),
    ...(trial.requestedIntervals === frames.length ? [] : ['unexpected number of GPU intervals']),
    ...(gpu.n >= 60 && coverage >= 0.25 ? [] : ['insufficient valid GPU samples']),
    ...(gpu.n + trial.queries.busySkips === trial.requestedIntervals
      ? []
      : ['unaccounted GPU intervals']),
    ...(trial.queries.disjoint +
      trial.queries.expired +
      trial.queries.lost +
      trial.queries.errors +
      trial.queries.conflicts +
      trial.queries.invalidResults ===
    0
      ? []
      : ['GPU query loss or disjoint']),
    ...(commandInvariant ? [] : ['command stream differs from the expected variant']),
    ...(shadowInvariant ? [] : ['unexpected static shadow refresh or draw stream']),
    ...(drawInvariant ? [] : ['draw counter disagrees with command capture']),
  ];
  return {
    variant: trial.variant,
    scope: trial.scope,
    gpu,
    draws,
    triangles,
    raf,
    coverage,
    busySkips: trial.queries.busySkips,
    isolationValid: commandInvariant && shadowInvariant && drawInvariant,
    valid: constraints.length === 0,
    constraints,
    inventory: trial.inventory.calls,
    staticShadowDraws: staticShadowDraws(trial.shadowRefresh, trial.variant),
  };
}

const f = (value: number | null) => (value === null ? '—' : value.toFixed(2));
function reportOrder(block: Block) {
  const lines = [
    '',
    '| Repeat | Off − mean on GPU p50 (ms) | On p50 spread (ms) | On drift | Worst on − off GPU p95 (ms) | Worst on − off RAF p50 / p95 (ms) | Decision |',
    '|---|---|---|---|---|---|---|',
  ];
  for (let repeat = 1; repeat <= plan.repeats; repeat++) {
    const [first, off, last] = block.trials.filter((trial) => trial.repeat === repeat);
    if (!first || !off || !last) continue;
    const delta = bracketDelta(first.gpu.p50, off.gpu.p50, last.gpu.p50);
    const spread = delta && Math.abs(delta.baselineDriftMs);
    const drift = spread !== null && first.gpu.p50 ? spread / first.gpu.p50 : null;
    const compareWorstOn = (a: number | null, b: number | null, off: number | null) =>
      a === null || b === null || off === null ? null : Math.max(a, b) - off;
    const gpuP95 = compareWorstOn(first.gpu.p95, last.gpu.p95, off.gpu.p95);
    const rafP50 = compareWorstOn(first.raf.p50, last.raf.p50, off.raf.p50);
    const rafP95 = compareWorstOn(first.raf.p95, last.raf.p95, off.raf.p95);
    const valid =
      first.valid &&
      off.valid &&
      last.valid &&
      block.browserErrors.length === 0 &&
      drift !== null &&
      drift <= 0.1;
    const gain = valid && delta ? -delta.deltaMs : null;
    const passes =
      gain !== null &&
      spread !== null &&
      gain >= 1 &&
      gain >= 2 * spread &&
      gpuP95 !== null &&
      gpuP95 <= 0.5 &&
      rafP50 !== null &&
      rafP50 <= 0 &&
      rafP95 !== null &&
      rafP95 <= 0;
    lines.push(
      `| ${repeat} | ${f(gain)} | ${f(spread)} | ${drift === null ? '—' : f(100 * drift) + '%'} | ${f(valid ? gpuP95 : null)} | ${f(valid ? rafP50 : null)} / ${f(valid ? rafP95 : null)} | ${valid ? (passes ? 'passes thresholds' : 'below thresholds') : 'invalid'} |`,
    );
  }
  return lines;
}

function report(blocks: Block[]) {
  const lines = [
    orderMode ? '# S-66 | Near terrain draw order' : '# S-66 | GPU pass ablations',
    '',
    'GPU is the elapsed time of the scoped WebGL commands. The default-clear and cloud-group rows are direct intervals.',
    orderMode
      ? 'On draws terrain last. Off uses native Babylon ordering. Both use the same scene and cached shadows.'
      : 'Whole-frame deltas use bracketing baseline medians. Treat each layer independently.',
    '',
  ];
  for (const block of blocks) {
    const { name, baseline, baselineShadowRefresh, trials, passport, browserErrors } = block;
    const shadowColumn = name === 'standard';
    lines.push(
      '## ' + name,
      '',
      `World \`${passport.mapVersion}\`. Renderer \`${passport.renderer.unmasked ?? passport.renderer.renderer}\`.`,
      `AABB coverage proxy ${f(baseline.overlap.meanAabbsPerCell)} envelopes/cell, ${f(baseline.overlap.overlapPercent)}% overlap.`,
      '',
      '| Layer | Coverage proxy mean AABBs/cell | Covered cells | Cells with 2+ AABBs |',
      '|---|---|---|---|',
      ...Object.entries(baseline.overlapByLayer).map(
        ([layer, item]) =>
          `| ${layer} | ${f(item.meanAabbsPerCell)} | ${f(item.coveredPercent)}% | ${f(item.overlapPercent)}% |`,
      ),
      '',
      '| Repeat | Scope | Variant | GPU p50 / p95 (ms) | GPU n / coverage / busy | Draws / active indices ÷ 3 p50 | RAF p50 / p95 (ms) | Validity |',
      '|---|---|---|---|---|---|---|---|',
    );
    for (const t of trials) {
      const flags = browserErrors.length ? [...t.constraints, 'browser errors'] : t.constraints;
      lines.push(
        `| ${t.repeat} | ${t.scope} | ${t.variant} | ${f(t.gpu.p50)} / ${f(t.gpu.p95)} | ${t.gpu.n} / ${f(100 * t.coverage)}% / ${t.busySkips} | ${f(t.draws.p50)} / ${f(t.triangles.p50)} | ${f(t.raf.p50)} / ${f(t.raf.p95)} | ${flags.join(', ') || 'valid'} |`,
      );
    }
    if (orderMode) {
      lines.push(...reportOrder(block), '');
      continue;
    }
    lines.push(
      '',
      '| Repeat | Layer | Baseline p50 first / last (ms) | Baseline drift | Off p50 (ms) | Frame delta p50 (ms) | Layer commands on → off |' +
        (shadowColumn ? ' Static shadow draws on → off (untimed refresh) |' : '') +
        ' Validity |',
      '|---|---|---|---|---|---|---|' + (shadowColumn ? '---|' : '') + '---|',
    );
    for (let repeat = 1; repeat <= plan.repeats; repeat++) {
      const pair = trials.filter((t) => t.repeat === repeat && t.scope === 'frame');
      const first = pair[0];
      const last = pair.at(-1);
      const complete =
        first?.variant === 'baseline' && last?.variant === 'baseline' && pair.length > 1;
      for (const layer of scenarioLayers[name]) {
        const off = pair.find((t) => t.variant === layer);
        if (!off) {
          if (baseline.calls[layer] === 0)
            lines.push(
              `| ${repeat} | ${layer} | — | — | — | — | 0 |${shadowColumn ? ' — |' : ''} inactive in this baseline |`,
            );
          continue;
        }
        const drift =
          complete && first.gpu.p50 && last.gpu.p50
            ? Math.abs(last.gpu.p50 - first.gpu.p50) / first.gpu.p50
            : null;
        const valid =
          complete &&
          browserErrors.length === 0 &&
          !!first.valid &&
          !!last.valid &&
          off.valid &&
          off.inventory[layer] === 0 &&
          first.draws.p50 === last.draws.p50 &&
          drift !== null &&
          drift <= 0.1;
        const delta = valid ? bracketDelta(first.gpu.p50, off.gpu.p50, last.gpu.p50) : null;
        const shadowDraws = shadowColumn
          ? ` ${staticShadowDraws(baselineShadowRefresh, layer) ?? '—'} → ${off.staticShadowDraws ?? '—'} |`
          : '';
        lines.push(
          `| ${repeat} | ${layer} | ${f(first?.gpu.p50 ?? null)} / ${f(complete ? last.gpu.p50 : null)} | ${drift === null ? '—' : f(100 * drift) + '%'} | ${f(off.gpu.p50)} | ${f(delta?.deltaMs ?? null)} | ${baseline.calls[layer]} → ${off.inventory[layer]} |${shadowDraws} ${valid ? 'valid' : 'see trial flags, baseline drift or isolation'} |`,
        );
      }
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

let browser;
try {
  if (values.serve) {
    for (const s of scenarios) console.log(s, url(s, true));
    await new Promise<void>((done) => {
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
  } else {
    const chrome = await locateChrome(
      values.chrome ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    );
    const args = values.software
      ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
      : process.platform === 'win32'
        ? ['--use-angle=d3d11']
        : [];
    browser = await chromium.launch({ executablePath: chrome, args });
    const blocks: Block[] = [];
    await writeFile(
      join(out, 'run.json'),
      JSON.stringify(
        {
          revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          dirty: !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim(),
          benchmarkBase: '22dfdfc6be870be680f5ad841726bd8f4b4a3181',
          orderBenchmarkBase: orderMode ? 'afa83d4aa986faee429f8419c8b42d53c3b70094' : null,
          stageBase: '61660e4d562d0535b7d7b3a984396c397e93ecc1',
          mainBase: 'ac7cd7f664799e5f72d1b55e0e8a2afe589b4ace',
          browser: browser.version(),
          chrome,
          headless: true,
          args,
          node: process.version,
          host: await inspectHost(),
          manifestSha256,
          worldDir,
          mapVersion: manifest.mapVersion,
          viewport: { width, height, dpr: 1 },
          terrainOrder: orderMode,
          visualOnly,
          frameQueryCapacity: FRAME_QUERY_CAPACITY,
          plan,
          software: !!values.software,
          smoke: !!values.smoke,
        },
        null,
        2,
      ),
    );
    for (const scenario of scenarios) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('response', (response) => {
        if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
      });
      page.on('requestfailed', (request) =>
        errors.push(request.url() + ' ' + request.failure()?.errorText),
      );
      try {
        console.log('Preparing', scenario, manifest.mapVersion.slice(0, 12));
        await page.goto(url(scenario, false));
        await page.waitForFunction(() => !!window.s66Passes || !!window.s66PassesError, undefined, {
          timeout: timeout + 30_000,
          polling: 150,
        });
        const info = await page.evaluate(() => {
          if (window.s66PassesError) throw new Error(window.s66PassesError);
          const { passport, baseline, baselineShadowRefresh, canTimeClear, canTimeCloud } =
            window.s66Passes!;
          return { passport, baseline, baselineShadowRefresh, canTimeClear, canTimeCloud };
        });
        if (
          info.passport.framebuffer.width !== width ||
          info.passport.framebuffer.height !== height ||
          info.passport.devicePixelRatio !== 1 ||
          info.passport.context?.antialias !== true ||
          info.passport.hardwareScaling !== 1
        )
          throw new Error('Unexpected framebuffer, DPR, scaling or canvas AA');
        const renderer = info.passport.renderer.unmasked ?? info.passport.renderer.renderer;
        const hardware =
          !values.software &&
          !values.smoke &&
          !!info.passport.renderer.unmasked &&
          !/swiftshader|llvmpipe|software|basic render driver/i.test(renderer);
        if (
          scenario === 'c0' &&
          (info.baseline.calls.terrain === 0 ||
            !info.canTimeClear ||
            info.passport.disabledPlugins === 0 ||
            info.passport.shadows ||
            info.passport.lights ||
            info.passport.pipeline.enabled ||
            info.baseline.calls.precipitation !== 0 ||
            info.baseline.calls['cloud-deck'] !== 0)
        )
          throw new Error('C0 did not reach its expected unlit, terrain and clear state');
        if (
          scenario === 'effects' &&
          (!info.canTimeCloud ||
            !info.passport.pipeline.enabled ||
            !info.baseline.calls.precipitation ||
            !info.baseline.calls.transparent)
        )
          throw new Error('The effects baseline must draw clouds, rain and transparency');
        if (scenario === 'standard') {
          const { pipeline, camera, quality, lights, shadows, time, weather } = info.passport;
          const calls = info.baseline.calls;
          if (
            quality !== 'standard' ||
            camera.mode !== 'overview' ||
            camera.zoom !== Number(standardZoom) ||
            camera.azimuth !== Math.PI / 4 ||
            camera.target.x !== standardTarget.x ||
            camera.target.y !== standardTarget.y ||
            camera.target.z !== standardTarget.z ||
            time !== Number(standardTime) ||
            Object.values(weather).some((amount) => amount !== 0) ||
            !lights ||
            !shadows ||
            !pipeline.enabled ||
            !pipeline.hdr ||
            pipeline.samplesRequested !== 4 ||
            pipeline.samples !== 4 ||
            pipeline.textureType !== Constants.TEXTURETYPE_HALF_FLOAT ||
            !info.baselineShadowRefresh?.commands.some(
              (c) => 'api' in c && c.shadow === 'static',
            ) ||
            calls['terrain-near'] === 0 ||
            calls.terrain !== calls['terrain-near'] + calls['terrain-far']
          )
            throw new Error(
              'Standard did not reach its expected lit HDR, shadow and terrain state',
            );
        }
        const block: Block = {
          name: scenario,
          passport: info.passport,
          baseline: info.baseline,
          baselineShadowRefresh: info.baselineShadowRefresh,
          browserErrors: errors,
          trials: [],
        };
        blocks.push(block);
        const dir = join(out, scenario);
        await mkdir(dir);
        await writeFile(join(dir, 'capture-baseline.json'), JSON.stringify(info.baseline, null, 2));
        if (info.baselineShadowRefresh)
          await writeFile(
            join(dir, 'capture-static-refresh.json'),
            JSON.stringify(info.baselineShadowRefresh, null, 2),
          );
        await writeFile(join(dir, 'passport.json'), JSON.stringify(info.passport, null, 2));
        if (orderMode) {
          const { on, off, onPng, offPng, diffPng, ...visual } = await page.evaluate(() =>
            window.s66Passes!.captureOrderVisual(),
          );
          block.defaultOrder = off;
          const json = (file: string, value: unknown) =>
            writeFile(join(dir, file), JSON.stringify(value, null, 2));
          const png = (file: string, value: string) =>
            writeFile(join(dir, file), Buffer.from(value.split(',')[1], 'base64'));
          const sameOn = JSON.stringify(on.commands) === JSON.stringify(info.baseline.commands);
          const partition =
            JSON.stringify(expectedTerrainLast(off.commands)) === JSON.stringify(on.commands);
          const nearOpaque = on.commands.filter(
            (c) => 'api' in c && c.mainOpaque0 && c.terrain === 'terrain-near',
          ).length;
          const reordered = JSON.stringify(on.commands) !== JSON.stringify(off.commands);
          await Promise.all([
            json('capture-default-order.json', off),
            json('order-visual.json', { ...visual, sameOn, partition, nearOpaque, reordered }),
            png('order-on.png', onPng),
            png('order-off.png', offPng),
            ...(diffPng ? [png('order-diff.png', diffPng)] : []),
          ]);
          if (
            !sameOn ||
            !partition ||
            !nearOpaque ||
            !visual.sameLodAndCamera ||
            visual.staticRefreshes
          )
            throw new Error(
              'The main opaque order or the cached shadow state differs from the expected A/B',
            );
          console.log('Terrain order', { nearOpaque, reordered, changedPixels: visual.changed });
        }
        const active = scenarioLayers[scenario].filter((layer) => info.baseline.calls[layer] > 0);
        async function trial(variant: Trial['variant'], scope: Trial['scope'], repeat: number) {
          const raw = await page.evaluate(
            ({ variant, scope, warmMs, sampleMs }) =>
              window.s66Passes!.measure(variant, scope, warmMs, sampleMs),
            { variant, scope, warmMs: plan.warmMs, sampleMs: plan.sampleMs },
          );
          if (
            variant !== 'baseline' &&
            variant !== 'terrain-order-default' &&
            raw.inventory.calls[variant] !== 0
          )
            throw new Error('Ablated layer still submitted commands: ' + variant);
          const result = summarize(raw, hardware, block);
          const ordinal = String(block.trials.length + 1).padStart(2, '0');
          block.trials.push({ ...result, repeat });
          await writeFile(join(dir, `${ordinal}-${variant}-${scope}.json`), JSON.stringify(raw));
          await writeFile(join(out, 'summary.md'), report(blocks));
          console.log(
            scenario,
            repeat,
            variant,
            scope,
            `draws=${result.draws.p50} GPU n=${result.gpu.n} p50=${f(result.gpu.p50)}`,
          );
          if (raw.queries.status === 'context-lost')
            throw new Error('Context lost in timed window: ' + variant);
          if (!result.isolationValid) throw new Error('Draw isolation failed for ' + variant);
        }
        for (let repeat = 1; !visualOnly && repeat <= plan.repeats; repeat++) {
          const variants = orderMode
            ? (['baseline', 'terrain-order-default', 'baseline'] as const)
            : layerOrder(active, repeat - 1);
          for (const variant of variants) await trial(variant, 'frame', repeat);
          if (info.canTimeClear) await trial('baseline', 'default-clear', repeat);
          if (info.canTimeCloud) await trial('baseline', 'cloud-group', repeat);
        }
        if (errors.length) throw new Error(errors.join('\n'));
        await page.evaluate(() => window.s66Passes!.dispose());
      } finally {
        await writeFile(
          join(out, scenario + '-browser-errors.json'),
          JSON.stringify(errors, null, 2),
        );
        if (errors.length) await writeFile(join(out, 'summary.md'), report(blocks));
        await page.close();
      }
    }
    await writeFile(join(out, 'summary.md'), report(blocks));
    console.log('Evidence written to', out);
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}
