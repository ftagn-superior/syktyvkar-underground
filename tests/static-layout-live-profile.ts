import { checkModelImports } from './helpers/static-layout-imports.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import type { Page, Response as BrowserResponse } from 'playwright';
import {
  MAX_PLAYERS,
  STATIC_PLACEMENT_ASSET_ID,
  STATIC_PLACEMENT_COOLDOWN_MS,
  type PlaceStaticRequest,
  validateWorldLayoutSnapshot,
  sampleTerrain,
  type Vec3,
  type WorldInfo,
} from '../packages/contracts/src/index.js';
import type { AuthoritativeWorld } from '../packages/simulation/src/server.js';
import { readAuthoringRelease } from '../apps/server/src/layout/release.js';
import {
  DEFAULT_LAYOUT_PREPARATION_TIMEOUT_MS,
  LayoutPreparation,
} from '../apps/server/src/layout/preparation.js';
import { StaticPlacementRejected } from '../apps/server/src/layout/placement-pose.js';
import {
  profilePlacementGeometry,
  profilePlacementIsBlocked,
} from './helpers/static-layout-profile-placement.js';
import { createGameServer } from './helpers/game-server.js';
import {
  createAccountFixture,
  loginAdminAccount,
  responseCookie,
} from './helpers/account-fixture.js';
import { launchTestBrowser } from './helpers/browser.js';
import { screenMovement } from '../apps/client/src/rendering/camera-controller.js';
import { buildTerrainPlacementWorld } from './helpers/terrain-placement-world.js';
import { restoreSavedTerrainLayout } from './helpers/saved-terrain-server.js';
import {
  beginEdit,
  aimPlacement,
  confirmEdit,
  project,
  readBrowserTrace,
  readRenderedFrames,
  selectRemoval,
} from './helpers/static-layout-profile-browser.js';
import {
  browserMetrics,
  encodedResponseBytes,
  summarize,
} from './helpers/static-layout-profile-metrics.js';

if (existsSync('.env')) loadEnvFile('.env');
const databaseUrl = process.env.SU_TEST_DATABASE_URL;
assert.ok(databaseUrl, 'Set SU_TEST_DATABASE_URL to a disposable PostgreSQL database');
const worldName = process.env.SU_LAYOUT_PROFILE_WORLD ?? 'ring-block';
assert.ok(worldName === 'terrain' || worldName === 'ring-block');
const snapshotFile = process.env.SU_LAYOUT_PROFILE_SNAPSHOT;
assert.ok(
  !snapshotFile || worldName === 'ring-block',
  'Saved layouts require a matching ring-block release',
);
const network = process.env.SU_LAYOUT_PROFILE_NETWORK ?? 'localhost';
assert.ok(network === 'localhost' || network === 'cdp');
const renderer = process.env.SU_LAYOUT_PROFILE_RENDERER ?? 'software';
assert.ok(renderer === 'software' || renderer === 'default');
const slowProbe = process.env.SU_LAYOUT_PROFILE_SLOW_CLIENT === '1';
const layoutPreparationTimeoutMs = Number(
  process.env.SU_LAYOUT_PROFILE_WORKER_TIMEOUT_MS ?? DEFAULT_LAYOUT_PREPARATION_TIMEOUT_MS,
);
assert.ok(
  Number.isInteger(layoutPreparationTimeoutMs) &&
    layoutPreparationTimeoutMs > 0 &&
    layoutPreparationTimeoutMs <= 2_147_483_647,
  'SU_LAYOUT_PROFILE_WORKER_TIMEOUT_MS must be a positive 32-bit timer duration in milliseconds',
);
const readyTimeout = Number(process.env.SU_LAYOUT_PROFILE_READY_TIMEOUT_MS ?? 300_000);
assert.ok(Number.isInteger(readyTimeout) && readyTimeout > 0);
const pinned = process.env.SU_LAYOUT_PROFILE_POSITION?.split(',').map(Number);
assert.ok(!pinned || (pinned.length === 2 && pinned.every(Number.isFinite)));

const count = Number(process.env.SU_LAYOUT_PROFILE_OPERATIONS ?? 30);
const clientCounts = (process.env.SU_LAYOUT_PROFILE_CLIENTS ?? '2').split(',').map(Number);
const joinOnly = process.env.SU_LAYOUT_PROFILE_JOIN_ONLY === '1';
const startupOnly = process.env.SU_LAYOUT_PROFILE_STARTUP_ONLY === '1';
const output = process.env.SU_LAYOUT_PROFILE_OUTPUT ?? 'output/static-layout-live-profile';
const viewport = {
  width: Number(process.env.SU_LAYOUT_PROFILE_VIEWPORT_WIDTH ?? 960),
  height: Number(process.env.SU_LAYOUT_PROFILE_VIEWPORT_HEIGHT ?? 600),
};
assert.ok(Object.values(viewport).every((value) => Number.isInteger(value) && value > 0));
assert.ok(Number.isInteger(count) && count > 0);
assert.ok(
  clientCounts.every((value) => Number.isInteger(value) && value >= 2 && value <= MAX_PLAYERS),
  `Each run needs between two and ${MAX_PLAYERS} browsers`,
);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean | Promise<boolean>, timeout = 30_000, pollMs = 10) {
  const started = performance.now();
  while (!(await predicate())) {
    assert.ok(performance.now() - started < timeout, 'Live profile operation timed out');
    await wait(pollMs);
  }
}
const profile: any = {
  environment: {
    date: new Date().toISOString(),
    node: process.version,
    platform: platform(),
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
    renderer,
    network,
    serverTimeOrigin: performance.timeOrigin,
    variant: process.env.SU_LAYOUT_PROFILE_VARIANT ?? 'baseline',
    networkConditions:
      network === 'cdp' ? { latencyMs: 60, downloadMbps: 20, uploadMbps: 20 } : null,
    quality: 'economy',
    viewport,
    world: worldName,
    server: 'source TS, separate preparation worker',
    operationsPerKind: count,
    layoutPreparationTimeoutMs,
    warmupPairs: 1,
    slowProbe,
  },
  runs: [],
};
await mkdir(output, { recursive: true });
process.on('exit', (exitCode) => {
  writeFileSync(
    join(output, 'result.json'),
    JSON.stringify(
      {
        exitCode,
        runs: profile.runs.map(({ clients, assertions }: any) => ({
          clients,
          exitCode,
          assertions,
        })),
      },
      null,
      2,
    ),
  );
});
for (const clients of clientCounts) {
  const directory = await mkdtemp(join(tmpdir(), 'su-layout-profile-'));
  const fixture = await createAccountFixture(databaseUrl);
  let app: Awaited<ReturnType<typeof createGameServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
  let sampler: ReturnType<typeof setInterval> | undefined;
  let movement: Promise<void> | undefined;
  let moving = true;
  const errors: string[] = [];
  const pages: Page[] = [];
  const run: any = {
    clients,
    operations: [],
    samples: [],
    assertions: {
      startup: 'not-evaluated',
      glbImports: 'not-evaluated',
      publication: 'not-evaluated',
      instances: 'not-evaluated',
      frames: 'not-evaluated',
      prediction: 'not-evaluated',
      scenario: 'not-evaluated',
    },
    errors,
  };
  profile.runs.push(run);
  try {
    const city = worldName === 'ring-block';
    const worldDirectory = city
      ? startupOnly
        ? (process.env.SU_LAYOUT_PROFILE_RELEASE ?? 'dist/worlds/ring-block')
        : join(directory, 'world')
      : await buildTerrainPlacementWorld(directory, true);
    if (city && !startupOnly)
      await cp(process.env.SU_LAYOUT_PROFILE_RELEASE ?? 'dist/worlds/ring-block', worldDirectory, {
        recursive: true,
        filter: (path) => !/[\\/](layouts|encoded)$/.test(path),
      });
    const release = await readAuthoringRelease(worldDirectory);
    if (city) assert.equal(release.manifest.worldId, worldName);
    let restoredVersion: string | undefined;
    if (snapshotFile) {
      const bytes = await readFile(snapshotFile);
      const saved = JSON.parse(bytes.toString('utf8'));
      validateWorldLayoutSnapshot(saved);
      restoredVersion = await restoreSavedTerrainLayout(fixture, release, saved);
      run.savedLayout = {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        revision: saved.revision,
        instances: saved.instances.length,
        enabled: saved.instances.filter((i) => i.enabled).length,
      };
    }
    // Capture only the preparation worker's cold job. SQL restore, store fill and
    // background encoding have their own lifetimes and do not belong to L-COLD.
    const prepare = LayoutPreparation.prototype.prepare;
    LayoutPreparation.prototype.prepare = async function (...args) {
      const started = performance.now();
      try {
        const reply = await prepare.apply(this, args);
        run.coldWorker = { elapsedMs: performance.now() - started, mode: reply.mode, ok: true };
        return reply;
      } catch (error) {
        run.coldWorker = {
          elapsedMs: performance.now() - started,
          ok: false,
          error: String(error),
        };
        throw error;
      }
    };
    try {
      app = await createGameServer({
        port: 0,
        layoutPreparationTimeoutMs,
        accounts: fixture,
        worldDirectory,
        modelCatalogDirectory: city
          ? (process.env.SU_LAYOUT_PROFILE_CATALOG ?? 'dist/model-catalogs/ring-block')
          : undefined,
      });
    } finally {
      LayoutPreparation.prototype.prepare = prepare;
    }
    if (city && release.manifest.graphics)
      assert.equal(run.coldWorker?.ok, true, 'Cold worker warmup');
    run.databaseVersion = (await fixture.pool.query('SHOW server_version')).rows[0].server_version;
    fixture.config.publicOrigin = app.url;
    if (process.env.SU_LAYOUT_PROFILE_REQUIRE_TERRAIN === 'true')
      assert.equal(
        release.terrain?.formatVersion,
        2,
        'Rebuild the accepted terrain world before profiling',
      );
    run.terrain = release.terrain
      ? {
          formatVersion: release.terrain.formatVersion,
          groundIds:
            release.terrain.formatVersion === 2
              ? release.terrain.placementGroundIds?.length
              : undefined,
        }
      : null;
    const discover = (): Promise<WorldInfo> => fetch(app!.url + '/api/world').then((r) => r.json());
    const info = await discover();
    const store = (await fetch(app.url + '/api/diagnostics').then((r) => r.json())).store;
    const legacyMapVersion = store?.legacyMapVersion ?? info.mapVersion;
    if (restoredVersion) {
      assert.equal(legacyMapVersion, restoredVersion);
      assert.equal(info.layoutRevision, run.savedLayout.revision);
    }
    run.initialPublication = {
      world: release.manifest.worldId,
      protocolVersion: info.protocolVersion,
      assetReleaseVersion: info.assetReleaseVersion,
      revision: info.layoutRevision,
      mapVersion: info.mapVersion,
      layoutHash: info.layoutHash,
      legacyMapVersion,
      store,
      source: snapshotFile ? 'saved' : 'authored seed',
    };
    if (
      run.savedLayout?.sha256 === 'dddab3cd209b2cdc15d982e3d997671c7ebfa5ee4e79310b2f75aea6e5e60113'
    ) {
      const expected =
        platform() === 'win32'
          ? 'bd10f73ad5cd67cbaeb8b8daacd0641d32002f7340bf395783bee0467e6cea93'
          : 'daf6330c1cf23cfa48fe7ffbc1ac8821b5b63f7ee493678f4fa1745b63634fd8';
      assert.equal(legacyMapVersion, expected, 'Platform-specific R2 starting identity');
      assert.equal(
        info.layoutHash,
        'd1b7f726f8e1f4f33e1f188c8b7dcab18ce0f82bfa1b54825f4a4cc7ed1a901b',
        'R2 layout identity',
      );
    }
    run.assertions.startup = 'pass';
    if (startupOnly) {
      await until(
        async () =>
          !(await fetch(app!.url + '/api/diagnostics').then((r) => r.json())).worldEncodings
            .working,
        readyTimeout,
        250,
      );
      run.assertions.scenario = 'pass';
      continue;
    }
    const cookie = responseCookie(
      (await loginAdminAccount(app.url, `profile-${clients}`, fixture.store)).result,
      'su_session',
    );
    browser = await launchTestBrowser({
      renderer,
      channel: 'chromium',
      args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
    });
    run.chromium = browser.version();
    type Transfer = {
      role: string;
      url: string;
      bytes: number;
      contentEncoding: string;
      at: number;
      receivedAt: number;
    };
    const transfers: Transfer[] = [];
    let operationResponses:
      Map<Transfer, { response: BrowserResponse; sized: Promise<void> }> | undefined;
    const joins: any[] = [];
    for (let n = 0; n < clients; n++) {
      const role = n === 0 ? 'author' : `observer-${n}`;
      const context = await browser.newContext({ viewport });
      if (!n)
        await context.addCookies([
          { name: 'su_session', value: cookie.slice('su_session='.length), url: app.url },
        ]);
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (network === 'cdp') {
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 60,
          downloadThroughput: 20_000_000 / 8,
          uploadThroughput: 20_000_000 / 8,
        });
      }
      pages.push(page);
      page.setDefaultTimeout(readyTimeout);
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('response', (response) => {
        if (/\/worlds\/[^/]+\/(layouts|p)\//.test(response.url())) {
          const headers = response.headers();
          const bytes = Number(headers['content-length'] ?? 0);
          const timing = response.request().timing();
          const row = {
            role,
            url: response.url(),
            bytes,
            contentEncoding: headers['content-encoding'] ?? 'identity',
            at: performance.now(),
            receivedAt:
              timing.startTime > 0 && timing.responseStart >= 0
                ? timing.startTime + timing.responseStart
                : Date.now(),
          };
          transfers.push(row);
          const sized = response
            .request()
            .sizes()
            .then((sizes) => {
              row.bytes = encodedResponseBytes(sizes.responseBodySize, bytes);
            })
            .catch(() => {});
          operationResponses?.set(row, { response, sized });
        }
      });
      await page.addInitScript(() => localStorage.setItem('su:render-quality:v1', 'economy'));
      const started = performance.now();
      await page.bringToFront();
      await page.addInitScript(() => performance.setResourceTimingBufferSize(60000));
      await page.goto(
        app.url +
          '/?diagnostics=1&layoutProfile=1' +
          (process.env.SU_LAYOUT_PROFILE_VERIFY_MANIFEST === '1' ? '&verifyManifest=1' : ''),
      );
      await page.waitForFunction(
        () => (window as any).__SU_DEBUG__?.snapshot().streaming?.backgroundReady === true,
        undefined,
        { polling: 250 },
      );
      await page.locator('#join:not([disabled])').click();
      await page.waitForFunction(
        () => (window as any).__SU_DEBUG__?.snapshot().connection === 'playing',
      );
      joins.push({
        role,
        ms: performance.now() - started,
        ...(await page.evaluate(() => {
          const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
          return {
            encodedBytes: entries.reduce((n, r) => n + r.encodedBodySize, 0),
            decodedBytes: entries.reduce((n, r) => n + r.decodedBodySize, 0),
          };
        })),
      });
      if (joinOnly) {
        joins.at(-1).renderer = await page.evaluate(
          () => (window as any).__SU_DEBUG__.report().rendering.renderer,
        );
        await context.close();
        pages.pop();
        continue;
      }
      await page.waitForTimeout(100);
      await page.waitForFunction(
        () => (window as any).__SU_DEBUG__.snapshot().streaming?.backgroundReady === true,
        undefined,
        { polling: 250 },
      );
    }
    run.joins = joins;
    if (joinOnly) {
      assert.equal(joins.length, clients);
      assert.ok(joins.every((join) => join.ms > 0 && join.encodedBytes > 0));
      assert.deepEqual(errors, []);
      run.assertions.scenario = 'pass';
      continue;
    }
    const snapshot = (page: Page) =>
      page.evaluate(() => ({
        session: (window as any).__SU_DEBUG__.snapshot(),
        rendering: (window as any).__SU_DEBUG__.report().rendering,
        lifecycle: (window as any).__SU_DEBUG__.buildings().lifecycle,
        primitives: (window as any).__SU_DEBUG__.buildings().primitives,
      }));
    run.before = await Promise.all(pages.map(snapshot));
    const author = pages[0],
      observer = pages[1];
    await observer.bringToFront();
    await observer.locator('#world').focus();
    movement = (async () => {
      const origin = run.before[1].session.authoritative.position as Vec3;
      const right = screenMovement(1, 0, run.before[1].rendering.camera.azimuth);
      let key = 'd';
      while (moving && !observer.isClosed()) {
        const player = app!.room.state.players.get(run.before[1].session.sessionId);
        if (player) {
          const offset = (player.x - origin.x) * right.moveX + (player.z - origin.z) * right.moveZ;
          if (offset > 1) key = 'a';
          if (offset < -1) key = 'd';
        }
        await observer.keyboard.down(key).catch(() => {});
        await wait(175);
        await observer.keyboard.up(key).catch(() => {});
      }
    })();
    const started = performance.now();
    let lastSample = started;
    sampler = setInterval(() => {
      const now = performance.now();
      run.samples.push({
        t: now - started,
        gap: now - lastSample,
        tick: app!.room.state.serverTick,
        paused: app!.room.state.paused,
        pending:
          (app!.room as unknown as { layoutTransition?: { pending: Set<string> } }).layoutTransition
            ?.pending.size ?? 0,
        players: [...app!.room.state.players.entries()].map(([id, p]) => ({
          id,
          x: p.x,
          y: p.y,
          z: p.z,
        })),
      });
      lastSample = now;
    }, 10);
    const world = (app.room as unknown as { world: AuthoritativeWorld }).world;
    const origin = run.before[0].session.authoritative.position as Vec3;
    const spawns = [
      ...release.definition.spawnPoints,
      ...world.getSnapshot().players.map((p) => p.position),
    ];
    let target: Vec3 | undefined;
    const offsets = [5, 8, 11, 14].flatMap((radius) =>
      [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
        [1, 1],
        [-1, 1],
        [-1, -1],
        [1, -1],
      ].map(([dx, dz]) => [dx * radius, dz * radius]),
    );
    // At 320x200 either editor panel can cover the bench. Inspect the actual removal HUD
    // before picking a fixed target for the entire run (outside the timing windows).
    await beginEdit(author, 'remove');
    const candidates: [number, number][] = [];
    for (const [x, z] of pinned
      ? [pinned]
      : offsets.map(([dx, dz]) => [Math.round(origin.x) + dx, Math.round(origin.z) + dz])) {
      const y = release.terrain ? sampleTerrain(release.terrain.grid, x, z)?.height : 0;
      if (y === undefined) continue;
      const point = await project(author, { x, y: y + 0.5, z });
      if (point.visible && point.exposed) candidates.push([x, z]);
    }
    await author.keyboard.press('Escape');
    await author.locator('#static-removal').waitFor({ state: 'hidden' });
    const aim = async () => {
      if (target) {
        assert.ok(
          await aimPlacement(author, target),
          'The fixed edit position must remain selectable',
        );
        return;
      }
      for (const [x, z] of candidates) {
        if (spawns.some((p) => Math.hypot(p.x - x, p.z - z) < 3)) continue;
        const request = {
          operationId: randomUUID(),
          position: { x, z },
          yawStep: 0,
          assetId: STATIC_PLACEMENT_ASSET_ID,
        } as PlaceStaticRequest;
        try {
          const geometry = profilePlacementGeometry(release, request);
          if (profilePlacementIsBlocked(world, release, geometry)) continue;
          const point = geometry.owner.position;
          if (
            !(await Promise.all(pages.map((page) => project(page, point)))).every((p) => p.visible)
          )
            continue;
          if (await aimPlacement(author, point)) {
            target = point;
            run.position = point;
            return;
          }
        } catch (error) {
          if (!(error instanceof StaticPlacementRejected)) throw error;
        }
      }
      throw new Error('No visible free near-zone position; set SU_LAYOUT_PROFILE_POSITION=x,z');
    };
    const baseBodies = app.room.diagnostics().bodies;
    run.expectedInstancesCreated = 0;
    const modelState = (page: Page) =>
      page.evaluate(() => {
        const { lifecycle, assets } = (window as any).__SU_DEBUG__.buildings();
        return {
          imports: lifecycle.modelImports as number,
          models: assets.filter((a: any) => a.loads) as { assetId: string; version: string }[],
        };
      });
    const expectedImports = pages.map(() => 0);
    let nextAllowed = 0;
    let placedAt: Vec3;
    const operation = async (kind: 'place' | 'remove', entityId?: string, measured = true) => {
      await wait(Math.max(0, nextAllowed - performance.now()));
      await until(() => !app!.room.diagnostics().staticPlacementBusy);
      const revision = app!.room.state.layoutRevision + 1;
      await beginEdit(author, kind);
      if (kind === 'place') await aim();
      else await selectRemoval(author, entityId!, placedAt);
      await Promise.all(
        pages.map((page) =>
          page.evaluate(
            ({ revision, entityId }) => {
              (window as any).__SU_DEBUG__.watchLayoutTarget(
                revision,
                (id: string) => entityId ?? `placed_${id}`,
              );
            },
            { revision, entityId },
          ),
        ),
      );
      const held = await Promise.all(pages.map(modelState));
      const firstSample = run.samples.length;
      const transferStart = transfers.length;
      operationResponses = new Map();
      const { request, result: reply, sentAt } = await confirmEdit(author, kind, revision);
      assert.equal(reply.layoutRevision, revision);
      nextAllowed = performance.now() + STATIC_PLACEMENT_COOLDOWN_MS + 30;
      const traces = await Promise.all(
        pages.map((page, n) =>
          readBrowserTrace(page, request.operationId, revision, kind === 'place', n === 0),
        ),
      );
      const confirmedAt = traces[0].confirmedAt!;
      assert.ok(traces.every((trace) => trace.worldEpoch === request.worldEpoch));
      const end = Math.max(...traces.map((t) => t.readyAt!)) + 1000;
      // Export frame buffers after the last participant's operation window has closed.
      await wait(Math.max(0, end - (performance.timeOrigin + performance.now())));
      const browsers = await Promise.all(
        pages.map(async (page, n) => {
          const role = n === 0 ? 'author' : `observer-${n}`;
          return {
            role,
            ...browserMetrics(
              traces[n],
              await readRenderedFrames(page, end),
              sentAt,
              confirmedAt,
              role,
              kind === 'place',
              measured,
            ),
          };
        }),
      );
      await until(() => !app!.room.diagnostics().staticPlacementBusy);
      const diagnostics = (await fetch(app!.url + '/api/diagnostics').then((r) =>
        r.json(),
      )) as ReturnType<NonNullable<typeof app>['room']['diagnostics']>;
      const metrics = diagnostics.staticPlacementHistory.find(
        (t) => t.operationId === request.operationId && t.revision === revision,
      );
      assert.ok(
        metrics?.broadcastAt &&
          metrics.slotFreeAt &&
          metrics.committedAt &&
          metrics.pauseMs !== undefined,
      );
      const marks = [
        metrics.receivedAt,
        metrics.checkedAt,
        metrics.dispatchedAt,
        metrics.pauseStarted,
        metrics.committedAt,
        metrics.broadcastAt,
        metrics.slotFreeAt,
      ];
      assert.deepEqual(
        marks,
        marks.slice().sort((a, b) => a - b),
        'Server stages follow S0–S9',
      );
      assert.deepEqual(
        new Set(Object.keys(metrics.clients)),
        new Set(run.before.map((p: any) => p.session.sessionId)),
        'Every participating browser acknowledged this revision',
      );
      const preparationSamples = run.samples
        .slice(firstSample)
        .filter(
          (sample: any) =>
            sample.t >= metrics.receivedAt - started && sample.t < metrics.pauseStarted - started,
        );
      const observerId = run.before[1].session.sessionId;
      const positions = preparationSamples
        .map((sample: any) => sample.players.find((player: any) => player.id === observerId))
        .filter(Boolean);
      let distance = 0;
      for (let n = 1; n < positions.length; n++)
        distance += Math.hypot(
          positions[n].x - positions[n - 1].x,
          positions[n].z - positions[n - 1].z,
        );
      const definition = (
        app!.room as unknown as {
          definition: import('../packages/contracts/src/index.js').WorldDefinition;
        }
      ).definition;
      const persisted = (
        await fixture.pool.query(
          'SELECT enabled,position_x,position_y,position_z FROM world_static_instances WHERE entity_id=$1',
          [reply.entityId],
        )
      ).rows[0];
      assert.ok(persisted, 'The owner is persisted');
      let requiredIds: string[] = [];
      let geometryVerification: unknown;
      if (kind === 'place') {
        const expected = profilePlacementGeometry(release, request as PlaceStaticRequest);
        placedAt = expected.owner.position;
        assert.ok(
          Math.abs(persisted.position_y - expected.owner.position.y) < 1e-8,
          'SQL keeps the server-resolved terrain height',
        );
        assert.equal(persisted.enabled, true);
        if (process.env.SU_LAYOUT_PROFILE_REQUIRE_TERRAIN === 'true')
          assert.ok(
            Math.abs(persisted.position_y) > 1e-8,
            'Terrain placement does not fall back to Y zero',
          );
        for (const geometry of expected.geometry)
          assert.ok(
            definition.buildings.some((item) => item.entityId === geometry.instance.entityId),
            'The owner and all declared supports are active',
          );
        const bodies = expected.geometry.filter((item) => item.asset.colliders.length).length;
        assert.equal(
          app!.room.diagnostics().bodies,
          baseBodies + bodies,
          'Exactly the owner and support bodies were added',
        );
        run.expectedInstancesCreated += expected.geometry.length;
        requiredIds = expected.geometry.map((g) => g.instance.assetId);
        geometryVerification = {
          ownerY: persisted.position_y,
          activeIds: expected.geometry.map((item) => item.instance.entityId),
          bodiesAdded: bodies,
        };
      } else {
        assert.equal(persisted.enabled, false);
        assert.ok(
          !definition.buildings.some((item) => item.entityId === reply.entityId),
          'The disabled owner is absent',
        );
        assert.equal(
          app!.room.diagnostics().bodies,
          baseBodies,
          'Removal releases all owner/support bodies',
        );
      }
      const after = await Promise.all(pages.map(modelState));
      const glbImports = after.map((state, index) => {
        const heldModelVersions = held[index].models.map((m) => m.version);
        const required = requiredIds.map((id) => {
          const model = state.models.find((m) => m.assetId === id);
          assert.ok(model, 'Expected visible owner/support GLB: ' + id);
          return model.version;
        });
        const actual = state.imports - held[index].imports;
        try {
          expectedImports[index] += checkModelImports(heldModelVersions, required, actual);
        } catch (error) {
          run.assertions.glbImports = 'fail';
          throw error;
        }
        return { heldModelVersions, required, actual };
      });
      const values: Record<string, number | null> = {
        'server.requestToBroadcastMs': metrics.broadcastAt - metrics.receivedAt,
        'server.requestToCommitMs': metrics.committedAt - metrics.receivedAt,
        'server.requestToSlotFreeMs': metrics.slotFreeAt - metrics.receivedAt,
        'server.initialWriterMs': metrics.checkedAt - metrics.receivedAt,
        'server.snapshotMs': metrics.dispatchedAt - metrics.checkedAt,
        'server.workerBuildAndWriteMs': metrics.workerBuildMs + metrics.workerWriteMs,
        'observer.preparationDistanceM': distance,
      };
      for (const key of [
        'preparationMs',
        'postWorkerMs',
        'workerBuildMs',
        'workerWriteMs',
        'workerReturnMs',
        'adoptMs',
        'writerWaitMs',
        'validationMs',
        'flushMs',
        'commitMs',
        'applyMs',
        'pauseMs',
        'cleanupMs',
        'maxTickIntervalMs',
        'simulationTicks',
        'writtenFiles',
        'linkedFiles',
        'writtenBytes',
        'linkedBytes',
      ] as const)
        values[`server.${key}`] = metrics[key]!;
      for (const [key, value] of Object.entries(metrics.stages)) values[`worker.${key}`] = value;
      for (const { role, values: timings } of browsers)
        for (const [key, value] of Object.entries(timings)) values[`${role}.${key}`] = value;
      const resources = await Promise.all(
        pages.map((page, n) =>
          page
            .evaluate(
              (urls) => {
                const wanted = new Set(urls);
                return (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
                  .filter((r) => wanted.has(r.name))
                  .map((r) => ({
                    url: r.name,
                    transferSize: r.transferSize,
                    decoded: r.decodedBodySize,
                  }));
              },
              [...operationResponses!.keys()]
                .filter((r) => r.role === browsers[n].role)
                .map((r) => r.url),
            )
            .then(async (rows) => {
              const role = browsers[n].role;
              const timings = new Map(rows.map((r) => [r.url, r]));
              const items = await Promise.all(
                [...operationResponses!]
                  .filter(
                    ([r]) =>
                      r.role === role &&
                      r.receivedAt >= traces[n].receivedAt! &&
                      r.receivedAt <= traces[n].firstFrameAt!,
                  )
                  .map(async ([r, { sized, response }]) => {
                    await sized;
                    const timing = timings.get(r.url);
                    return {
                      url: r.url,
                      encoded: r.bytes,
                      contentEncoding: r.contentEncoding,
                      transferSize: timing?.transferSize,
                      decoded: timing?.decoded ?? (await response.body()).byteLength,
                    };
                  }),
              );
              const manifest = items.filter((r) =>
                /\/(manifest\.json|parts\/[a-f0-9]{64}\.(?:json|pack))$/.test(r.url),
              );
              // A memory/disk cache hit still has a representation size in Resource Timing.
              const wireBytes = (rows: typeof items) =>
                rows.reduce((sum, r) => sum + (r.transferSize === 0 ? 0 : r.encoded), 0);
              values[role + '.manifestBodyBytes'] = manifest.reduce((sum, r) => sum + r.encoded, 0);
              values[role + '.manifestWireBytes'] = wireBytes(manifest);
              values[role + '.operationWireBytes'] = wireBytes(items);
              return { role, items };
            }),
        ),
      );
      operationResponses = undefined;
      if (store) {
        try {
          assert.equal(metrics.mode, 'incremental');
          assert.equal(metrics.fallbackReason, null);
          for (const browser of browsers) {
            assert.equal(
              browser.values.partsFetched,
              (metrics as typeof metrics & { changedParts: number }).changedParts,
            );
            if (process.env.SU_LAYOUT_PROFILE_VERIFY_MANIFEST !== '1')
              assert.equal(browser.values.fullManifestChecks, 0);
          }
          for (const client of resources) {
            const responses = client.items.filter((r) =>
              /\/(manifest\.json|parts\/[a-f0-9]{64}\.json)$/.test(r.url),
            );
            assert.equal(
              new Set(responses.map((r) => r.url)).size,
              1 + (metrics as typeof metrics & { changedParts: number }).changedParts,
              'The transfer window includes the root and every changed part',
            );
            assert.ok(
              responses.every((r) => ['br', 'gzip'].includes(r.contentEncoding ?? '')),
              'Compression available at notification',
            );
          }
        } catch (e) {
          run.assertions.publication = 'fail';
          throw e;
        }
      }
      const record = {
        resources,
        kind,
        measured,
        operationId: request.operationId,
        revision,
        glbImports,
        geometryVerification,
        appliedMs: metrics.slotFreeAt - metrics.receivedAt,
        browsers,
        server: metrics,
        values,
        preparationMotion: {
          ticks: preparationSamples.length
            ? preparationSamples.at(-1).tick - preparationSamples[0].tick
            : 0,
          distance,
          maxEventLoopGapMs: Math.max(0, ...preparationSamples.map((sample: any) => sample.gap)),
        },
        sampleStart: firstSample,
        sampleEnd: run.samples.length,
        transfer: transfers.slice(transferStart),
      };
      run.operations.push(record);
      if (measured)
        console.log(
          `profile clients=${clients} ${kind} #${run.operations.filter((value: any) => value.measured && value.kind === kind).length} pause=${record.server?.pauseMs?.toFixed(1)}ms applied=${record.appliedMs.toFixed(1)}ms`,
        );
      await writeFile(
        join(output, `clients-${clients}-progress.json`),
        JSON.stringify({ clients, operations: run.operations, errors }, null, 2),
      );
      return reply.entityId;
    };
    if (slowProbe) {
      await pages.at(-1)!.route(
        '**/worlds/**/manifest.json',
        async (route) => {
          await wait(5000);
          await route.continue();
        },
        { times: 1 },
      );
    }
    // Ensure an equally long pre-send control window is available even for the first edit.
    await wait(slowProbe ? 8500 : 3000);
    const warmEntity = await operation('place', undefined, false);
    await operation('remove', warmEntity, false);
    for (let n = 0; n < count; n++) {
      const entity = await operation('place');
      await operation('remove', entity);
    }
    moving = false;
    await movement;
    clearInterval(sampler);
    sampler = undefined;
    run.after = await Promise.all(pages.map(snapshot));
    if (slowProbe) {
      const slow = run.operations[0];
      const delayedSamples = run.samples
        .slice(slow.sampleStart, slow.sampleEnd)
        .filter((sample: any) => sample.pending > 0 && !sample.paused);
      const observerId = run.before[1].session.sessionId;
      const positions = delayedSamples
        .map((sample: any) => sample.players.find((player: any) => player.id === observerId))
        .filter(Boolean);
      let distance = 0;
      for (let n = 1; n < positions.length; n++)
        distance += Math.hypot(
          positions[n].x - positions[n - 1].x,
          positions[n].z - positions[n - 1].z,
        );
      run.slowClient = {
        delayMs: 5000,
        appliedMs: slow.appliedMs,
        pauseMs: slow.server.pauseMs,
        simulationTicks:
          Math.max(...delayedSamples.map((sample: any) => sample.tick)) -
          Math.min(...delayedSamples.map((sample: any) => sample.tick)),
        healthyObserverDistance: clients > 2 ? distance : null,
      };
      assert.ok(
        run.slowClient.simulationTicks > 200,
        'Simulation advances while a client is delayed',
      );
      if (clients > 2)
        assert.ok(
          distance > 0.2,
          'The healthy browser observer moves while the other client is delayed',
        );
      assert.ok(slow.appliedMs > 4900, 'Slow manifest held the editor slot');
    }
    run.instanceChanges = run.after.map((value: any, index: number) => ({
      role: index === 0 ? 'author' : `observer-${index}`,
      modelImports:
        value.lifecycle && value.lifecycle.modelImports - run.before[index].lifecycle.modelImports,
      instancesCreated:
        value.lifecycle &&
        value.lifecycle.instancesCreated - run.before[index].lifecycle.instancesCreated,
      instancesRemoved:
        value.lifecycle &&
        value.lifecycle.instancesRemoved - run.before[index].lifecycle.instancesRemoved,
      primitivesCreated:
        value.primitives &&
        value.primitives.instancesCreated - run.before[index].primitives.instancesCreated,
      primitivesRemoved:
        value.primitives &&
        value.primitives.instancesRemoved - run.before[index].primitives.instancesRemoved,
    }));
    for (const [index, changes] of run.instanceChanges.entries()) {
      assert.ok(Number.isInteger(changes.modelImports), 'Missing browser model lifecycle counters');
      if (changes.modelImports !== expectedImports[index]) run.assertions.glbImports = 'fail';
      assert.equal(changes.modelImports, expectedImports[index], 'Per-operation imports reconcile');
      assert.equal(
        changes.instancesCreated,
        run.expectedInstancesCreated,
        'Only the owner and its declared support instances are created',
      );
      assert.equal(
        changes.instancesRemoved,
        run.expectedInstancesCreated,
        'Only the owner and its declared support instances are released',
      );
      assert.equal(
        changes.primitivesCreated,
        0,
        'Unchanged ground primitives survive every publication',
      );
      assert.equal(changes.primitivesRemoved, 0, 'Unchanged ground primitives keep their holds');
    }
    run.assertions.glbImports = 'pass';
    run.assertions.instances = 'pass';
    run.assertions.frames = 'pass';
    if (store) run.assertions.publication = 'pass';
    run.eventLoop = app.room.diagnostics().eventLoop;
    run.summary = Object.fromEntries(
      ['place', 'remove'].map((kind) => {
        const rows = run.operations.filter((op: any) => op.kind === kind && op.measured);
        assert.equal(rows.length, count);
        return [kind, { count: rows.length, ...summarize(rows.map((op: any) => op.values)) }];
      }),
    );
    assert.deepEqual(errors, []);
    for (let n = 0; n < pages.length; n++) {
      assert.equal(
        run.after[n].session.predictionWorlds,
        run.before[n].session.predictionWorlds,
        'Live operations preserve the prediction world',
      );
    }
    run.assertions.prediction = 'pass';
    run.assertions.scenario = 'pass';
  } catch (error) {
    run.assertions.scenario = 'fail';
    run.failure = String(error);
    await pages[0]
      ?.screenshot({ path: join(output, `clients-${clients}-failure.png`), timeout: 5000 })
      .catch(() => {});

    run.failureDiagnostics = await Promise.all(
      pages.map((page) =>
        page
          .evaluate(() => {
            const debug = (window as any).__SU_DEBUG__;
            return {
              session: debug?.snapshot(),
              edits: debug?.layoutEdits?.()?.slice(-3),
              placement: debug?.placement(),
              removal: debug?.removal(),
            };
          })
          .catch(() => null),
      ),
    );
    throw error;
  } finally {
    moving = false;
    if (sampler) clearInterval(sampler);
    await writeFile(join(output, `clients-${clients}.json`), JSON.stringify(run, null, 2));
    await writeFile(join(output, 'profile.json'), JSON.stringify(profile, null, 2));
    await movement;
    await browser?.close();
    await app?.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
}
console.log(
  JSON.stringify(
    profile.runs.map((run: any) => ({ clients: run.clients, summary: run.summary })),
    null,
    2,
  ),
);
