import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { inChrome, warm } from './browser.mjs';

const directory = new URL('./results/', import.meta.url);
await mkdir(directory, { recursive: true });
const pairs = [
  [0, 50],
  [0, 100],
  [0, 300],
  [100, 300],
  [0, 1000],
  [0, 'avatars'],
];
const frames = 10,
  discard = 2;
const cpu = cpus()[0].model;
const round = (n) => +n.toFixed(3);

// Each timed interval is synchronous JS on the renderer main thread, including
// driver calls. No Playwright round trip, rAF wait, readback or screenshot inside.
async function block(page, mode, repeat) {
  return page.evaluate(
    async ({ mode, repeat, frames, discard }) => {
      const lab = window.lab;
      lab.setMode(mode);
      const workMs = [],
        visible = [];
      for (let i = 0; i < discard + frames; i++) {
        await new Promise(requestAnimationFrame);
        const time = repeat * 0.25 + i / 60;
        const start = performance.now();
        lab.frame(time);
        const work = performance.now() - start;
        if (i >= discard) {
          workMs.push(+work.toFixed(3));
          if (mode !== 'avatars') visible.push(lab.stats().visible);
        }
      }
      return { mode, workMs, visible };
    },
    { mode, repeat, frames, discard },
  );
}

async function memory(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize, backingStorageSize } = await cdp.send('Runtime.getHeapUsage');
  return { usedSize, backingStorageSize };
}

await inChrome(async (page, { renderer, chrome }) => {
  const cdp = await page.context().newCDPSession(page);
  for (const rate of [4, 1]) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    const result = { cpu, chrome, renderer, rate, frames, discard, pairs, visits: [] };
    for (let repeat = 0; repeat < 3; repeat++) {
      await page.reload({ waitUntil: 'load', timeout: 120000 });
      const visit = await page.evaluate(async () => {
        const lab = window.lab;
        lab.setMode(300);
        let draws = 0;
        do {
          if (++draws > 100) throw Error('Scene not ready');
          await new Promise(requestAnimationFrame);
          lab.frame(0);
        } while (!lab.scene.isReady());
        await new Promise(requestAnimationFrame);
        lab.frame(0);
        return {
          setupMs: lab.setupMs,
          readyMs: performance.now(),
          draws,
          viewport: [lab.engine.getRenderWidth(), lab.engine.getRenderHeight(), devicePixelRatio],
          isolated: crossOriginIsolated,
          measurements: [],
          memoryBytes: {},
        };
      });
      assert.deepEqual(visit.viewport, [1920, 1080, 1]);
      assert.ok(visit.isolated);
      visit.readyMs = round(visit.readyMs);
      visit.setupMs = round(visit.setupMs);
      result.visits.push(visit);
      await warm(page, 12);
      for (const [a, b] of pairs) {
        const abba = [];
        for (const [index, mode] of [a, b, b, a].entries()) {
          if (b === 'avatars' && index === 1) {
            visit.avatarSetupMs = round(
              await page.evaluate(async () => {
                const start = performance.now();
                await window.lab.loadAvatars();
                return performance.now() - start;
              }),
            );
            await warm(page, 5);
          }
          if (b === 'avatars' && index === 3) {
            await page.evaluate(() => window.lab.unloadAvatars());
          }
          abba.push(await block(page, mode, repeat));
        }
        // Keep explicit collections outside each complete ABBA sequence.
        if (b !== 'avatars' && !visit.memoryBytes[b]) {
          if (!visit.memoryBytes[0]) visit.memoryBytes[0] = await memory(cdp);
          await page.evaluate((n) => window.lab.setMode(n), b);
          await warm(page, 2);
          visit.memoryBytes[b] = await memory(cdp);
        } else if (b === 'avatars') {
          await page.evaluate(() => window.lab.loadAvatars());
          await warm(page, 2);
          visit.memoryBytes[b] = await memory(cdp);
          await page.evaluate(() => window.lab.unloadAvatars());
        }
        visit.measurements.push(abba);
        const means = abba.map((s) => round(s.workMs.reduce((sum, n) => sum + n, 0) / frames));
        console.log('rate', rate, 'visit', repeat + 1, a, b, means);
        await writeFile(
          new URL(`cpu-${rate}.json`, directory),
          JSON.stringify(result, null, 2) + '\n',
        );
      }
    }
  }
}, 'bench');
