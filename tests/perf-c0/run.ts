import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { validateWorldManifest } from '../../packages/contracts/src/index';
import { locateChrome } from '../perf-city/browser';
import { inspectHost } from '../perf-city/host';
import { bracketDelta, distribution, layerOrder, layers, type Scenario } from './metrics';
import type { PassBench } from './scene';

const usage =
  'pnpm perf:c0 [--suite c0|effects|all] [--world-dir dist/worlds/ring-block] [--chrome path]\n' +
  '  [--out path] [--sample-ms 5000] [--load-timeout-ms 180000] [--software --smoke] [--serve]';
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
if (suite !== 'c0' && suite !== 'effects' && suite !== 'all') throw new Error(usage);
const width = values.smoke ? 320 : 1440;
const height = values.smoke ? 200 : 900;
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
const url = (scenario: Scenario, capture: boolean) => {
  const query = new URLSearchParams({
    scenario,
    initialZoom: scenario === 'c0' ? '1' : '4',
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
  passport: PassBench['passport'];
  trials: (Result & { repeat: number })[];
};

const measuredLayers = (scenario: Scenario) =>
  scenario === 'c0'
    ? layers
    : layers.filter((layer) => layer !== 'sky-clear' && layer !== 'terrain');

function summarize(trial: Trial, hardware: boolean, baseline: Block['baseline']) {
  const frames = trial.timestamps;
  const gpu = distribution(trial.gpu.map(({ ms }) => ms));
  const draws = distribution(frames.map((f) => f.drawCalls));
  const triangles = distribution(frames.map((f) => f.activeIndices / 3));
  const raf = distribution(frames.slice(1).map((f, index) => f.atMs - frames[index].atMs));
  const coverage = trial.requestedIntervals ? gpu.n / trial.requestedIntervals : 0;
  const expectedCommands = baseline.commands
    .filter((command) => !('api' in command) || command.layer !== trial.variant)
    .map((command) =>
      trial.variant === 'sky-clear' && 'color' in command && command.target === 0
        ? { ...command, color: false }
        : command,
    );
  const commandInvariant =
    JSON.stringify(expectedCommands) === JSON.stringify(trial.inventory.commands);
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
    ...(commandInvariant ? [] : ['command stream changed outside the selected layer']),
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
    isolationValid: commandInvariant && drawInvariant,
    valid: constraints.length === 0,
    constraints,
    inventory: trial.inventory.calls,
  };
}

const f = (value: number | null) => (value === null ? '—' : value.toFixed(2));
function report(blocks: Block[]) {
  const lines = [
    '# S-66 | GPU pass ablations',
    '',
    'GPU is the elapsed time of the scoped WebGL commands. The default-clear and cloud-group rows are direct intervals.',
    'Whole-frame deltas use bracketing baseline medians.',
    'Each delta includes the interaction with the rest of the frame. Treat each layer independently.',
    '',
  ];
  for (const { name, baseline, trials, passport } of blocks) {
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
    for (const t of trials)
      lines.push(
        `| ${t.repeat} | ${t.scope} | ${t.variant} | ${f(t.gpu.p50)} / ${f(t.gpu.p95)} | ${t.gpu.n} / ${f(100 * t.coverage)}% / ${t.busySkips} | ${f(t.draws.p50)} / ${f(t.triangles.p50)} | ${f(t.raf.p50)} / ${f(t.raf.p95)} | ${t.constraints.join(', ') || 'valid'} |`,
      );
    lines.push(
      '',
      '| Repeat | Layer | Baseline p50 first / last (ms) | Off p50 (ms) | Frame delta p50 (ms) | Layer commands on → off | Validity |',
      '|---|---|---|---|---|---|---|',
    );
    for (let repeat = 1; repeat <= plan.repeats; repeat++) {
      const pair = trials.filter((t) => t.repeat === repeat && t.scope === 'frame');
      const first = pair[0];
      const last = pair.at(-1);
      const complete =
        first?.variant === 'baseline' && last?.variant === 'baseline' && pair.length > 1;
      for (const layer of measuredLayers(name)) {
        const off = pair.find((t) => t.variant === layer);
        if (!off) {
          if (baseline.calls[layer] === 0)
            lines.push(`| ${repeat} | ${layer} | — | — | — | 0 | inactive in this baseline |`);
          continue;
        }
        const drift =
          first?.gpu.p50 && last?.gpu.p50
            ? Math.abs(last.gpu.p50 - first.gpu.p50) / first.gpu.p50
            : null;
        const valid =
          complete &&
          !!first.valid &&
          !!last.valid &&
          off.valid &&
          off.inventory[layer] === 0 &&
          first.draws.p50 === last.draws.p50 &&
          drift !== null &&
          drift <= 0.1;
        const delta = valid ? bracketDelta(first.gpu.p50, off.gpu.p50, last.gpu.p50) : null;
        lines.push(
          `| ${repeat} | ${layer} | ${f(first?.gpu.p50 ?? null)} / ${f(complete ? last.gpu.p50 : null)} | ${f(off.gpu.p50)} | ${f(delta?.deltaMs ?? null)} | ${baseline.calls[layer]} → ${off.inventory[layer]} | ${valid ? 'valid' : 'see trial flags, baseline drift or isolation'} |`,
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
          const { passport, baseline, canTimeClear, canTimeCloud } = window.s66Passes!;
          return { passport, baseline, canTimeClear, canTimeCloud };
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
        const block: Block = {
          name: scenario,
          passport: info.passport,
          baseline: info.baseline,
          trials: [],
        };
        blocks.push(block);
        const dir = join(out, scenario);
        await mkdir(dir);
        await writeFile(join(dir, 'capture-baseline.json'), JSON.stringify(info.baseline, null, 2));
        await writeFile(join(dir, 'passport.json'), JSON.stringify(info.passport, null, 2));
        const active = measuredLayers(scenario).filter((layer) => info.baseline.calls[layer] > 0);
        async function trial(variant: Trial['variant'], scope: Trial['scope'], repeat: number) {
          const raw = await page.evaluate(
            ({ variant, scope, warmMs, sampleMs }) =>
              window.s66Passes!.measure(variant, scope, warmMs, sampleMs),
            { variant, scope, warmMs: plan.warmMs, sampleMs: plan.sampleMs },
          );
          if (variant !== 'baseline' && raw.inventory.calls[variant] !== 0)
            throw new Error('Ablated layer still submitted commands: ' + variant);
          const result = summarize(raw, hardware, info.baseline);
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
          if (!result.isolationValid) throw new Error('Draw isolation failed for ' + variant);
        }
        for (let repeat = 1; repeat <= plan.repeats; repeat++) {
          for (const variant of layerOrder(active, repeat - 1))
            await trial(variant, 'frame', repeat);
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
