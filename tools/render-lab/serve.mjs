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
  const { url } = await serve(Number(process.env.PORT ?? 4178));
  console.log(url + '?mode=B&route=zoom3');
}
