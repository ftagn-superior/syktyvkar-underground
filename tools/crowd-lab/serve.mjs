import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

export async function serve(port = 0) {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const result = await build({
    absWorkingDir: dir,
    entryPoints: ['main.ts'],
    bundle: true,
    write: false,
    outdir: 'dist',
    format: 'esm',
    target: 'es2022',
    splitting: true,
    minify: true,
  });
  const files = new Map(result.outputFiles.map((f) => ['/' + f.path.split('/').pop(), f.contents]));
  files.set('/', await readFile(new URL('index.html', import.meta.url)));
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Content-Type', path === '/' ? 'text/html; charset=utf-8' : 'text/javascript');
    res.writeHead(files.has(path) ? 200 : 404);
    res.end(files.get(path));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}/`, server };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log((await serve(4176)).url);
