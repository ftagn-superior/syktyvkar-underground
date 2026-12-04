import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { STATIC_PLACEMENT_ASSET_ID, type Vec3 } from '../../packages/contracts/src/index.js';
import type { LayoutEditTrace } from '../../apps/client/src/diagnostics/layout-profile.js';
import { openChat } from './hud.js';

export async function beginEdit(page: Page, kind: 'place' | 'remove') {
  await page.bringToFront();
  await openChat(page);
  await page.locator('#chat-input').fill(kind === 'place' ? '/motherlode' : '/vilievna');
  await page.locator('#chat-send:not([disabled])').click();
  if (kind === 'place') {
    await page.locator(`#placement-catalog [data-asset-id="${STATIC_PLACEMENT_ASSET_ID}"]`).click();
    await page.locator('#placement-catalog-place:not([disabled])').click();
    await page.waitForFunction(() => (window as any).__SU_DEBUG__.placement().hasGhost);
  } else await page.locator('#static-removal').waitFor({ state: 'visible' });
  if ((page.viewportSize()?.height ?? Infinity) <= 300) {
    // At city profile resolution a preceding result toast reflows the editor over the target.
    await page.locator('#notice').waitFor({ state: 'hidden' });
    const panel = page.locator(kind === 'place' ? '#static-placement' : '#static-removal');
    await panel.evaluate((el) =>
      Promise.all(el.getAnimations().map((a) => a.finished)).then(() => {}),
    );
  }
}
export function project(page: Page, position: Vec3) {
  return page.evaluate((position: Vec3) => {
    const canvas = document.getElementById('world')!;
    const p = (window as any).__SU_DEBUG__.project(position);
    const rect = canvas.getBoundingClientRect();
    const x = p.x + rect.left,
      y = p.y + rect.top;
    const hit = document.elementFromPoint(x, y);
    return {
      x,
      y,
      visible: Boolean(p.visible),
      exposed: hit === canvas,
      hit: hit?.id || hit?.className,
    };
  }, position);
}
export async function aimPlacement(page: Page, target: Vec3) {
  const point = await project(page, target);
  if (!point.visible || !point.exposed) return false;
  await page.mouse.move(point.x, point.y);
  return page
    .waitForFunction(
      (target) => {
        const pose = (window as any).__SU_DEBUG__.placement().pose;
        return (
          pose &&
          Math.hypot(pose.position.x - target.x, pose.position.z - target.z) < 0.5 &&
          !document.querySelector<HTMLButtonElement>('#static-placement-confirm')?.disabled
        );
      },
      target,
      { timeout: 1250 },
    )
    .then(
      () => true,
      () => false,
    );
}
export async function selectRemoval(page: Page, entityId: string, position: Vec3) {
  const attempts = [];
  for (const height of [0.35, 0.6, 0.15, 0.8]) {
    const point = await project(page, { ...position, y: position.y + height });
    attempts.push({ height, point });
    if (!point.visible || !point.exposed) continue;
    await page.mouse.move(point.x, point.y);
    const hovered = await page
      .waitForFunction((id) => (window as any).__SU_DEBUG__.removal().hovered === id, entityId, {
        timeout: 1250,
      })
      .then(
        () => true,
        () => false,
      );
    if (!hovered) {
      attempts.push(await page.evaluate(() => (window as any).__SU_DEBUG__.removal()));
      continue;
    }
    await page.mouse.click(point.x, point.y);
    await page.waitForFunction(
      (id) => (window as any).__SU_DEBUG__.removal().selected === id,
      entityId,
    );
    return;
  }
  throw new Error(
    `The author could not select the placed bench ${entityId}: ${JSON.stringify(attempts)}`,
  );
}
export async function confirmEdit(page: Page, kind: 'place' | 'remove', revision: number) {
  const control = kind === 'place' ? '#static-placement-confirm' : '#static-removal-confirm';
  // A native keyboard activation retains the pointer ray used to choose the world position.
  await page.locator(control + ':not([disabled])').press('Space');
  const submitted = await page.waitForFunction((revision) => {
    const traces: LayoutEditTrace[] = (window as any).__SU_DEBUG__.layoutEdits();
    return traces.reverse().find((t) => t.request && t.revision === revision && t.result);
  }, revision);
  const trace = await submitted.jsonValue();
  assert.ok(trace?.result?.ok, `${kind} rejected: ${JSON.stringify(trace?.result)}`);
  return { request: trace.request!, result: trace.result, sentAt: trace.sentAt! };
}
export async function readBrowserTrace(
  page: Page,
  operationId: string,
  revision: number,
  place: boolean,
  author: boolean,
) {
  const handle = await page.waitForFunction(
    ({ operationId, revision, author }) => {
      const debug = (window as any).__SU_DEBUG__;
      const t: LayoutEditTrace | undefined = debug
        .layoutEdits()
        .find((t: LayoutEditTrace) => t.operationId === operationId && t.revision === revision);
      return t?.firstFrameAt && t.readyAt && (!author || t.controlsAt) && t;
    },
    { operationId, revision, author },
    { polling: 100 },
  );
  const trace = await handle.jsonValue();
  assert.ok(trace);
  assert.equal(
    trace.firstFrameTargetVisible,
    place,
    'Expected committed near geometry on the first rendered frame',
  );
  return trace;
}
export async function readRenderedFrames(page: Page, end: number) {
  await page.waitForFunction(
    (end) => (window as any).__SU_DEBUG__.lastLayoutFrameAt() >= end,
    end,
    { polling: 100 },
  );
  return page.evaluate((): number[] => (window as any).__SU_DEBUG__.layoutFrames());
}
