import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { diagnosticReport } from '../apps/client/src/ui/diagnostic-report.js';
import { launchTestBrowser } from './helpers/browser.js';
import { rotateCamera } from './helpers/camera.js';
import { createGameServer } from './helpers/game-server.js';
import {
  distanceToBoundsXZ,
  worldCellAt,
  type WorldManifest,
} from '../packages/contracts/src/index.js';

type Report = Omit<ReturnType<typeof diagnosticReport>, 'rendering'>;
type Motion = ReturnType<NonNullable<Window['__SU_DEBUG__']>['motion']>;
type Observation = Report['history']['events']['records'][number];
type Point = readonly [x: number, z: number];

const output = 'output/playwright/streaming-movement';
const timeout = Number(process.env.SU_STREAMING_MOVEMENT_TIMEOUT_MS ?? 120_000);
const keysByDirection = [
  ['w'],
  ['w', 'd'],
  ['d'],
  ['d', 's'],
  ['s'],
  ['s', 'a'],
  ['a'],
  ['w', 'a'],
];

const worldDirectory = 'dist/worlds/ring-block';
const manifest: WorldManifest = JSON.parse(
  await readFile(join(worldDirectory, 'manifest.json'), 'utf8'),
);
// Group IDs depend on the grid origin. Pin the same geographical cells after expansion.
function cell(x: number, z: number) {
  const id = worldCellAt(manifest.bounds, manifest.grid, { x, z });
  assert.ok(id);
  return id;
}

// These crossings follow traversable sections of the ring and October Avenue.
// Each out-and-back traverses the 60 m pin boundary in both directions.
const crossings: { name: string; via: Point[]; start: Point; across: Point; groups: string[] }[] = [
  { name: 'west', via: [], start: [-34, 19], across: [-52, 27], groups: [cell(-187.5, -37.5)] },
  {
    name: 'north-ring',
    via: [[-10, 9]],
    start: [-8, -14],
    across: [-18, -45],
    groups: [cell(-62.5, -162.5), cell(62.5, -162.5)],
  },
  {
    name: 'north-approach',
    via: [],
    start: [-18, -45],
    across: [-30, -61],
    groups: [cell(-187.5, -162.5)],
  },
  {
    name: 'north-east',
    via: [
      [-30, -61],
      [-42, -85],
    ],
    start: [-60, -125],
    across: [-55, -151],
    groups: [cell(62.5, -287.5)],
  },
  {
    name: 'north-avenue',
    via: [],
    start: [-60, -125],
    across: [-86, -176],
    groups: [cell(-62.5, -37.5), cell(62.5, -37.5)],
  },
  {
    name: 'north-block',
    via: [],
    start: [-86, -176],
    across: [-103, -211],
    groups: [cell(-187.5, -287.5)],
  },
];

async function walkTo(
  page: Page,
  target: Point,
): Promise<NonNullable<Motion['authoritative']>['position']> {
  const azimuth = await page.evaluate(() => window.__SU_DEBUG__?.perfCamera?.()?.azimuth);
  assert.ok(azimuth !== undefined, 'camera diagnostics are available');
  const position = (): Promise<Motion> => page.evaluate(() => window.__SU_DEBUG__!.motion());
  const held = new Set<string>();
  const updateKeys = async (keys: string[]) => {
    for (const key of held) {
      if (keys.includes(key)) continue;
      await page.keyboard.up(key);
      held.delete(key);
    }
    for (const key of keys) {
      if (held.has(key)) continue;
      await page.keyboard.down(key);
      held.add(key);
    }
  };
  await page.locator('#world').focus();
  const deadline = performance.now() + timeout;
  let latest: Motion | undefined;
  try {
    while (performance.now() < deadline) {
      latest = await position();
      const p = latest.authoritative?.position;
      if (p && latest.connection === 'playing') {
        const dx = target[0] - p.x;
        const dz = target[1] - p.z;
        const remaining = Math.hypot(dx, dz);
        if (remaining <= 1.8) return p;
        const right = Math.sin(azimuth) * dx - Math.cos(azimuth) * dz;
        const forward = -Math.cos(azimuth) * dx - Math.sin(azimuth) * dz;
        const octant = (Math.round(Math.atan2(right, forward) / (Math.PI / 4)) + 8) % 8;
        const keys = keysByDirection[octant];
        await updateKeys(remaining > 6 ? [...keys, 'Shift'] : keys);
      } else {
        await updateKeys([]);
      }
      await page.waitForTimeout(100);
    }
  } finally {
    await updateKeys([]);
  }
  throw new Error(
    `Could not reach ${target.join(', ')} from the city route. Last motion ${JSON.stringify(latest)}`,
  );
}

assert.ok(process.env.SU_TEST_DATABASE_URL, 'SU_TEST_DATABASE_URL is required');
const boundsFor = new Map(manifest.graphics?.groups.map((group) => [group.groupId, group.bounds]));
await mkdir(output, { recursive: true });
const app = await createGameServer({ port: 0, worldDirectory });
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
const results = [];
try {
  browser = await launchTestBrowser({ channel: 'chromium', renderer: 'software' });
  for (const mode of ['movement', 'strict'] as const) {
    const dir = join(output, mode);
    await mkdir(dir, { recursive: true });
    const page: Page = await browser.newPage({ viewport: { width: 640, height: 400 } });
    page.setDefaultTimeout(timeout);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const records = new Map<number, Observation>();
    const snapshot = (): Promise<Report> => page.evaluate(() => window.__SU_DEBUG__!.report());
    const playing = () =>
      page.waitForFunction(() => window.__SU_DEBUG__?.motion().connection === 'playing');
    const record = async (name: string) => {
      const report = await snapshot();
      for (const event of [...report.history.events.records, ...report.history.transitions.records])
        records.set(event.sequence, event);
      await writeFile(join(dir, name + '.json'), JSON.stringify(report) + '\n');
      return report;
    };
    const recordServer = async (name: string) => {
      const response = await fetch(app.url + '/api/diagnostics');
      assert.ok(response.ok);
      await writeFile(join(dir, name + '.json'), JSON.stringify(await response.json()) + '\n');
    };
    try {
      await page.addInitScript(() => localStorage.setItem('su:render-quality:v1', 'economy'));
      const params = new URLSearchParams({ diagnostics: '1', initialZoom: '1', time: '12' });
      if (mode === 'strict') params.set('streamingGate', 'strict');
      await page.goto(`${app.url}/?${params}`);
      await page.locator('#join:not([disabled])').click();
      await playing();
      const spawn = await record('spawn');
      await recordServer('server-before');
      assert.equal(spawn.metrics.streamingGate, mode);
      assert.equal(spawn.streaming?.criticalReady, true);
      const route = [];
      for (const { name, via, start, across, groups } of crossings) {
        for (const point of [...via, start]) await walkTo(page, point);
        if (name === 'west')
          await page.waitForFunction(
            (id) =>
              window.__SU_DEBUG__
                ?.report()
                .streaming?.groups?.some(
                  (group) => group.id === id && group.current && !group.error,
                ),
            'group-' + groups[0],
          );
        await rotateCamera(page, Math.PI * 2);
        for (let pass = 0; pass < 3; pass++) {
          const out = await walkTo(page, across);
          const back = await walkTo(page, start);
          for (const group of groups) {
            const bounds = boundsFor.get('group-' + group);
            assert.ok(bounds, `missing bounds for ${group}`);
            assert.notEqual(
              distanceToBoundsXZ(out, bounds) <= 60,
              distanceToBoundsXZ(back, bounds) <= 60,
              `crossed the player pin for ${group}`,
            );
          }
          route.push({ name, pass: pass + 1, out, back });
        }
        await record(name);
        console.log(`Passed ${mode} ${name} (3 crossings out and back)`);
      }
      // The final key-up can still be followed by a strict gate or a network resync.
      await playing();
      await record('report');
      await recordServer('server');

      const events = [...records.values()];
      const cover = events.filter((e) => e.name === 'area.near-cover' && e.fields.ended === 'near');
      const gateSlices = events.filter((e) => e.name === 'group.handoff' && e.fields.gating);
      assert.ok(gateSlices.length > 0, `${mode} exercised a gate handoff`);
      for (const event of gateSlices) {
        const { budgetOverrunMs, operationMaxMs } = event.fields;
        assert.ok(
          typeof budgetOverrunMs === 'number' &&
            typeof operationMaxMs === 'number' &&
            budgetOverrunMs <= operationMaxMs + 0.002,
          JSON.stringify(event),
        );
      }
      const coveredPauses = events.filter(
        ({ name, fields, timing }) =>
          name === 'prediction.pause' &&
          timing === 'instant' &&
          fields.reason === 'area-not-ready' &&
          !fields.areaPlan &&
          fields.blockedBy === 'streaming' &&
          fields.blockingCells === 0 &&
          fields.uncoveredGroups === 0 &&
          fields.blockingGroups &&
          Number(fields.nearPendingGroups) > 0,
      );
      if (mode === 'movement') {
        assert.ok(cover.length > 0, 'gameplay observed far cover through a near commit');
        assert.deepEqual(coveredPauses, [], 'near-only work cannot cause a movement pause');
        for (const event of events.filter(
          (e) =>
            e.name === 'area.banner' &&
            e.fields.kind === 'loading' &&
            !e.fields.areaPlan &&
            !e.fields.suppressed,
        )) {
          assert.equal(event.fields.waitReason, 'streaming');
          assert.ok(
            Number(event.fields.blockingCells) > 0 || Number(event.fields.uncoveredGroups) > 0,
            JSON.stringify(event),
          );
        }
      }
      assert.deepEqual(errors, []);
      results.push({
        mode,
        route,
        completedNearCovers: cover.length,
        gateSlices: gateSlices.length,
        coveredPauses: coveredPauses.length,
      });
    } catch (error) {
      await record('failure').catch(() => {});
      await page.screenshot({ path: join(dir, 'failure.png'), timeout: 5000 }).catch(() => {});
      throw error;
    } finally {
      await page.close();
    }
  }
  await writeFile(join(output, 'result.json'), JSON.stringify(results, null, 2) + '\n');
} finally {
  await browser?.close();
  await app.close();
}
