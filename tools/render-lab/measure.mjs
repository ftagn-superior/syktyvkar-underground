import { strict as assert } from 'node:assert';
import { cpus, platform, release } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { usingChrome, workerHeap } from './chrome.mjs';

const modes = ['0', 'A', 'B', 'C'];
// Project onto any two methods and the sequence is ABBA.
const order = [...modes, ...modes.toReversed()];
const routes = ['run', 'zoom3', 'zoom30', 'turn', 'houses'];
const output = 'tools/render-lab/results';
const seconds = 30,
  repeats = 3,
  warmup = 3;
await mkdir(output, { recursive: true });

async function pair({ browser, newTab, viewport }, route, rate) {
  const tabs = {};
  const started = new Date().toISOString();
  console.log(started, route, rate);
  try {
    for (const mode of modes) {
      const tab = (tabs[mode] = await newTab(mode, route, rate));
      assert.equal(tab.info.mapVersion, tabs['0'].info.mapVersion);
      assert.equal(tab.info.renderer, tabs['0'].info.renderer);
      for (let i = 0; i < warmup; i++) await tab.step(0);
      console.log(mode, Math.round(tab.info.fullMs), 'ms to first picture');
    }
    const runs = [];
    for (let repeat = 0; repeat < repeats; repeat++) {
      const frames = [];
      // One clock and one chosen camera keyframe for all eight draws. Slow
      // software rasterization can skip poses, but never a house transition.
      const start = performance.now();
      let index = 0;
      for (;;) {
        const samples = [];
        for (const mode of order) samples.push(await tabs[mode].step(index));
        for (const [a, b] of [
          [1, 2],
          [1, 3],
          [6, 5],
          [6, 4],
        ]) {
          for (const k of ['loaded', 'refreshed', 'calls', 'triangles'])
            assert.equal(
              samples[a][k],
              samples[b][k],
              route + ' ' + index + ' ' + k + ' ' + order[a] + ' vs ' + order[b],
            );
        }
        frames.push(samples);
        if (index === seconds * 60) break;
        const next = Math.max(index + 1, Math.round((performance.now() - start) * 0.06));
        index = Math.min(next, (Math.floor(index / 600) + 1) * 600, seconds * 60);
      }
      const heap = {};
      for (const mode of modes) heap[mode] = await tabs[mode].session.send('Runtime.getHeapUsage');
      heap.worker = await workerHeap(browser);
      console.log(new Date().toISOString(), route, rate, repeat + 1, frames.length, 'paired poses');
      runs.push({ frames, heap });
    }
    const result = {
      started,
      route,
      rate,
      order,
      repeats,
      seconds,
      warmup,
      host: {
        cpu: cpus()[0].model,
        logical: cpus().length,
        os: platform() + ' ' + release(),
        chrome: browser.version(),
        viewport,
        dpr: 1,
      },
      tabs: Object.fromEntries(modes.map((m) => [m, tabs[m].info])),
      runs,
    };
    await writeFile(
      output + '/' + route + '-x' + rate + '.json',
      JSON.stringify(result, null, 1) + '\n',
    );
  } finally {
    for (const t of Object.values(tabs)) await t.page.close();
  }
}
const selected = process.argv.slice(2);
const pairs = routes.flatMap((route) => [1, 4].map((rate) => ({ route, rate })));
const jobs = selected.length
  ? selected.map((key) => {
      const job = pairs.find((p) => p.route + '-x' + p.rate === key);
      assert(job, 'Unknown route/rate ' + key);
      return job;
    })
  : pairs;
await usingChrome(async (chrome) => {
  for (const { route, rate } of jobs) await pair(chrome, route, rate);
});
