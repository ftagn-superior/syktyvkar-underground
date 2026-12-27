import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const types = {
  html: 'text/html; charset=utf-8',
  mjs: 'text/javascript',
  glb: 'model/gltf-binary',
  css: 'text/css',
};
const paths = new Set([
  'index.html',
  'stand.css',
  'stand.mjs',
  'renderer.mjs',
  'glb.mjs',
  'math.mjs',
  'output/saloon.glb',
]);
export async function serve(port = 0) {
  const server = createServer(async (req, res) => {
    const pathname = req.url.split('?')[0];
    const path = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!paths.has(path)) return res.writeHead(404).end();
    try {
      const data = await readFile(join(import.meta.dirname, path));
      res.writeHead(200, {
        'Content-Type': types[path.split('.').at(-1)],
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end('Run cli.mjs all');
    }
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => server.close() };
}
if (resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log((await serve(Number(process.argv[2] ?? 8088))).url);
