import type { StoredFile, WorldPublication } from './publication.js';
import type { Partition } from './partition.js';
import { ContentStore, forEachObject, worldEncodings, type Variant } from './store.js';

export async function persistPublication(
  store: ContentStore,
  publication: WorldPublication,
  parts: Partition,
  added: readonly string[],
  startup = false,
) {
  const started = performance.now();
  const objects = new Map<string, Uint8Array | StoredFile>(),
    required = new Set<string>(),
    bundles = new Set(parts.bundles.map((b) => b.sha));
  const wanted = new Set(added);
  const include = (o: { sha: string; bytes: Uint8Array }, must = false) => {
    if (wanted.has(o.sha)) {
      objects.set(o.sha, o.bytes);
      if (must) required.add(o.sha);
    }
  };
  include(parts.root, true);
  include(parts.catalog, true);
  for (const c of parts.cells) include(c, true);
  for (const b of parts.bundles) include(b, startup);
  // Only changed parts can introduce resource paths on a live update.
  const files =
    startup || !parts.assembled.delta
      ? [publication.manifest.files]
      : parts.assembled.changedIndices.map((i) => parts.cells[i].value.files);
  for (const dictionary of files)
    for (const [path, sha] of Object.entries(dictionary))
      if (wanted.has(sha)) {
        const bytes = publication.payloads.get(path) ?? publication.stored?.get(path);
        if (!bytes) throw new Error('Missing object bytes ' + path);
        objects.set(sha, bytes);
      }
  if (objects.size !== wanted.size) throw new Error('Incomplete publication objects');
  let writtenObjects = 0,
    writtenBytes = 0;
  await forEachObject(objects, async ([sha, bytes]) => {
    if (await store.put(sha, bytes)) {
      writtenObjects++;
      writtenBytes += bytes.byteLength;
    }
  });
  const stored = performance.now(),
    variants: Variant[] = [];
  await forEachObject(objects, async ([sha, source]) => {
    if (!required.has(sha) && (startup || bundles.has(sha))) return;
    const bytes = source instanceof Uint8Array ? source : source.read();
    for (const encoding of worldEncodings) {
      const v = await store.putVariant(
        sha,
        encoding,
        bytes,
        required.has(sha),
        required.has(sha) || process.env.SU_LAYOUT_VERIFY_FULL === '1',
      );
      if (v) variants.push(v);
    }
  });
  const sizes = (shas: Set<string>) => ({
    raw: [...shas].reduce((n, sha) => n + (objects.get(sha)?.byteLength ?? 0), 0),
    br: variants.reduce((n, v) => n + (v.encoding === 'br' && shas.has(v.sha) ? v.size : 0), 0),
    gzip: variants.reduce((n, v) => n + (v.encoding === 'gzip' && shas.has(v.sha) ? v.size : 0), 0),
  });
  return {
    variants,
    writtenObjects,
    writtenBytes,
    reusedObjects: parts.assembled.objects.size - writtenObjects,
    storeMs: stored - started,
    compressMs: performance.now() - stored,
    rootBytes: sizes(new Set([parts.root.sha])),
    partBytes: sizes(new Set(parts.assembled.changedIndices.map((i) => parts.cells[i].sha))),
  };
}
