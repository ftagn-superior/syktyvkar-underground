import { publicationTransport } from './helpers/publication.js';
import { ContentStore, hash, forEachObject } from '../packages/world-release/src/index.js';
import { ANIMATION_CATALOG_VERSION } from '../packages/contracts/src/index.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cpus, platform } from 'node:os';
import { build } from 'vite';
import type { Browser, BrowserContext, Page } from 'playwright';
import {
  PROTOCOL_VERSION,
  distanceToBoundsXZ,
  type WorldInfo,
  type WorldManifest,
  type WorldHeader,
} from '../packages/contracts/src/index.js';
import { launchTestBrowser } from './helpers/browser.js';
import { clientStatic } from '../apps/server/src/client-static.js';
import { WorldEncodings } from '../apps/server/src/layout/encoded.js';
import { sendWorldAsset } from '../apps/server/src/layout/asset-http.js';

// Production main.ts and renderer, with a local read-only HTTP fixture instead of a room/DB.
// No prototype patches, request interception, CPU throttling or streaming-budget overrides.
const directory = resolve(process.env.SU_PROFILE_WORLD_DIRECTORY ?? 'dist/worlds/ring-block');
const output = resolve(process.env.SU_PROFILE_OUTPUT ?? 'output/playwright/loading-profile');
const quality = process.env.SU_PROFILE_QUALITY ?? 'economy';
const coldRuns = Number(process.env.SU_PROFILE_COLD_RUNS ?? 3);
const timeoutMs = Number(process.env.SU_PROFILE_TIMEOUT_MS ?? 120_000);
const zoom = process.env.SU_PROFILE_ZOOM === '1';
const throttle = process.env.SU_PROFILE_NETWORK === 'cdp';
const software = process.env.SU_TEST_RENDERER !== 'hardware';
assert.ok(quality === 'economy' || quality === 'standard');
assert.ok(Number.isInteger(coldRuns) && coldRuns >= 1 && coldRuns <= 5);
assert.ok(Number.isFinite(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 300_000);
await mkdir(output, { recursive: true });
const clientDirectory = resolve(process.env.SU_PROFILE_CLIENT_DIRECTORY ?? join(output, 'client'));
if (!process.env.SU_PROFILE_CLIENT_DIRECTORY)
  await build({
    configFile: 'apps/client/vite.config.ts',
    logLevel: 'warn',
    build: { outDir: clientDirectory, emptyOutDir: true },
  });
const manifest: WorldManifest = JSON.parse(
  await readFile(join(directory, 'manifest.json'), 'utf8'),
);
const header: WorldHeader = JSON.parse(await readFile(join(directory, manifest.worldFile), 'utf8'));
const groupModelVersions: Record<string, string[]> = {};
for (const group of manifest.graphics?.groups ?? []) {
  const cell = manifest.cells.find((c) => c.cellId === group.ownerCellId)!;
  const body = JSON.parse(await readFile(join(directory, cell.file), 'utf8'));
  const members = new Set(group.memberIds);
  groupModelVersions[group.groupId] = [
    ...new Set<string>(
      body.buildings
        .filter((b: { entityId: string }) => members.has(b.entityId))
        .map((b: { assetId: string }) => manifest.assets[b.assetId].version),
    ),
  ];
}
const previewCenter =
  manifest.bounds.min.x <= 0 &&
  manifest.bounds.max.x >= 0 &&
  manifest.bounds.min.z <= 0 &&
  manifest.bounds.max.z >= 0
    ? { x: 0, y: 0, z: 0 }
    : { ...header.spawnPoints[0], y: 0 };
const worldPath = '/worlds/profile/';
const protocolVersion = Number(process.env.SU_PROFILE_PROTOCOL_VERSION ?? PROTOCOL_VERSION);
const transport = protocolVersion >= 29 ? publicationTransport(manifest) : undefined;
const info: WorldInfo = {
  assetReleaseVersion: 'a'.repeat(64),
  layoutRevision: 1,
  layoutHash: 'b'.repeat(64),
  roomId: 'loading-profile',
  worldEpoch: 'loading-profile',
  protocolVersion,
  // Only explicit legacy measurement fixtures can omit the v24 catalog manifest.
  // A current bundle with a missing release must fail rather than bypass its gate.
  catalogVersions:
    protocolVersion < 24
      ? {}
      : {
          animations: ANIMATION_CATALOG_VERSION,
          reactions: JSON.parse(
            await readFile(join(clientDirectory, 'reaction-release.json'), 'utf8'),
          ).version,
        },
  mapVersion: transport?.manifest.mapVersion ?? manifest.mapVersion,
  simulationConfigHash: manifest.simulationConfigHash,
  manifestUrl: `${worldPath}manifest.json`,
  maxPlayers: 8,
  available: true,
};
const express = createRequire(new URL('../apps/server/package.json', import.meta.url))(
  'express',
) as typeof import('express');
const app = express();
const store = new ContentStore(join(output, 'store')),
  paths = new Map(Object.entries(manifest.files));
await forEachObject(paths, async ([path, sha]) => {
  await store.put(sha, await readFile(join(directory, path)));
});
for (const [path, bytes] of transport?.payloads ?? [
  ['manifest.json', await readFile(join(directory, 'manifest.json'))] as const,
]) {
  const sha = hash(bytes);
  await store.put(sha, bytes);
  paths.set(path, sha);
}
const encoded = new WorldEncodings(store);
const acceptEncoding = new Set<string>();
let responseDelayMs = 0;
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.sendStatus(405);
    return;
  }
  if (responseDelayMs) await new Promise((resolve) => setTimeout(resolve, responseDelayMs));
  next();
});
app.get('/api/world', (_req, res) => res.set('Cache-Control', 'no-store').json(info));
app.get('/api/me', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ enabled: false, account: null });
});
app.use(worldPath.slice(0, -1), (req, res, next) => {
  const file = req.path.slice(1);
  if (!paths.has(file)) {
    res.sendStatus(404);
    return;
  }
  acceptEncoding.add(req.get('Accept-Encoding') ?? '');
  sendWorldAsset(req, res, next, paths.get(file)!, file, encoded);
});
app.use(await clientStatic(clientDirectory));
const server = createServer(app);

type RunResult = Awaited<ReturnType<typeof collect>> & {
  label: string;
  responseDelayMs: number;
  errors: string[];
};
const runs: RunResult[] = [];
const zoomPhases: unknown[] = [];
let browser: Browser | undefined;

// Raw browser code avoids tsx's __name helper and samples diagnostics only every 100 ms.
// Marks are observed times since navigation, with 100 ms polling resolution, not exact CPU spans.
const probe = `(() => {
  performance.setResourceTimingBufferSize(10000);
  localStorage.setItem('su:render-quality:v1', ${JSON.stringify(quality)});
  const profile = window.__SU_LOADING_PROFILE__ = {
    marks: {}, frames: [], drawCalls: [], longTasks: [], bufferFull: 0, hidden: false,
    ready: false, stop: false
  };
  document.addEventListener('DOMContentLoaded', () => profile.marks.domContentLoaded = performance.now(), { once: true });
  window.addEventListener('load', () => profile.marks.load = performance.now(), { once: true });
  performance.addEventListener('resourcetimingbufferfull', () => profile.bufferFull++);
  try {
    new PerformanceObserver(list => profile.longTasks.push(...list.getEntries().map(e => ({ start: e.startTime, ms: e.duration })))).observe({ type: 'longtask', buffered: true });
  } catch {}
  let previous;
  const frame = (now) => {
    if (profile.stop) return;
    profile.hidden ||= document.hidden;
    if (previous !== undefined) profile.frames.push(now - previous);
    previous = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const poll = () => {
    if (profile.stop) return;
    const report = window.__SU_DEBUG__?.report();
    if (report) {
      const now = performance.now();
      const mark = (name, ready) => { if (ready && profile.marks[name] === undefined) profile.marks[name] = now; };
      const rendering = report.rendering, streaming = report.streaming;
      mark('debugReady', true);
      mark('previewReady', report.metrics.connection === 'ready');
      const active = !!streaming?.graphicsActive.length;
      mark('firstPositiveRadius', active && rendering?.streaming.readyRadius > 0);
      const visible = active && rendering?.streaming.readyRadius >= rendering?.streaming.drawRadius - 0.01;
      const shown = visible && rendering?.streaming.shownRadius >= rendering?.streaming.drawRadius - 1;
      mark('visibleReady', visible);
      mark('shownReady', shown);
      mark('backgroundReady', active && streaming?.backgroundReady);
      profile.ready = shown && streaming?.backgroundReady && report.metrics.connection === 'ready';
      if (rendering) profile.drawCalls.push(rendering.drawCalls);
    }
    setTimeout(poll, 100);
  };
  poll();
})()`;

async function collect(page: Page) {
  return page.evaluate(() => {
    const profile = (window as any).__SU_LOADING_PROFILE__;
    profile.stop = true;
    const resources = performance.getEntriesByType('resource').map((entry) => {
      const item = entry as PerformanceResourceTiming;
      return {
        path: new URL(item.name).pathname,
        startMs: item.startTime,
        durationMs: item.duration,
        responseEndMs: item.responseEnd,
        encodedBodyBytes: item.encodedBodySize,
        decodedBodyBytes: item.decodedBodySize,
        transferBytes: item.transferSize,
        initiatorType: item.initiatorType,
      };
    });
    return {
      profile,
      navigation: performance.getEntriesByType('navigation')[0]?.toJSON(),
      report: (window as any).__SU_DEBUG__?.report(),
      resources,
    };
  });
}
function summary(run: RunResult) {
  const world = run.resources.filter((entry) => entry.path.startsWith(worldPath));
  const sorted = (run.profile.frames as number[]).slice().sort((a, b) => a - b);
  const at = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? null;
  return {
    label: run.label,
    responseDelayMs: run.responseDelayMs,
    marks: run.profile.marks,
    worldRequests: world.length,
    graphicsPackRequests: world.filter((entry) => entry.path.endsWith('.pack')).length,
    worldCacheHits: world.filter((entry) => entry.transferBytes === 0).length,
    worldTransferBytes: world.reduce((sum, entry) => sum + entry.transferBytes, 0),
    worldEncodedBytes: world.reduce((sum, entry) => sum + entry.encodedBodyBytes, 0),
    worldBodyBytes: world.reduce((sum, entry) => sum + entry.decodedBodyBytes, 0),
    lastWorldResponseMs: Math.max(0, ...world.map((entry) => entry.responseEndMs)),
    wasmRequests: run.resources.filter((entry) => entry.path.endsWith('.wasm')).length,
    graphicsCells: run.report?.streaming?.graphicsRequired.length,
    models: run.report?.rendering?.buildings.assets,
    meshes: run.report?.rendering?.meshes,
    materials: run.report?.rendering?.materials,
    drawCalls: run.report?.rendering?.drawCalls,
    frameMs: { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) },
    longTasks: run.profile.longTasks.length,
    maxLongTaskMs: Math.max(0, ...run.profile.longTasks.map((task: { ms: number }) => task.ms)),
    errors: run.errors,
  };
}
async function save() {
  await writeFile(
    join(output, 'result.json'),
    JSON.stringify(
      {
        date: new Date().toISOString(),
        source: directory,
        mapVersion: transport?.manifest.mapVersion ?? manifest.mapVersion,
        browser: browser?.version(),
        platform: platform(),
        cpu: cpus()[0].model,
        renderer: software ? 'SwiftShader' : 'browser default; see rendering.renderer',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
        quality,
        acceptEncoding: [...acceptEncoding],
        worldEncodings: encoded.diagnostics(),
        network: throttle ? 'Chromium CDP: 200 ms latency, 20 Mbit/s' : 'unthrottled loopback',
        scope:
          'Production client preview and world asset route with a populated encoding store, no room or database. Cold means fresh browser context/HTTP cache. The delay20 profile adds synthetic per-response delay. Readiness marks use 100 ms sampling. Frame distributions cover loading.',
        summaries: runs.map(summary),
        runs,
        zoomPhases,
      },
      null,
      2,
    ) + '\n',
  );
}
async function profile(label: string, context: BrowserContext, url: string) {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(probe);
  try {
    if (throttle) {
      const session = await context.newCDPSession(page);
      await session.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 200,
        downloadThroughput: 2_500_000,
        uploadThroughput: 2_500_000,
      });
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => (window as any).__SU_LOADING_PROFILE__?.ready, undefined, {
      polling: 100,
      timeout: timeoutMs,
    });
    const data = await collect(page);
    const run = { label, responseDelayMs, errors, ...data };
    runs.push(run);
    await save();
    assert.deepEqual(errors, []);
    assert.equal(data.profile.hidden, false, 'loading profile must remain visible');
    assert.equal(data.profile.bufferFull, 0, 'resource timing buffer must not overflow');
    assert.equal(data.report.physics.bodies, 0, 'preview must have zero physics bodies');
    assert.equal(data.report.prediction.worlds, 0, 'preview must not initialize Havok');
    assert.equal(summary(run).wasmRequests, 0, 'preview must not download WASM');
    console.log(JSON.stringify(summary(run)));
    if (zoom && label === 'warm-cache') {
      for (const [phase, deltaY, expectedZoom] of [
        ['zoom30', 10000, 30],
        ['zoomClose', -Math.log(30) * 1000, 1],
      ] as const) {
        const previous = await page.evaluate(() => (window as any).__SU_DEBUG__.report());
        await page.locator('#world').dispatchEvent('wheel', { deltaY });
        // A wheel event changes camera fields before the render loop updates the projection,
        // streaming plan and draw-call counter. Cross two RAF boundaries before inspecting it.
        await page.evaluate(
          'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
        );
        const planned = await page.evaluate(() => (window as any).__SU_DEBUG__.report());
        assert.ok(Math.abs(planned.rendering.camera.zoom - expectedZoom) < 1e-6);
        const drawRadius: number = planned.rendering.streaming.drawRadius;
        if (manifest.worldId === 'ring-block')
          assert.ok(
            phase === 'zoom30'
              ? drawRadius > previous.rendering.streaming.drawRadius
              : drawRadius < previous.rendering.streaming.drawRadius,
            `${phase} must apply the new camera projection`,
          );
        const previousIds = new Set<string>(previous.streaming.graphicsRequired);
        // Zooming back keeps cells inside the retention margin. Its steady counts need not
        // equal a cold 1x preview, but cells outside that margin must actually be released.
        const expectedIds = manifest.cells
          .filter((cell) => {
            const distance = distanceToBoundsXZ(previewCenter, cell.bounds);
            return (
              distance <= drawRadius + 125 ||
              (previousIds.has(cell.cellId) && distance <= drawRadius + 300)
            );
          })
          .map((cell) => cell.cellId)
          .sort();
        const expectedVersions = new Set(
          manifest.cells
            .filter((cell) => expectedIds.includes(cell.cellId))
            .flatMap((cell) => cell.assetIds.map((id) => manifest.assets[id].version)),
        );
        await page.evaluate(() => {
          (window as any).__SU_ZOOM_STEADY__ = undefined;
        });
        await page.waitForFunction(
          ({ expectedIds, expectedModels, expectedZoom, drawRadius, groupModelVersions }) => {
            const report = (window as any).__SU_DEBUG__.report();
            const { streaming, rendering } = report;
            const wanted = JSON.stringify(expectedIds);
            const nearVersions = streaming.groups?.length
              ? new Set<string>(
                  streaming.groups
                    .filter((g: any) => g.current === 'near')
                    .flatMap((g: any) => groupModelVersions[g.id] ?? []),
                )
              : undefined;
            if (
              Math.abs(rendering.camera.zoom - expectedZoom) > 1e-6 ||
              Math.abs(rendering.streaming.drawRadius - drawRadius) > 1e-4 ||
              JSON.stringify(streaming.graphicsRequired.slice().sort()) !== wanted ||
              JSON.stringify(streaming.graphicsActive.slice().sort()) !== wanted ||
              !streaming.backgroundReady ||
              streaming.retained.length ||
              streaming.requested.length ||
              streaming.resources.pending ||
              streaming.resources.httpActive ||
              rendering.buildings.assets !== (nearVersions?.size ?? expectedModels) ||
              streaming.groups?.some(
                (g: any) => g.current !== g.wanted || g.preparing || g.pending || g.error,
              ) ||
              Math.abs(rendering.streaming.readyRadius - drawRadius) > 1 ||
              Math.abs(rendering.streaming.shownRadius - drawRadius) > 1
            ) {
              (window as any).__SU_ZOOM_STEADY__ = undefined;
              return false;
            }
            const signature = JSON.stringify([
              streaming.staticCount,
              rendering.meshes,
              rendering.nodes,
              rendering.materials,
              rendering.geometries,
              rendering.shadowCasters,
              rendering.drawCalls,
            ]);
            const previous = (window as any).__SU_ZOOM_STEADY__;
            if (previous?.signature !== signature) {
              (window as any).__SU_ZOOM_STEADY__ = { signature, at: performance.now() };
              return false;
            }
            return performance.now() - previous.at >= 500;
          },
          {
            expectedIds,
            expectedModels: expectedVersions.size,
            expectedZoom,
            drawRadius,
            groupModelVersions,
          },
          { timeout: timeoutMs, polling: 100 },
        );
        // Capture a rendered steady scene, never the last counter from before wheel dispatch.
        await page.evaluate(
          'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
        );
        const report = await page.evaluate(() => (window as any).__SU_DEBUG__.report());
        assert.equal(report.physics.bodies, 0);
        assert.equal(report.prediction.worlds, 0);
        assert.deepEqual(report.streaming.graphicsActive.slice().sort(), expectedIds);
        const actualVersions = manifest.graphics
          ? new Set<string>(
              report.streaming.groups
                .filter((g: any) => g.current === 'near')
                .flatMap((g: any) => groupModelVersions[g.id]),
            )
          : expectedVersions;
        assert.equal(report.rendering.buildings.assets, actualVersions.size);
        zoomPhases.push({ phase, expectedIds, expectedModels: actualVersions.size, report });
      }
      await save();
    }
  } catch (error) {
    await writeFile(
      join(output, 'failure.json'),
      JSON.stringify(
        { label, error: String(error), errors, data: await collect(page).catch(() => null) },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    await page.close();
  }
}
try {
  encoded.enqueue(paths.values());
  await encoded.idle();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/?diagnostics=1`;
  browser = await launchTestBrowser({ renderer: software ? 'software' : 'default' });
  for (let index = 0; index < coldRuns; index++) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    try {
      await profile(`cold-cache-${index + 1}`, context, url);
      if (index === coldRuns - 1) await profile('warm-cache', context, url);
    } finally {
      await context.close();
    }
  }
  responseDelayMs = 20;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  });
  try {
    await profile('cold-cache-delay20', context, url);
  } finally {
    await context.close();
  }
  await save();
} finally {
  await browser?.close();
  await encoded.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
