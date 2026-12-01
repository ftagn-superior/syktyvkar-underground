import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import type { Browser, BrowserContext } from 'playwright';
import type { createGameServer } from './game-server.js';

const latencyMs = 200;
const downloadBytesPerSecond = 2_500_000;

export async function sampleEncodingStartup(app: Awaited<ReturnType<typeof createGameServer>>) {
  const started = performance.now();
  const samples = [];
  // Use the same startup window for both revisions, then wait for the encoding
  // store before measuring the HTTP cache independently.
  do {
    const response = await fetch(app.url + '/api/diagnostics');
    assert.ok(response.ok);
    const { tick, cpu, eventLoop, worldEncodings } = await response.json();
    const elapsedMs = performance.now() - started;
    samples.push({ elapsedMs, tick, cycle: cpu.cycle, eventLoop, worldEncodings });
    if (elapsedMs >= 3000 && !worldEncodings?.working) return samples;
    await setTimeout(100);
  } while (performance.now() - started < 60_000);
  throw new Error('Encoding startup measurements did not settle');
}

export async function profileStreamingLoads(
  browser: Browser,
  url: string,
  options: {
    runs: number;
    viewport: { width: number; height: number };
    quality: string;
    netem: boolean;
  },
) {
  const runs = [];
  if (options.netem)
    execFileSync('tc', [
      'qdisc',
      'replace',
      'dev',
      'lo',
      'root',
      'netem',
      'delay',
      `${latencyMs / 2}ms`,
      'rate',
      `${(downloadBytesPerSecond * 8) / 1_000_000}mbit`,
    ]);
  try {
    for (let index = 0; index < options.runs; index++) {
      const context = await browser.newContext({ viewport: options.viewport });
      await context.addInitScript((quality) => {
        localStorage.setItem('su:render-quality:v1', quality);
        performance.setResourceTimingBufferSize(8192);
        const durations: number[] = [];
        (window as any).__suLoadingTasks = durations;
        const tasks = new PerformanceObserver((entries) => {
          for (const task of entries.getEntries()) durations.push(task.duration);
        });
        tasks.observe({ type: 'longtask', buffered: true });
      }, options.quality);
      try {
        runs.push(await profile(context, url, `cold-${index + 1}`, options.netem));
        if (index === options.runs - 1)
          runs.push(await profile(context, url, 'warm', options.netem));
      } finally {
        await context.close();
      }
    }
  } finally {
    if (options.netem) execFileSync('tc', ['qdisc', 'del', 'dev', 'lo', 'root']);
  }
  return {
    network: { mode: options.netem ? 'netem' : 'cdp', latencyMs, downloadBytesPerSecond },
    viewport: options.viewport,
    browser: browser.version(),
    runs,
  };
}

async function profile(context: BrowserContext, url: string, label: string, netem: boolean) {
  const page = await context.newPage();
  try {
    const session = await context.newCDPSession(page);
    const worldRequests = new Set<string>();
    const accept = new Map<string, string>();
    const actual = new Map<string, { status: number; encoding?: string }>();
    session.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.url.startsWith(url + '/worlds/')) worldRequests.add(requestId);
    });
    session.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
      const value = Object.entries(headers).find(
        ([name]) => name.toLowerCase() === 'accept-encoding',
      )?.[1];
      if (value) accept.set(requestId, String(value));
    });
    session.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode, headers }) => {
      const value = Object.entries(headers).find(
        ([name]) => name.toLowerCase() === 'content-encoding',
      )?.[1];
      actual.set(requestId, { status: statusCode, encoding: value && String(value) });
    });
    await session.send('Network.enable');
    if (!netem)
      await session.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: latencyMs,
        downloadThroughput: downloadBytesPerSecond,
        uploadThroughput: downloadBytesPerSecond,
      });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const navigation = await page.goto(url + '/?diagnostics=1', { waitUntil: 'domcontentloaded' });
    assert.ok(navigation?.ok(), `Preview navigation returned HTTP ${navigation?.status()}`);
    const readiness = await page
      .waitForFunction(
        () => {
          const report = (window as any).__SU_DEBUG__?.report();
          const drawing = report?.rendering?.streaming;
          const active = report?.streaming?.graphicsActive.length > 0;
          const visible = active && drawing && drawing.readyRadius >= drawing.drawRadius - 0.01;
          if (visible) (window as any).__suVisibleReady ??= performance.now();
          if (
            visible &&
            drawing.shownRadius >= drawing.drawRadius - 1 &&
            report.streaming.backgroundReady &&
            report.metrics.connection === 'ready'
          )
            return Number((window as any).__suVisibleReady);
          return false;
        },
        undefined,
        { polling: 100, timeout: 90_000 },
      )
      .catch(async (error) => {
        const state = await page.evaluate(() => {
          const report = (window as any).__SU_DEBUG__?.report();
          return {
            connection: report?.metrics?.connection,
            rendering: report?.rendering?.streaming,
            backgroundReady: report?.streaming?.backgroundReady,
            active: report?.streaming?.graphicsActive?.length,
            required: report?.streaming?.graphicsRequired?.length,
            notice: document.querySelector('#notice')?.textContent,
          };
        });
        throw new Error(
          `${label} did not reach preview readiness: ${JSON.stringify({ state, errors })}`,
          {
            cause: error,
          },
        );
      });
    const visibleReadyMs = await readiness.jsonValue();
    assert.equal(typeof visibleReadyMs, 'number');
    assert.deepEqual(errors, []);
    const performanceStats = await page.evaluate(() => {
      const loadingTasks: number[] = (window as any).__suLoadingTasks;
      const world = (
        performance.getEntriesByType('resource') as PerformanceResourceTiming[]
      ).filter((entry) => new URL(entry.name).pathname.startsWith('/worlds/'));
      return {
        cacheHits: world.filter((entry) => entry.transferSize === 0).length,
        encodedBodyBytes: world.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
        decodedBodyBytes: world.reduce((sum, entry) => sum + entry.decodedBodySize, 0),
        transferBytes: world.reduce((sum, entry) => sum + entry.transferSize, 0),
        worldRequests: world.length,
        longTasks: { count: loadingTasks.length, maxMs: Math.max(0, ...loadingTasks) },
      };
    });
    const acceptEncoding = new Set<string>();
    const contentEncoding: Record<string, number> = {};
    let notModified = 0;
    for (const request of worldRequests) {
      const accepted = accept.get(request);
      if (accepted) acceptEncoding.add(accepted);
      const response = actual.get(request);
      if (!response) continue;
      if (response.status === 304) notModified++;
      const coding = response.encoding ?? 'identity';
      contentEncoding[coding] = (contentEncoding[coding] ?? 0) + 1;
    }
    assert.ok(performanceStats.decodedBodyBytes > 0, 'No world resource bodies observed');
    if (label === 'warm')
      assert.ok(performanceStats.cacheHits + notModified > 0, 'No HTTP cache reuse observed');
    const result = {
      label,
      visibleReadyMs,
      ...performanceStats,
      notModified,
      acceptEncoding: [...acceptEncoding],
      contentEncoding,
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    await page.close();
  }
}
