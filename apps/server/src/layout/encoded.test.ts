import { ContentStore } from '@su/world-release';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { get, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorldEncodings } from './encoded.js';
import { sendWorldAsset } from './asset-http.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let directory: string;
let encoded: WorldEncodings;
let http: Server | undefined;

async function publication(id: string, files: Record<string, Buffer>) {
  const hashes: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(files)) {
    hashes[path] = hash(bytes);
    await encoded.store.put(hash(bytes), bytes);
  }
  const bytes = Buffer.from(JSON.stringify({ files: hashes, id: id.repeat(4096) }));
  hashes['manifest.json'] = hash(bytes);
  await encoded.store.put(hash(bytes), bytes);
  return hashes;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'su-encoded-'));
  encoded = new WorldEncodings(new ContentStore(join(directory, 'store')));
});

afterEach(async () => {
  if (http) {
    await new Promise<void>((done) => http!.close(() => done()));
    http = undefined;
  }
  await encoded.close();
  await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('serves distinct representations and revalidates pending or missing variants', async () => {
  const raw = Buffer.from('glTF'.repeat(1024));
  const p = await publication('initial', {
    'model.glb': raw,
    'body.pack': raw,
    'cell.json': Buffer.from(JSON.stringify('cell'.repeat(1024))),
    'small.json': Buffer.from('{}'),
  });
  const app = express();
  app.use((req, res, next) =>
    sendWorldAsset(req, res, next, p[req.path.slice(1)], req.path.slice(1), encoded),
  );
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  const { port } = address;

  function request(
    file: string,
    encoding?: string,
    headers: Record<string, string> = {},
    method = 'GET',
  ) {
    if (encoding !== undefined) headers['Accept-Encoding'] = encoding;
    return new Promise<{
      status: number;
      headers: import('node:http').IncomingHttpHeaders;
      bytes: Buffer;
    }>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/' + file, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (bytes: Buffer) => chunks.push(bytes));
        res.on('end', () =>
          resolve({ status: res.statusCode!, headers: res.headers, bytes: Buffer.concat(chunks) }),
        );
        res.on('error', reject);
      }).on('error', reject);
    });
  }

  const pending = await request('model.glb', 'gzip, br');
  expect(pending.status).toBe(200);
  expect(pending.bytes).toEqual(raw);
  expect(pending.headers['content-encoding']).toBeUndefined();
  expect(pending.headers['cache-control']).toBe('no-cache');
  expect(pending.headers.vary).toBe('Accept-Encoding');
  expect((await request('model.glb', 'br, identity;q=0')).status).toBe(406);
  encoded.enqueue(Object.values(p));
  await encoded.idle();

  const br = await request('model.glb', 'gzip, br', { 'If-None-Match': pending.headers.etag! });
  expect(br.status).toBe(200);
  expect(br.headers).toMatchObject({
    'content-type': 'model/gltf-binary',
    'content-encoding': 'br',
    'content-length': String(br.bytes.length),
    'cache-control': 'public, max-age=31536000, immutable',
    vary: 'Accept-Encoding',
  });
  expect(hash(brotliDecompressSync(br.bytes))).toBe(hash(raw));
  expect(br.headers.etag).not.toBe(pending.headers.etag);
  const gzip = await request('body.pack', 'br;q=0.1, gzip;q=0.8');
  expect(gzip.headers['content-type']).toBe('application/octet-stream');
  expect(gzip.headers['content-encoding']).toBe('gzip');
  expect(gzip.headers.etag).not.toBe(br.headers.etag);
  expect(hash(gunzipSync(gzip.bytes))).toBe(hash(raw));
  expect((await request('model.glb', '*;q=1, br;q=0')).headers['content-encoding']).toBe('gzip');
  for (const file of ['manifest.json', 'cell.json']) {
    const json = await request(file, 'BR');
    expect(json.headers['content-type']).toMatch(/^application\/json\b/);
    expect(hash(brotliDecompressSync(json.bytes))).toBe(
      hash(await readFile(encoded.store.objectPath(p[file]))),
    );
  }
  for (const header of [undefined, '', 'br;q=0, gzip;q=0', 'identity;q=1, br;q=0.8']) {
    const identity = await request('model.glb', header);
    expect(identity.headers['content-encoding']).toBeUndefined();
    expect(identity.bytes).toEqual(raw);
    expect(identity.headers['cache-control']).toContain('immutable');
    expect(identity.headers.vary).toBe('Accept-Encoding');
  }
  expect((await request('model.glb', '*;q=0')).status).toBe(406);
  expect((await request('small.json', 'br')).headers['cache-control']).toContain('immutable');

  const head = await request('model.glb', 'br', {}, 'HEAD');
  expect(head.status).toBe(200);
  expect(head.headers['content-length']).toBe(br.headers['content-length']);
  expect(head.headers['content-encoding']).toBe('br');
  expect(head.bytes.length).toBe(0);
  const revalidated = await request('model.glb', 'br', { 'If-None-Match': br.headers.etag! });
  expect(revalidated.status).toBe(304);
  expect(revalidated.headers.vary).toBe('Accept-Encoding');
  expect(revalidated.bytes.length).toBe(0);
  expect((await request('model.glb', 'br', { Range: 'bytes=0-9' })).status).toBe(200);
  expect(br.headers['accept-ranges']).toBeUndefined();
  expect((await request('model.glb', 'identity', { Range: 'bytes=0-9' })).status).toBe(206);

  await rm(encoded.path(hash(raw), 'br'));
  const missing = await request('model.glb', 'br', { 'If-None-Match': br.headers.etag! });
  expect(missing.status).toBe(200);
  expect(missing.headers['cache-control']).toBe('no-cache');
  expect(missing.headers['content-encoding']).toBeUndefined();
  expect(missing.bytes).toEqual(raw);
  await encoded.idle();
  expect((await request('model.glb', 'br')).headers['content-encoding']).toBe('br');
});

it('shares variants by SHA, reuses them after restart and collects files after retirement', async () => {
  const shared = Buffer.alloc(8192, 1);
  const unique = Buffer.alloc(8192, 2);
  const random = randomBytes(8192);
  const previous = await publication('old', { a: shared, b: unique, c: random });
  const current = await publication('new', { d: shared });
  encoded.enqueue(Object.values(previous));
  await encoded.idle();
  const sharedPath = encoded.path(hash(shared), 'br'),
    oldManifest = previous['manifest.json'];
  const before = await stat(sharedPath);
  expect(encoded.state(hash(random), 'br')).toBe('skipped');
  const store = encoded.store;
  await encoded.close();
  encoded = new WorldEncodings(store);
  encoded.enqueue([...Object.values(previous), ...Object.values(current)]);
  await encoded.idle();
  expect(await stat(sharedPath)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
  expect(await readFile(encoded.path(hash(unique), 'gzip'))).toEqual(expect.any(Buffer));
  const kept = new Set(Object.values(current)),
    dead = Object.values(previous).filter((sha) => !kept.has(sha));
  await encoded.forget(dead);
  await store.remove(dead);
  await expect(stat(encoded.path(hash(unique), 'gzip'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(encoded.path(oldManifest, 'br'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await stat(sharedPath)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
  expect(encoded.diagnostics()).toEqual({ working: false, ready: 4, skipped: 0, total: 4 });
});

it('never makes a failed round trip visible and can retry with the correct source', async () => {
  const expected = Buffer.alloc(4096, 1);
  const p = await publication('broken', { file: expected });
  const source = encoded.store.objectPath(p.file);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await writeFile(source, Buffer.alloc(expected.length, 2));
  encoded.enqueue(Object.values(p));
  await encoded.idle();
  expect(warning).toHaveBeenCalledOnce();
  await expect(stat(encoded.path(p.file, 'br'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(encoded.state(hash(expected), 'br')).toBeUndefined();

  await writeFile(source, expected);
  encoded.enqueue(Object.values(p));
  await encoded.idle();
  expect(encoded.state(hash(expected), 'br')).toBe('ready');
  expect(encoded.state(hash(expected), 'gzip')).toBe('ready');
});

it('installs each object once across concurrent store handles', async () => {
  const bytes = Buffer.alloc(8192, 7);
  const sha = hash(bytes);
  const stores = [encoded.store, new ContentStore(encoded.store.directory)];
  const writes = await Promise.all(stores.map((store) => store.put(sha, bytes)));
  expect(writes.sort()).toEqual([false, true]);
  await Promise.all(stores.map((store) => store.putVariant(sha, 'br', bytes, true, true)));
  expect(brotliDecompressSync(await readFile(encoded.path(sha, 'br')))).toEqual(bytes);
});
