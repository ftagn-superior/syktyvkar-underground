import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, type Page } from 'playwright';

export async function inChrome(run: (page: Page, url: string) => Promise<void>) {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../../../', import.meta.url)),
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    },
  });
  try {
    await server.listen();
    const browser = await chromium.launch({
      channel: 'chrome',
      args: ['--enable-unsafe-swiftshader'],
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 1920, height: 1080 },
        deviceScaleFactor: 1,
      });
      page.setDefaultTimeout(20000);
      const errors: string[] = [];
      page.on('pageerror', (error) => {
        console.error(error);
        errors.push(error.message);
      });
      page.on('console', (message) => {
        if (message.type() === 'error') console.error(message.text());
      });
      await run(page, server.resolvedUrls!.local[0] + 'packages/traffic/');
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}
