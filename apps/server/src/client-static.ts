import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { RequestHandler } from 'express';
import type { Manifest } from 'vite';

async function builtAssetPaths(directory: string) {
  const paths = new Set<string>();
  try {
    const manifest: Manifest = JSON.parse(
      await readFile(resolve(directory, '.vite/manifest.json'), 'utf8'),
    );
    for (const { file, assets, css } of Object.values(manifest)) {
      for (const path of [file, ...(assets ?? []), ...(css ?? [])]) {
        if (/^assets\/[^/]+-[\w-]{8}\.[^/]+$/.test(path)) paths.add('/' + path);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn('Cannot read Vite asset manifest', error);
    paths.clear();
  }
  return paths;
}

export async function clientStatic(directory: string): Promise<RequestHandler> {
  const immutable = await builtAssetPaths(directory);
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const target = resolve(directory, req.path === '/' ? 'index.html' : `.${req.path}`);
    if (!target.startsWith(directory + sep)) {
      res.sendStatus(404);
      return;
    }
    res.sendFile(
      target,
      {
        headers: {
          'Cache-Control': immutable.has(req.path)
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        },
      },
      (error) => {
        if (error && !res.headersSent)
          res.status(404).send('Not found. For development run pnpm dev.');
      },
    );
  };
}
