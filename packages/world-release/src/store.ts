import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants, gzip, gunzip } from 'node:zlib';
import { validSha } from '@su/contracts';
import { hash, type StoredFile } from './publication.js';

const brotli = promisify(brotliCompress);
const codecs = {
  br: {
    suffix: '.br',
    encode: (b: Uint8Array) => brotli(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
    decode: promisify(brotliDecompress),
  },
  gzip: { suffix: '.gz', encode: promisify(gzip), decode: promisify(gunzip) },
};
export type WorldEncoding = keyof typeof codecs;
export const worldEncodings = ['br', 'gzip'] as const;
export type Variant = { sha: string; encoding: WorldEncoding; size: number };

export async function forEachObject<T>(
  items: Iterable<T>,
  action: (item: T) => Promise<void>,
  limit = 8,
) {
  const iterator = items[Symbol.iterator]();
  let stopped = false;
  // Drain all started writes before discard/sweep can touch their files.
  const results = await Promise.allSettled(
    Array.from({ length: limit }, async () => {
      while (!stopped) {
        const next = iterator.next();
        if (next.done) return;
        try {
          await action(next.value);
        } catch (e) {
          stopped = true;
          throw e;
        }
      }
    }),
  );
  for (const r of results) if (r.status === 'rejected') throw r.reason;
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
async function existing(path: string) {
  try {
    return await stat(path);
  } catch (e) {
    if (!missing(e)) throw e;
  }
}
// Separate callers can finish encoding the same SHA at different times. Serialize
// the existence check and rename per destination, including across store handles.
const writes = new Map<string, Promise<unknown>>();
async function serializeWrite<T>(path: string, write: () => Promise<T>): Promise<T> {
  let pending;
  while ((pending = writes.get(path))) await pending.catch(() => {});
  const task = write();
  writes.set(path, task);
  try {
    return await task;
  } finally {
    writes.delete(path);
  }
}

export class ContentStore {
  readonly pendingRemoval = new Set<string>();
  constructor(readonly directory: string) {}
  objectPath(sha: string, encoding?: WorldEncoding) {
    if (!validSha(sha)) throw new Error('Invalid store hash');
    return resolve(
      this.directory,
      'objects',
      sha.slice(0, 2),
      sha + (encoding ? codecs[encoding].suffix : ''),
    );
  }
  async read(sha: string) {
    const bytes = await readFile(this.objectPath(sha));
    if (hash(bytes) !== sha) throw new Error('Corrupt stored object ' + sha);
    return bytes;
  }
  private async putFile(path: string, bytes: Uint8Array) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = resolve(dirname(path), '.tmp-' + randomUUID());
    try {
      await writeFile(tmp, bytes, { flag: 'wx' });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async put(sha: string, source: Uint8Array | StoredFile) {
    const path = this.objectPath(sha);
    return serializeWrite(path, async () => {
      const file = await existing(path);
      if (file) {
        if (file.size !== source.byteLength) throw new Error('Corrupt object size ' + sha);
        if (process.env.SU_STORE_VERIFY === '1') await this.read(sha);
        return false;
      }
      // Do not load an authored file if its object already exists in the store.
      const bytes = source instanceof Uint8Array ? source : source.read();
      if (hash(bytes) !== sha) throw new Error('Incorrect store hash ' + sha);
      await this.putFile(path, bytes);
      return true;
    });
  }
  async putVariant(
    sha: string,
    encoding: WorldEncoding,
    raw: Uint8Array,
    mandatory: boolean,
    verify: boolean,
  ): Promise<Variant | undefined> {
    const codec = codecs[encoding],
      path = this.objectPath(sha, encoding);
    return serializeWrite(path, async () => {
      const file = await existing(path);
      if (file) {
        if (
          (verify || process.env.SU_STORE_VERIFY === '1') &&
          hash(await codec.decode(await readFile(path))) !== sha
        )
          throw new Error('Corrupt variant ' + sha);
        return { sha, encoding, size: file.size };
      }
      if (!mandatory && raw.length < 1024) return;
      const bytes = await codec.encode(raw);
      if (!mandatory && bytes.length > raw.length * 0.9) return;
      if ((mandatory || verify) && hash(await codec.decode(bytes)) !== sha)
        throw new Error('Invalid compressed object');
      await this.putFile(path, bytes);
      return { sha, encoding, size: bytes.length };
    });
  }
  async remove(shas: Iterable<string>, retained: (sha: string) => boolean = () => false) {
    let removed = 0;
    await forEachObject(new Set([...this.pendingRemoval, ...shas]), async (sha) => {
      this.pendingRemoval.delete(sha);
      if (retained(sha)) return;
      try {
        for (const encoding of [undefined, ...worldEncodings])
          await rm(this.objectPath(sha, encoding), { force: true });
        removed++;
      } catch (e) {
        if (!['EBUSY', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
        this.pendingRemoval.add(sha);
      }
    });
    return removed;
  }
  async sweep(retained: (sha: string) => boolean) {
    const root = resolve(this.directory, 'objects'),
      dead = new Set<string>();
    for (const dir of await readdir(root, { withFileTypes: true })) {
      if (!dir.isDirectory() || !/^[a-f0-9]{2}$/.test(dir.name)) continue;
      for (const entry of await readdir(resolve(root, dir.name))) {
        if (entry.startsWith('.tmp-')) await rm(resolve(root, dir.name, entry), { force: true });
        const m = /^([a-f0-9]{64})(?:\.(br|gz))?$/.exec(entry);
        if (m && !retained(m[1])) dead.add(m[1]);
        else if (m && process.env.SU_STORE_VERIFY === '1') {
          const bytes = await readFile(resolve(root, dir.name, entry));
          if (
            hash(m[2] ? await codecs[m[2] === 'br' ? 'br' : 'gzip'].decode(bytes) : bytes) !== m[1]
          )
            throw new Error('Corrupt retained object ' + entry);
        }
      }
    }
    return this.remove(dead, retained);
  }
}
