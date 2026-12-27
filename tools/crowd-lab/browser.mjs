import { chromium } from 'playwright';
import { serve } from './serve.mjs';

export async function inChrome(work, query = 'capture') {
  const { server, url } = await serve();
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
    });
    const errors = [];
    page.on('pageerror', (err) => {
      errors.push(err.message);
      console.error(err);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text());
        console.error(msg.text().slice(-1200));
      } else if (msg.type() === 'warning' && !msg.text().includes('ReadPixels'))
        console.warn(msg.text().slice(-480));
    });
    await page.goto(url + '?' + query);
    await page.waitForFunction(() => window.lab, {}, { timeout: 20000 });
    const renderer = await page.evaluate(() => {
      const gl = document.querySelector('canvas').getContext('webgl2');
      return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
    });
    console.log(renderer);
    await work(page, { renderer, chrome: browser.version(), url });
    if (errors.length) throw Error(errors.join('\n').slice(-2000));
  } finally {
    await browser?.close();
    server.close();
  }
}

export async function warm(page, count = 4) {
  await page.evaluate(async (count) => {
    const lab = window.lab;
    for (let i = 0; i < count || !lab.scene.isReady(); i++) {
      if (i > 100) throw Error('Materials did not compile');
      await new Promise(requestAnimationFrame);
      lab.frame(0);
    }
  }, count);
}
