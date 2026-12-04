import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { partPath, bundlePath, type WorldManifest } from '../../packages/contracts/src/index.js';
import {
  partitionPublication,
  ContentStore,
  hash,
  forEachObject,
  type WorldPublication,
  type Partition,
} from '../../packages/world-release/src/index.js';

export function publicationTransport(manifest: WorldManifest) {
  const part = partitionPublication({ manifest, payloads: new Map() });
  const payloads = new Map<string, Uint8Array>([
    ['manifest.json', part.root.bytes],
    [partPath(part.catalog.sha), part.catalog.bytes],
  ]);
  for (const c of part.cells) payloads.set(partPath(c.sha), c.bytes);
  for (const b of part.bundles) payloads.set(bundlePath(b.sha), b.bytes);
  return { manifest: part.assembled.manifest, payloads };
}
export function transportFixture(p: WorldPublication) {
  const transport = publicationTransport(p.manifest);
  return { ...transport, payloads: new Map([...p.payloads, ...transport.payloads]) };
}
export async function assertStoredPartition(
  store: ContentStore,
  parts: Partition,
  publication: WorldPublication,
) {
  const expected = new Map(
    [...publication.payloads].map(([path, bytes]) => [publication.manifest.files[path], bytes]),
  );
  for (const obj of [parts.root, parts.catalog, ...parts.cells, ...parts.bundles])
    expected.set(obj.sha, obj.bytes);
  await forEachObject(expected, async ([sha, bytes]) =>
    assert.equal((await store.read(sha)).compare(bytes), 0, sha),
  );
}
export async function assertStoreContents(store: ContentStore, shas: Iterable<string>) {
  const files = (
    await readdir(join(store.directory, 'objects'), { recursive: true, withFileTypes: true })
  ).filter((f) => f.isFile());
  const expected = new Set(shas);
  assert.deepEqual(
    new Set(files.filter((f) => !f.name.includes('.')).map((f) => f.name)),
    expected,
  );
  await forEachObject(files, async (file) => {
    const [sha, ext] = file.name.split('.');
    assert.ok(expected.has(sha));
    const bytes = await readFile(join(file.parentPath, file.name));
    assert.equal(
      hash(ext === 'br' ? brotliDecompressSync(bytes) : ext === 'gz' ? gunzipSync(bytes) : bytes),
      sha,
    );
  });
}
