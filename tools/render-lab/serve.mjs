import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, copyFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const out = 'output/render-lab';
export async function serve(port = 0) {
  await stat(out + '/city.json');
  await build({
    entryPoints: ['tools/render-lab/page.ts', 'tools/render-lab/worker.ts'],
    bundle: true,
    outdir: out,
    format: 'esm',
    splitting: true,
    chunkNames: 'lib-[hash]',
    minify: true,
    logOverride: { 'ignored-bare-import': 'silent' },
    target: 'chrome125',
  });
  await copyFile('tools/render-lab/index.html', out + '/index.html');
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname.slice(1) || 'index.html';
    const base = resolve(path.startsWith('assets/') ? 'dist/worlds/ring-block' : out);
    const file = resolve(base, path);
    if (
      !file.startsWith(base + sep) ||
      !['.js', '.bin', '.json', '.html', '.glb'].includes(extname(file))
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      const meta = await stat(file);
      res.writeHead(200, {
        'Content-Type':
          { '.js': 'text/javascript', '.json': 'application/json', '.html': 'text/html' }[
            extname(file)
          ] ?? 'application/octet-stream',
        'Content-Length': meta.size,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cache-Control': 'no-store',
      });
      createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  return { url, close: () => server.close() };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url, close } = await serve(Number(process.env.PORT ?? 4178));
  const address = url + '?mode=B&route=zoom3';
  console.log(address);
  if (process.argv.includes('--open')) {
    const { chromium } = await import('playwright');
    async function open(software = false) {
      const browser = await chromium.launch({
        channel: 'chrome',
        headless: false,
        args: software ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] : [],
      });
      try {
        const page = await browser.newPage({
          viewport: { width: 1920, height: 1080 },
          deviceScaleFactor: 1,
        });
        await page.goto(address);
        const ready = await page.evaluate(async () => {
          try {
            await window.lab;
            return true;
          } catch (error) {
            const gl = document.querySelector('canvas').getContext('webgl2');
            if (!gl || gl.isContextLost()) return false;
            throw error;
          }
        });
        if (!ready) {
          if (software) throw Error('WebGL2 unavailable');
          console.warn('WebGL2 context unavailable, retrying local preview with SwiftShader.');
          await browser.close();
          return open(true);
        }
        browser.on('disconnected', close);
        page.on('close', () => browser.close());
      } catch (error) {
        await browser.close();
        throw error;
      }
    }
    await open();
  }
}
