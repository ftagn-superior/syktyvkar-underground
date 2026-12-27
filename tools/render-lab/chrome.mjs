import { chromium } from 'playwright';
import { serve } from './serve.mjs';
import { strict as assert } from 'node:assert';

const viewport = { width: 1920, height: 1080 };
export async function usingChrome(run) {
  const server = await serve();
  let browser;
  try {
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: [
        '--enable-unsafe-swiftshader',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-background-timer-throttling',
      ],
    });
    const newTab = async (mode, route, rate) => {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (e) => {
        if (e.type() === 'error') errors.push(e.text().slice(-500));
      });
      const session = await page.context().newCDPSession(page);
      await session.send('Emulation.setCPUThrottlingRate', { rate });
      await page.goto(server.url + '?bench&mode=' + mode + '&route=' + route);
      const info = await page.evaluate(async () => {
        if (
          !crossOriginIsolated ||
          devicePixelRatio !== 1 ||
          innerWidth !== 1920 ||
          innerHeight !== 1080
        )
          throw Error('Viewport or timer');
        return (await window.lab).info;
      });
      const step = async (index, fade) => {
        const stats = await page.evaluate(
          async ([index, fade]) => (await window.lab).step(index, fade),
          [index, fade],
        );
        assert.deepEqual(errors, []);
        return stats;
      };
      return {
        page,
        info,
        step,
        session,
        capture: async () =>
          Buffer.from(
            (await page.evaluate(async () => (await window.lab).capture())).split(',')[1],
            'base64',
          ),
      };
    };
    return await run({ browser, newTab, viewport });
  } finally {
    await browser?.close();
    server.close();
  }
}

// A page session reports only its own isolate. Ask the dedicated worker separately.
export async function workerHeap(browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const workers = targetInfos.filter((t) => t.type === 'worker' && t.url.endsWith('/worker.js'));
    assert.equal(workers.length, 1);
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: workers[0].targetId,
      flatten: false,
    });
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('worker heap timeout')), 5000);
      cdp.on('Target.receivedMessageFromTarget', (e) => {
        if (e.sessionId !== sessionId) return;
        const reply = JSON.parse(e.message);
        if (reply.id === 1) {
          clearTimeout(timeout);
          if (reply.error) reject(Error(reply.error.message));
          else resolve(reply.result);
        }
      });
      cdp
        .send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' }),
        })
        .catch(reject);
    });
  } finally {
    await cdp.detach();
  }
}
