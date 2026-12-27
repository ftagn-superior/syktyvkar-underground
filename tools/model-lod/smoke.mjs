import { chromium } from 'playwright';
import { serve } from './server.mjs';
import assert from 'node:assert/strict';
const server = await serve();
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });
  const issues = [];
  page.on('pageerror', (err) => issues.push(err.message));
  await page.goto(server.url);
  await page.locator('#pause').filter({ hasText: 'Движение' }).waitFor();
  const click = async (name) => page.getByRole('button', { name, exact: true }).click();
  const stats = async () =>
    (await page.locator('strong').allTextContents()).map((s) => Number(s.replace(/\s/g, '')));
  for (const count of [500, 100, 10]) {
    await click(String(count));
    const row = await stats();
    assert.equal(
      row.slice(0, 3).reduce((a, b) => a + b),
      count,
    );
    assert.equal(row[4], 3);
    console.log('mixed', count, row);
  }
  await click('Только подробные');
  assert.deepEqual(await stats(), [10, 0, 0, 87000, 1]);
  await click('По размеру');
  await click('Вдали');
  assert.deepEqual(await stats(), [0, 0, 10, 2900, 1]);
  await click('Вблизи');
  assert.equal((await stats())[4], 3);
  await click('Движение');
  await page.waitForFunction(() => document.querySelector('#pause').textContent === 'Пауза');
  await click('Пауза');
  await page.setViewportSize({ width: 390, height: 844 });
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  console.log('viewport 390, document width', width);
  assert.equal(width, 390);
  assert.deepEqual(issues, []);
  console.log('Обычный режим, кнопки, смена уровня по расстоянию и пауза работают.');
} finally {
  await browser.close();
  server.close();
}
