import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { inChrome } from './chrome.js';

const dir = 'packages/traffic/screens';
await mkdir(dir, { recursive: true });
await inChrome(async (page, url) => {
  await page.goto(url);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.tick').length === 2 &&
      [...document.querySelectorAll('.tick')].every(
        (e) => Number(e.textContent.split(' ')[1]) > 300,
      ),
  );
  await page.screenshot({ path: dir + '/crossing.png' });
  await button('Поставить препятствие').click();
  await button('Убрать препятствие').waitFor();
  await page.waitForFunction(
    () => Number(document.querySelector('.tick')!.textContent.split(' ')[1]) > 1200,
    undefined,
    { timeout: 45000 },
  );
  await page.screenshot({ path: dir + '/queue.png' });
  await button('Убрать препятствие').click();
  await button('К поезду').click();
  await button('Пауза').click();
  await page.screenshot({ path: dir + '/rail.png' });
  await button('Продолжить').click();
  await button('Перекрёсток').click();
  await page.getByLabel('Задержка клиента Б в мс').press('Home');
  await page.getByLabel('Участники', { exact: false }).first().press('ArrowLeft');
  await page.waitForFunction(() => document.querySelector('output')!.value === '490');
  await button('Сначала').click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.tick')].every((e) => Number(e.textContent.split(' ')[1]) > 60),
  );
  for (const width of [1920, 1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1080 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'layout at ' + width,
    );
  }
});
