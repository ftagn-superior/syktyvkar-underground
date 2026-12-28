import { randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { WorldManifest } from '@su/contracts';
import { hash, publicationBytes, type WorldPublication } from './publication.js';

async function drain<T>(entries: T[], concurrency: number, visit: (entry: T) => Promise<void>) {
  let index = 0;
  const writer = async () => {
    while (index < entries.length) await visit(entries[index++]);
  };
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, entries.length) }, writer),
  );
  const failed = results.find((r) => r.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}
export interface PublicationBase {
  directory: string;
  files: WorldManifest['files'];
}

/** Staging is private to this operation until every writer has drained and the manifest is renamed. */
export async function writeStagedPublication(
  publication: WorldPublication,
  directory: string,
  concurrency: number,
  base?: PublicationBase,
  verify = false,
  linkFile = link,
) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16)
    throw new Error('Publication write concurrency must be between 1 and 16');
  const start = performance.now();
  const { manifest, payloads } = publication;
  if (base && resolve(directory) === resolve(base.directory))
    throw new Error('Staging must differ from its base');
  const paths = Object.keys(manifest.files);
  const folders = new Set(paths.map((p) => dirname(resolve(directory, p))));
  folders.add(resolve(directory));
  await drain([...folders], concurrency, async (dir) => {
    await mkdir(dir, { recursive: true });
  });
  const written: string[] = [],
    reused: string[] = [];
  for (const p of paths) (base?.files[p] === manifest.files[p] ? reused : written).push(p);
  const stats = {
    writtenFiles: 0,
    writtenBytes: 0,
    linkedFiles: 0,
    linkedBytes: 0,
    writeMs: 0,
    linkMs: 0,
  };
  await drain(written, concurrency, async (p) => {
    const bytes = publicationBytes(publication, p);
    if (hash(bytes) !== manifest.files[p])
      throw new Error('Publication payload hash mismatch: ' + p);
    await writeFile(resolve(directory, p), bytes, { flag: 'wx' });
    stats.writtenFiles++;
    stats.writtenBytes += bytes.byteLength;
  });
  const linkStart = performance.now();
  if (base)
    await drain(reused, concurrency, async (p) => {
      const source = resolve(base.directory, p),
        dest = resolve(directory, p);
      const bytes = publication.stored?.get(p)?.byteLength ?? payloads.get(p)!.byteLength;
      try {
        await linkFile(source, dest);
        stats.linkedFiles++;
        stats.linkedBytes += bytes;
      } catch (error) {
        if (!['EXDEV', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        await copyFile(source, dest);
        if (hash(await readFile(dest)) !== manifest.files[p])
          throw new Error('Copied file hash mismatch: ' + p);
        stats.writtenFiles++;
        stats.writtenBytes += bytes;
      }
    });
  if (reused.length) stats.linkMs = performance.now() - linkStart;
  if (verify)
    await drain(paths, concurrency, async (p) => {
      if (hash(await readFile(resolve(directory, p))) !== manifest.files[p])
        throw new Error('Staged file hash mismatch: ' + p);
    });
  const bytes = JSON.stringify(manifest, null, 2) + '\n';
  const tmp = resolve(directory, '.manifest.tmp');
  await writeFile(tmp, bytes);
  await rename(tmp, resolve(directory, 'manifest.json'));
  stats.writtenFiles++;
  stats.writtenBytes += Buffer.byteLength(bytes);
  stats.writeMs = performance.now() - start - stats.linkMs;
  return stats;
}

/** Offline builders and startup can republish into an existing directory. Never mutate a shared inode. */
export async function writeWorldPublication(
  publication: WorldPublication,
  directory: string,
  concurrency = 1,
  base?: PublicationBase,
) {
  if (base) {
    await writeStagedPublication(publication, directory, concurrency, base);
    return publication.manifest;
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16)
    throw new Error('Publication write concurrency must be between 1 and 16');
  const suffix = '.' + randomUUID() + '.tmp';
  const replace = async (file: string, bytes: string | Uint8Array) => {
    const tmp = file + suffix;
    try {
      await writeFile(tmp, bytes);
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  };
  await mkdir(directory, { recursive: true });
  const paths = [...publication.payloads.keys(), ...(publication.stored?.keys() ?? [])];
  await drain(paths, concurrency, async (p) => {
    const bytes = publicationBytes(publication, p);
    const file = resolve(directory, p);
    await mkdir(dirname(file), { recursive: true });
    await replace(file, bytes);
  });
  await replace(
    resolve(directory, 'manifest.json'),
    JSON.stringify(publication.manifest, null, 2) + '\n',
  );
  return publication.manifest;
}
