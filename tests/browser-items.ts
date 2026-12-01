import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import type { Page } from 'playwright';
import { createGameServer } from './helpers/game-server.js';
import { createAccountFixture, loginAccount, responseCookie } from './helpers/account-fixture.js';
import { launchTestBrowser } from './helpers/browser.js';
import { buildWorld } from '../tools/world-build/src/index.js';
import { rotateCamera } from './helpers/camera.js';
import { hudClick } from './helpers/hud.js';

async function seedInventoryGroups(pool: Pool, accountId: string, count: number) {
  // Insert the slots and their members together so deferred stack checks see complete slots.
  await pool.query(
    `WITH slots AS (
      INSERT INTO inventory_slots(id,account_id,position)
      SELECT gen_random_uuid(),$1,n FROM generate_series(0,$2::integer-1) n
      RETURNING id,position
    )
    INSERT INTO item_instances(id,type_id,properties,slot_id,placement_version)
    SELECT gen_random_uuid()::text,
      CASE WHEN position=0 THEN 'giant-soap' ELSE 'wooden-crate' END,
      jsonb_build_object('group',position),id,1
    FROM slots`,
    [accountId, count],
  );
}

async function aimForPlacement(page: Page) {
  const { width, height } = page.viewportSize()!;
  const confirm = page.getByRole('button', { name: 'Поставить', exact: true });
  for (const y of [-30, -50, -10, 10, 30, 50, 70])
    for (const x of [-60, -40, -20, 20, 40, 60]) {
      await page.mouse.move(width / 2 + x, height / 2 + y);
      await page.waitForTimeout(50);
      if (await confirm.isEnabled()) return confirm;
    }
  throw new Error('No supported free placement pose within reach');
}

async function focusedTileIsVisible(page: Page, group: string) {
  await page.waitForFunction((key) => {
    const tile = document.activeElement as HTMLElement | null;
    const tiles = document.querySelector('#inventory-panel .tiles');
    if (!tiles || !tile || tile.dataset.group !== key) return false;
    const bounds = tiles.getBoundingClientRect();
    const rect = tile.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.top >= bounds.top - 1 &&
      rect.left >= bounds.left - 1 &&
      rect.bottom <= bounds.bottom + 1 &&
      rect.right <= bounds.right + 1
    );
  }, group);
}

if (!process.env.SU_TEST_DATABASE_URL) throw new Error('Use pnpm test:items:browser.');
const fixture = await createAccountFixture(process.env.SU_TEST_DATABASE_URL);
const temporary = await mkdtemp(join(tmpdir(), 'su-browser-items-'));
let app: Awaited<ReturnType<typeof createGameServer>> | undefined;
let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined;
try {
  await cp('content', join(temporary, 'content'), { recursive: true });
  const source = join(temporary, 'content/worlds/physics-lab/world.json');
  const authored = JSON.parse(await readFile(source, 'utf8'));
  authored.initialItems = [-3, -1.6, -4.4].map((x, index) => ({
    seedId: `browser-item-${index}`,
    typeId: 'wooden-crate',
    position: { x, y: 0.52, z: 2 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
  }));
  await writeFile(source, JSON.stringify(authored));
  const release = join(temporary, 'release');
  await buildWorld(source, release);
  app = await createGameServer({ port: 0, accounts: fixture, worldDirectory: release });
  fixture.config.publicOrigin = app.url;
  const port = Number(new URL(app.url).port);
  browser = await launchTestBrowser({ channel: 'chromium' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.addInitScript(() => localStorage.setItem('su:render-quality:v1', 'economy'));
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(app.url + '/?diagnostics=1');
  await page.locator('#telegram-login').click();
  // Login returns to '/', so request diagnostics explicitly before joining.
  await page.locator('#profile-form').waitFor({ state: 'visible' });
  await page.goto(app.url + '/?diagnostics=1');
  await page.locator('#join:not([disabled])').click();
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__.snapshot().connection === 'playing',
  );
  const originalIds = await page.evaluate(() =>
    (window as any).__SU_DEBUG__
      .snapshot()
      .items.map((i: any) => i.entityId)
      .sort(),
  );
  for (let count = 1; count <= 3; count++) {
    await page.waitForFunction(() => {
      const prompt = document.querySelector<HTMLButtonElement>(
        '.su-ctx[aria-keyshortcuts="Z"]:not([hidden])',
      );
      const state = (window as any).__SU_DEBUG__.snapshot();
      return (
        prompt &&
        !state.itemPending &&
        !state.storagePaused &&
        state.items.some((item: any) => item.entityId === prompt.dataset.interactionId)
      );
    });
    await page.keyboard.press('z');
    await page.waitForFunction((expected) => {
      const state = (window as any).__SU_DEBUG__.snapshot();
      return (
        state.inventory.slots.flatMap((s: any) => s.items).length === expected &&
        state.items.length === 3 - expected
      );
    }, count);
    await page.waitForFunction(
      () => (window as any).__SU_DEBUG__.snapshot().storagePaused === false,
    );
  }
  assert.equal(app.room.state.items.size, 0);
  await page.keyboard.press('x');
  assert.equal(await page.locator('.inventory-choice:focus').count(), 1);
  // One tile per item type: three crates are one tile with a count, and the dock shows the total.
  assert.equal(await page.locator('.inventory-choice').count(), 1);
  assert.equal(
    await page.locator('.inventory-choice').getAttribute('aria-label'),
    'Деревянный ящик, 3 шт.',
  );
  assert.equal(await page.locator('#inventory-count').textContent(), '3');
  const beforeReturn = await page.evaluate(() => {
    const state = (window as any).__SU_DEBUG__.snapshot();
    return { revision: state.authoritative.revision, inventory: state.inventory };
  });
  // Help replaces the backpack; returning to spawn must preserve all its contents.
  await page.keyboard.press('h');
  assert.equal(await page.locator('#help-panel').isVisible(), true);
  assert.equal(await page.locator('#inventory-panel').isHidden(), true);
  assert.equal(await page.locator('#inventory-toggle').getAttribute('aria-expanded'), 'false');
  await page.locator('#respawn').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction((revision) => {
    const state = (window as any).__SU_DEBUG__.snapshot();
    return state.connection === 'playing' && state.authoritative.revision > revision;
  }, beforeReturn.revision);
  assert.equal(await page.locator('#inventory-panel').isHidden(), true);
  await page.keyboard.press('x');
  await page.locator('#inventory-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#help-panel').isHidden(), true);
  assert.deepEqual(
    await page.evaluate(() => (window as any).__SU_DEBUG__.snapshot().inventory),
    beforeReturn.inventory,
    'respawn and switching panels preserve the exact inventory',
  );
  assert.equal(
    await page.locator('.inventory-choice').getAttribute('aria-label'),
    'Деревянный ящик, 3 шт.',
  );
  assert.equal(await page.locator('#inventory-count').textContent(), '3');
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/items-inventory.png' });
  await page.keyboard.press('Escape');
  const chosenId = await page.evaluate(
    () => (window as any).__SU_DEBUG__.snapshot().inventory.slots[0].items[0].itemId,
  );
  const controls = () =>
    page.evaluate(() => ({
      position: (window as any).__SU_DEBUG__.snapshot().authoritative.position,
      camera: (window as any).__SU_DEBUG__.report().rendering.camera.azimuth,
    }));
  const distance = (a: { x: number; z: number }, b: { x: number; z: number }) =>
    Math.hypot(a.x - b.x, a.z - b.z);
  // A key held before placement must not resume movement when placement ends.
  await page.keyboard.down('ArrowUp');
  await page.locator('#inventory-toggle').click();
  await page.locator('.inventory-choice').first().click();
  assert.equal(await page.locator('#inventory-panel').isVisible(), false);
  assert.equal(await page.locator('#item-placement button').count(), 2);
  await page.waitForTimeout(200);
  const beforeCancel = await controls();
  await page.keyboard.down('d');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Shift');
  await page.waitForTimeout(250);
  assert.ok(distance((await controls()).position, beforeCancel.position) < 0.03);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#item-placement').isVisible(), false);
  assert.equal(await page.locator('#controls-title').textContent(), 'Свободное движение');
  await page.waitForTimeout(250);
  assert.ok(distance((await controls()).position, beforeCancel.position) < 0.03);
  await page.keyboard.up('ArrowUp');
  await page.keyboard.up('d');
  await rotateCamera(page, 0.39);
  assert.ok(Math.abs((await controls()).camera - beforeCancel.camera - 0.39) < 0.01);
  await rotateCamera(page, -0.39);

  await page.keyboard.press('x');
  // Number keys pick a tile in the open backpack.
  await page.keyboard.press('1');
  await page.locator('#item-placement').waitFor({ state: 'visible' });
  const beforeRotation = await controls();
  await rotateCamera(page, 0.5);
  assert.ok(Math.abs((await controls()).camera - beforeRotation.camera) < 0.001);
  // Opposite pairs cancel, then S/D/E apply +15 degrees around each of the three axes.
  for (const key of ['w', 's', 'a', 'd', 'q', 'e', 's', 'd', 'e']) await page.keyboard.press(key);
  await page.waitForTimeout(300);
  const afterRotation = await controls();
  assert.ok(distance(afterRotation.position, beforeRotation.position) < 0.03);
  assert.ok(Math.abs(afterRotation.camera - beforeRotation.camera) < 0.001);
  const confirm = await aimForPlacement(page);
  await page.screenshot({ path: 'output/playwright/items-placement.png' });
  await confirm.click();
  await page.waitForFunction(() => (window as any).__SU_DEBUG__.snapshot().items.length === 1);
  assert.equal(app.room.state.items.values().next().value!.entityId, chosenId);
  // Inspect the accepted command before gravity/contact can rotate the live body.
  const placement = await fixture.pool.query(
    `SELECT request->'action'->'pose'->'rotation' AS rotation, result
     FROM item_operations
     WHERE request->'action'->>'kind'='place' AND request->'action'->>'itemId'=$1
     ORDER BY created_at DESC LIMIT 1`,
    [chosenId],
  );
  assert.equal(placement.rowCount, 1);
  assert.equal(placement.rows[0].result.ok, true);
  const rotation = placement.rows[0].rotation;
  const sin = Math.sin(Math.PI / 24),
    cos = Math.cos(Math.PI / 24);
  const expectedRotation = {
    x: sin * cos * (cos - sin),
    y: sin * cos * (cos + sin),
    z: sin * cos * (cos - sin),
    w: cos ** 3 + sin ** 3,
  };
  for (const key of ['x', 'y', 'z', 'w'] as const)
    assert.ok(
      Math.abs(rotation[key] - expectedRotation[key]) < 0.000001,
      `${key}: all six keys rotate the object by the expected 15-degree steps`,
    );
  await page.waitForFunction(
    () => (document.querySelector('#item-placement') as HTMLElement).hidden,
  );
  assert.equal(await page.locator('#controls-title').textContent(), 'Свободное движение');
  await rotateCamera(page, 0.39);
  assert.ok(Math.abs((await controls()).camera - beforeRotation.camera - 0.39) < 0.01);
  await rotateCamera(page, -0.39);
  await page.getByRole('button', { name: 'Подобрать · Z', exact: true }).click();
  await page.waitForFunction(
    () =>
      (window as any).__SU_DEBUG__.snapshot().items.length === 0 &&
      (window as any).__SU_DEBUG__.snapshot().inventory.slots[0].items.length === 3,
  );
  await hudClick(page, '#leave');
  await app.close();
  app = await createGameServer({ port, accounts: fixture, worldDirectory: release });
  fixture.config.publicOrigin = app.url;
  assert.equal(app.room.state.items.size, 0, 'restart does not repeat the three seeds');
  await page.goto(app.url + '/?diagnostics=1');
  await page.locator('#join:not([disabled])').click();
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__.snapshot().inventory.slots[0]?.items.length === 3,
  );
  const restored = await page.evaluate(() =>
    (window as any).__SU_DEBUG__
      .snapshot()
      .inventory.slots.flatMap((s: any) => s.items.map((i: any) => i.itemId))
      .sort(),
  );
  assert.deepEqual(restored, originalIds);
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__.snapshot().connection === 'playing',
  );
  await page.keyboard.press('x');
  await page.locator('#inventory-panel').waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'output/playwright/items-inventory-small.png' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await hudClick(page, '#leave');
  await page.close();

  const groupCount = 105;
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 800, height: 600 },
  ]) {
    const dense = await browser.newPage({ viewport });
    dense.on('pageerror', (error) => errors.push(error.message));
    await dense.addInitScript(() => localStorage.setItem('su:render-quality:v1', 'economy'));
    const { result } = await loginAccount(app.url, `inventory-focus-${viewport.width}`);
    const [, token] = responseCookie(result, 'su_session').split('=');
    const account = await fixture.store.authenticate(token);
    assert.ok(account);
    await seedInventoryGroups(fixture.pool, account.accountId, groupCount);
    await dense.context().addCookies([{ name: 'su_session', value: token, url: app.url }]);
    await dense.goto(app.url + '/?diagnostics=1');
    await dense.locator('#join:not([disabled])').click();
    await dense.waitForFunction(() => {
      const state = (window as any).__SU_DEBUG__.snapshot();
      return state.connection === 'playing' && !state.storagePaused;
    });

    await dense.keyboard.press('x');
    const tiles = dense.locator('#inventory-panel .tiles');
    const choices = tiles.locator('.inventory-choice');
    const first = choices.first();
    const last = choices.last();
    await last.waitFor({ state: 'visible' });
    assert.equal(await choices.count(), groupCount);
    const firstGroup = (await first.getAttribute('data-group'))!;
    const lastGroup = (await last.getAttribute('data-group'))!;
    const scrollTop = () => tiles.evaluate((element) => element.scrollTop);
    await focusedTileIsVisible(dense, firstGroup);
    for (let index = 0; index < 9; index++)
      assert.equal(await choices.nth(index).getAttribute('aria-keyshortcuts'), String(index + 1));

    // Scrolling alone should not change the default focus on reopen.
    await tiles.hover();
    await dense.mouse.wheel(0, 4000);
    await dense.waitForFunction(
      () => document.querySelector('#inventory-panel .tiles')!.scrollTop > 0,
    );
    await dense.keyboard.press('Escape');
    assert.equal(await dense.locator('#world:focus').count(), 1);
    await dense.keyboard.press('x');
    await focusedTileIsVisible(dense, firstGroup);
    assert.equal(await scrollTop(), 0);

    for (const [index, key] of (
      await choices.evaluateAll((elements) =>
        elements.map((tile) => (tile as HTMLElement).dataset.group),
      )
    ).entries()) {
      if (index === 0) continue;
      await dense.keyboard.press('Tab');
      assert.equal(
        await choices.evaluateAll((elements) =>
          elements.findIndex((tile) => tile === document.activeElement),
        ),
        index,
        `Tab order at ${viewport.width}×${viewport.height}: ${key}`,
      );
    }
    await focusedTileIsVisible(dense, lastGroup);
    await dense.keyboard.press('Enter');
    await dense.locator('#item-placement').waitFor({ state: 'visible' });
    await dense.keyboard.press('Escape');
    await dense.keyboard.press('x');
    await focusedTileIsVisible(dense, lastGroup);
    assert.ok((await scrollTop()) > 0);
    await dense.screenshot({ path: `output/playwright/items-focus-${viewport.width}.png` });

    await dense.keyboard.press('1');
    await dense.locator('#item-placement').waitFor({ state: 'visible' });
    assert.equal(
      await dense.locator('#item-placement b').textContent(),
      await first.getAttribute('title'),
      '1 selects the first type in DOM order while scrolled to the last group',
    );
    await dense.keyboard.press('Escape');
    await dense.keyboard.press('x');
    await last.click();
    await (await aimForPlacement(dense)).click();
    await dense.waitForFunction((expected) => {
      const state = (window as any).__SU_DEBUG__.snapshot();
      return (
        state.inventory.slots.length === expected && !state.itemPending && !state.storagePaused
      );
    }, groupCount - 1);
    await dense.keyboard.press('x');
    assert.equal(await choices.count(), groupCount - 1);
    await focusedTileIsVisible(dense, firstGroup);
    assert.equal(await scrollTop(), 0);
    await hudClick(dense, '#leave');
    await dense.close();
    console.log(
      `Backpack focus passed: ${groupCount} groups at ${viewport.width}×${viewport.height}.`,
    );
  }
  assert.deepEqual(errors, []);
  await writeFile(
    'output/playwright/items.json',
    JSON.stringify(
      {
        date: new Date().toISOString(),
        result: 'passed',
        browser: browser.version(),
        checks: [
          'signed local OIDC login',
          'three pickups',
          'empty-world prediction',
          'grouped item tiles and total count',
          'help closes the backpack; respawn and reopening preserve the exact inventory',
          'rotated preview',
          'WASDQE rotate all three axes in 15-degree steps without moving the player or camera',
          'held movement keys cleared and normal controls restored after cancellation and placement',
          'placement of same ID',
          'pickup again',
          'restart',
          'private inventory restore',
          '390px layout',
          '105 groups at 1280×720 and 800×600: Tab, Enter, Escape, X, wheel scrolling, hotkeys and focus after placing the last group',
        ],
        browserErrors: errors,
      },
      null,
      2,
    ) + '\n',
  );
  console.log('Items browser journey passed. Artifacts: output/playwright/items*.');
} catch (error) {
  for (const context of browser?.contexts() ?? [])
    for (const page of context.pages()) {
      console.error(
        'ITEM_TEST_DIAGNOSTICS',
        JSON.stringify(
          await page
            .evaluate(() => ({
              snapshot: (window as any).__SU_DEBUG__?.snapshot(),
              panel: document.querySelector('.inventory-panel')?.outerHTML,
              backpackFocus: {
                group: (document.activeElement as HTMLElement | null)?.dataset.group,
                tile: document.activeElement?.getBoundingClientRect().toJSON(),
                viewport: document
                  .querySelector('#inventory-panel .tiles')
                  ?.getBoundingClientRect()
                  .toJSON(),
                scrollTop: document.querySelector('#inventory-panel .tiles')?.scrollTop,
              },
              notice: document.querySelector('#notice')?.textContent,
            }))
            .catch(() => null),
        ),
      );
    }
  throw error;
} finally {
  await browser?.close();
  await app?.close();
  await fixture.close();
  await rm(temporary, { recursive: true, force: true });
}
