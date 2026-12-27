import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const root = new URL('.', import.meta.url);
const bundle = (splitting) =>
  build({
    absWorkingDir: fileURLToPath(root),
    entryPoints: ['main.ts'],
    bundle: true,
    write: false,
    outdir: 'dist',
    format: 'esm',
    target: 'es2022',
    splitting,
    minify: true,
  });

async function standalone() {
  const { outputFiles } = await bundle(false);
  const pkg = import.meta.resolve('@babylonjs/core/package.json');
  const notice = await readFile(new URL('NOTICE.md', pkg), 'utf8');
  const license = await readFile(new URL('license.md', pkg), 'utf8');
  const text = await readFile(new URL('index.html', root), 'utf8');
  const js = outputFiles[0].text.replaceAll(/<\/script/gi, '<\\/script');
  const file = text.replace(
    '<script type="module" src="/main.js"></script>',
    () => `<!--\n${notice}\n${license}\n-->\n<script type="module">${js}</script>`,
  );
  await mkdir(new URL('dist/', root), { recursive: true });
  await writeFile(new URL('dist/crowd-lab.html', root), file);
}

export async function serve(port = 0) {
  const result = await bundle(true);
  const files = new Map(result.outputFiles.map((f) => ['/' + f.path.split('/').pop(), f.contents]));
  files.set('/', await readFile(new URL('index.html', root)));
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
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--html')) await standalone();
  else console.log((await serve(4176)).url);
}
