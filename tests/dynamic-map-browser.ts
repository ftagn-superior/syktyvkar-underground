import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createGameServer } from './helpers/game-server.js';
import { launchTestBrowser } from './helpers/browser.js';
import { waitForCamera } from './helpers/camera.js';
import { hudClick, setRenderQuality } from './helpers/hud.js';
import type { SessionHistory } from '../apps/client/src/diagnostics/session-history.js';

// Functional SwiftShader integration evidence, with economy rasterization for the 12-view matrix.
// A standard-quality screenshot also compiles both material families. The 90s background wait
// accommodates software rasterization; the cold critical entry still must fit the 15s plan.
const output = 'output/playwright/dynamic-map';
await mkdir(output, { recursive: true });
const app = await createGameServer({ port: 0, worldDirectory: 'dist/worlds/ring-block' });
const browser = await launchTestBrowser();
const errors: string[] = [];
const phases: unknown[] = [];
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript(() => localStorage.setItem('su:render-quality:v1', 'economy'));
  await page.goto(app.url + '/?diagnostics=1');
  await page.locator('#join:not([disabled])').waitFor();
  const snapshot = () => page.evaluate(() => (window as any).__SU_DEBUG__.snapshot());
  assert.equal(app.room.diagnostics().sessions, 0, 'Preview must not reserve a seat');
  assert.equal((await snapshot()).physics.bodies, 0, 'Preview does not create local physics');
  const retryMonitor = await page.evaluateHandle(() => {
    const retry = document.querySelector<HTMLButtonElement>('#area-retry')!;
    let shown = !retry.hidden;
    const observer = new MutationObserver(() => (shown ||= !retry.hidden));
    observer.observe(retry, { attributes: true, attributeFilter: ['hidden'] });
    return () => {
      observer.disconnect();
      return shown;
    };
  });
  const coldStart = performance.now();
  await page.locator('#join').click();
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__.snapshot().connection === 'playing',
    undefined,
    { timeout: 15_000 },
  );
  const coldJoinMs = performance.now() - coldStart;
  const coldEntry = await snapshot();
  assert.ok(coldEntry.streaming.criticalReady);
  assert.equal(coldEntry.areaProblem, undefined);
  assert.deepEqual(
    coldEntry.streaming.groups.filter((group: { error?: string }) => group.error),
    [],
  );
  const preparationProblems = await page.evaluate(() => {
    const events: ReturnType<SessionHistory['snapshot']>['events']['records'] = (
      window as any
    ).__SU_DEBUG__.report().history.events.records;
    return events.filter(
      ({ name, fields }) =>
        (name === 'connection.problem' && fields.code === 'PREPARE_TIMEOUT') ||
        (name === 'group.prepare' && fields.code === 'SHARED_ABORT'),
    );
  });
  assert.deepEqual(preparationProblems, []);
  await page.locator('#area-status').waitFor({ state: 'hidden', timeout: 5_000 });
  assert.equal(await retryMonitor.evaluate((stop) => stop()), false, 'Cold join showed a retry');
  await retryMonitor.dispose();
  phases.push({
    phase: 'cold-critical-entry',
    ms: coldJoinMs,
    snapshot: coldEntry,
  });
  await hudClick(page, '#leave');
  await page.waitForFunction(() => (window as any).__SU_DEBUG__.snapshot().connection === 'ready');

  await page.waitForFunction(
    () => {
      const debug = (window as any).__SU_DEBUG__;
      const rendering = debug?.report().rendering;
      return rendering && rendering.streaming.shownRadius >= rendering.streaming.drawRadius - 1;
    },
    undefined,
    { timeout: 90_000 },
  );
  assert.equal(app.room.diagnostics().sessions, 0, 'Preview must not reserve a seat');
  for (const size of [
    { width: 1920, height: 1080 },
    { width: 360, height: 800 },
    { width: 3840, height: 720 },
  ]) {
    await page.setViewportSize(size);
    await page.locator('#world').dispatchEvent('wheel', { deltaY: 10_000 });
    for (let turn = 0; turn < 4; turn++) {
      await page.locator('#world').focus();
      const before = await page.evaluate(
        () => (window as any).__SU_DEBUG__.report().rendering.camera.azimuth,
      );
      const requested = 0.83 + turn * 0.19;
      // On narrow screens the lobby covers the canvas. Keyboard camera controls still work
      // from the focused world, without bypassing the overlay's pointer hit testing.
      await page.keyboard.down('e');
      try {
        await page.waitForFunction(
          ({ before, requested }) => {
            const angle = (window as any).__SU_DEBUG__.report().rendering.camera.azimuth;
            return Math.atan2(Math.sin(angle - before), Math.cos(angle - before)) >= requested;
          },
          { before, requested },
          { timeout: 15_000 },
        );
      } finally {
        await page.keyboard.up('e');
      }
      await waitForCamera(page);
      const after = await page.evaluate(
        () => (window as any).__SU_DEBUG__.report().rendering.camera.azimuth,
      );
      const observed = Math.atan2(Math.sin(after - before), Math.cos(after - before));
      assert.ok(
        observed >= requested && observed < Math.PI,
        `keyboard rotation reaches a distinct view: requested ${requested}, observed ${observed}`,
      );
      await page.waitForFunction(
        () => {
          const r = (window as any).__SU_DEBUG__.report().rendering;
          return (
            !r.camera.turning &&
            r.camera.zoom === 30 &&
            r.streaming.shownRadius >= r.streaming.drawRadius - 1
          );
        },
        undefined,
        { timeout: 90_000 },
      );
      phases.push(await page.evaluate(() => (window as any).__SU_DEBUG__.report().rendering));
    }
    await page.screenshot({ path: `${output}/preview-${size.width}x${size.height}.png` });
    console.log(`Prepared preview at ${size.width}x${size.height}, four views.`);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('#world').dispatchEvent('wheel', { deltaY: -10_000 });
  await page.locator('#join').click();
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__.snapshot().connection === 'playing',
    undefined,
    { timeout: 20_000 },
  );
  const joined = await snapshot();
  assert.ok(joined.streaming.criticalReady);
  assert.equal(app.room.diagnostics().sessions, 1);
  assert.equal(joined.predictionWorlds, 1);
  await page.keyboard.down('w');
  await page.waitForFunction((origin) => {
    const p = (window as any).__SU_DEBUG__.snapshot().authoritative.position;
    return Math.hypot(p.x - origin.x, p.z - origin.z) > 1;
  }, joined.authoritative.position);
  await page.keyboard.up('w');
  await setRenderQuality(page, 'standard');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${output}/playing.png` });
  await setRenderQuality(page, 'economy');
  await hudClick(page, '#leave');
  await page.waitForFunction(
    () => {
      const debug = (window as any).__SU_DEBUG__,
        s = debug.snapshot();
      const rendering = debug.report().rendering;
      return (
        s.connection === 'ready' &&
        s.physics.bodies === 0 &&
        rendering.dynamicEntities.length === 0 &&
        rendering.streaming.shownRadius >= rendering.streaming.drawRadius - 1
      );
    },
    undefined,
    { timeout: 15_000 },
  );
  assert.equal(app.room.diagnostics().sessions, 0);
  assert.equal(await page.locator('.player-label').count(), 0);
  assert.equal((await snapshot()).predictionWorlds, 1);
  await page.locator('#join').click();
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__.snapshot().connection === 'playing',
  );
  assert.equal((await snapshot()).predictionWorlds, 1, 'Rejoining reuses the local physics world');
  assert.deepEqual(errors, []);
  await writeFile(
    `${output}/result.json`,
    JSON.stringify({ result: 'passed', hardwareAcceptance: false, phases, errors }, null, 2),
  );
  console.log('Dynamic city: preview, 30x camera in 12 views, input, leave and rejoin passed.');
} finally {
  await browser.close();
  await app.close();
}
