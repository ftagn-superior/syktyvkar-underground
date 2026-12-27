import { chromium } from 'playwright';
import { cpus, platform, release } from 'node:os';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { serve } from './server.mjs';

function adapter() {
  try {
    const id = (key) =>
      readFileSync('/sys/class/drm/card0/device/' + key, 'utf8')
        .trim()
        .slice(2);
    const pci = id('vendor') + ':' + id('device');
    return (pci === '1af4:1050' ? 'Virtio GPU ' : '') + 'PCI ' + pci;
  } catch {
    return 'см. строку WebGL';
  }
}
const file = (path) => join(import.meta.dirname, path);
const viewport = { width: 1920, height: 1080 };
const order = ['empty', 'detail', 'lod', 'lod', 'detail', 'empty'];
const repeats = 3,
  warmup = 1,
  samples = 5;
const software = /swiftshader|llvmpipe|softpipe|software|basic render/i;

// Thread ticks exclude time off CPU, including waits for the software
// driver. Wall duration of the identical JS range is kept separately.
// Raster completion, screenshots, DOM counters and CDP are outside it.
async function series(page, cdp, count, rate, repeat, hardware) {
  const marks = [];
  function trace({ value }) {
    for (const e of value) if (e.name.startsWith('lod:')) marks.push(e);
  }
  cdp.on('Tracing.dataCollected', trace);
  await cdp.send('Tracing.start', {
    categories: 'blink.user_timing',
    transferMode: 'ReportEvents',
  });
  const blocks = [];
  for (const [index, mode] of order.entries()) {
    const frames = await page.evaluate(
      async ({ count, mode, index, warmup, samples, hardware }) => {
        const { draw, gl } = window.stand;
        const next = () => new Promise(requestAnimationFrame);
        const pixel = new Uint8Array(4);
        const timer = hardware && gl.getExtension('EXT_disjoint_timer_query_webgl2');
        const data = [];
        for (let j = -warmup; j < samples; j++) {
          await next();
          const distance = 0.08 * j;
          const n = mode === 'empty' ? 0 : count;
          const tag = 'lod:' + index + ':' + j;
          const query = timer && gl.createQuery();
          if (query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
          performance.mark(tag + ':begin');
          const stats = draw(n, mode, 50, distance);
          performance.mark(tag + ':end');
          if (query) gl.endQuery(timer.TIME_ELAPSED_EXT);
          // Drain before the next submission. Never time the readback itself.
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('Сбой WebGL');
          if (query) {
            for (let k = 0; k < 60 && !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE); k++)
              await next();
            if (
              !gl.getParameter(timer.GPU_DISJOINT_EXT) &&
              gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)
            )
              stats.gpuNs = gl.getQueryParameter(query, gl.QUERY_RESULT);
            gl.deleteQuery(query);
          }
          if (j >= 0) data.push(stats);
        }
        return data;
      },
      { count, mode, index, warmup, samples, hardware },
    );
    blocks.push({ mode, frames });
  }
  const done = once(cdp, 'Tracing.tracingComplete');
  await cdp.send('Tracing.end');
  await done;
  cdp.off('Tracing.dataCollected', trace);
  const events = new Map(marks.map((e) => [e.name, e]));
  for (const [i, { mode, frames }] of blocks.entries()) {
    for (const [j, row] of frames.entries()) {
      const tag = 'lod:' + i + ':' + j;
      const start = events.get(tag + ':begin'),
        end = events.get(tag + ':end');
      assert.ok(
        start && end && start.tid === end.tid && start.pid === end.pid,
        'Не найдены парные метки потока',
      );
      row.threadUs = end.tts - start.tts;
      row.submitUs = end.ts - start.ts;
      assert.ok(row.threadUs >= 0 && row.submitUs > 0);
      assert.equal(
        row.counts.reduce((a, b) => a + b),
        mode === 'empty' ? 0 : count,
      );
      assert.equal(row.draws, row.counts.filter(Boolean).length);
      assert.equal(row.draws, { empty: 0, detail: 1, lod: 3 }[mode]);
    }
  }
  return { count, rate, repeat, blocks };
}

async function capture(page) {
  const captures = [];
  for (const [name, zoom] of [
    ['near', 0],
    ['mixed', 50],
    ['far', 100],
  ]) {
    const info = await page.evaluate(
      (zoom) => window.stand.change({ zoom, count: 500, mode: 'lod', travel: 0 }),
      zoom,
    );
    assert.equal(
      info.counts.reduce((a, b) => a + b),
      500,
    );
    await page.screenshot({ path: file('screens/500-' + name + '.png') });
    captures.push({ name, zoom, ...info });
  }
  return captures;
}

async function run(browser, url) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const cdp = await page.context().newCDPSession(page);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(url + '?controlled');
  await page.waitForFunction(() => window.stand || !document.querySelector('p').hidden);
  const info = await page.evaluate(() => {
    if (!window.stand) throw new Error(document.querySelector('p').textContent);
    const { gl } = window.stand,
      ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      viewport: { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight },
      dpr: devicePixelRatio,
      antialias: gl.getContextAttributes().antialias,
    };
  });
  assert.deepEqual(info.viewport, viewport);
  assert.equal(info.dpr, 1);
  const hardware = !software.test(info.renderer);
  const context = {
    ...info,
    cpu: cpus()[0].model,
    logicalCPUs: cpus().length,
    system: platform() + ' ' + release(),
    chrome: browser.version(),
    graphics: hardware ? 'hardware or unknown' : 'software',
    modelSHA256: createHash('sha256')
      .update(readFileSync(file('output/saloon.glb')))
      .digest('hex'),
  };
  console.log(context);
  const captures = await capture(page);
  const runs = [];
  const settings = { context, order, repeats, warmup, samples, zoom: 50, captures };
  if (process.argv.includes('--resume')) {
    const { runs: previous, ...prior } = JSON.parse(
      readFileSync(file('output/bench-progress.json')),
    );
    assert.deepEqual(prior, settings, 'Изменились условия замера');
    // Keep only completed groups. A fresh browser restarts all three
    // repeats of any interrupted condition (count × throttle).
    for (const group of Map.groupBy(previous, (r) => r.rate + '/' + r.count).values()) {
      if (group.length === repeats) runs.push(...group);
    }
  }
  const result = { ...settings, runs };
  const resumedAfter = runs.length;
  for (const rate of [1, 4]) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    for (const count of [10, 100, 500]) {
      if (runs.some((r) => r.rate === rate && r.count === count)) continue;
      for (let repeat = 1; repeat <= repeats; repeat++) {
        const row = await series(page, cdp, count, rate, repeat, hardware);
        runs.push(row);
        console.log(
          '×' + rate,
          count,
          repeat,
          row.blocks.map((b) => b.frames[0].threadUs),
        );
        writeFileSync(file('output/bench-progress.json'), JSON.stringify(result));
      }
    }
  }
  assert.deepEqual(errors, []);
  result.context.adapter = adapter();
  if (resumedAfter) result.resumedAfter = resumedAfter;
  writeFileSync(file('results/bench.json'), JSON.stringify(result, null, 2) + '\n');
}

mkdirSync(file('screens'), { recursive: true });
mkdirSync(file('results'), { recursive: true });
const server = await serve();
try {
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--enable-unsafe-swiftshader'],
  });
  try {
    await run(browser, server.url);
  } finally {
    await browser.close();
  }
} finally {
  server.close();
}
