import {
  AssembledPublication,
  canonicalJson,
  loadWorldBundle,
  simulationProjection,
  validatePublicationRoot,
  PUBLICATION_LIMITS,
} from '@su/contracts';
import { ContentStore, hash, forEachObject } from '@su/world-release';

export async function readStoredPublication(store: ContentStore, sha: string) {
  const json = async (h: string, max: number) => {
    const bytes = await store.read(h);
    if (bytes.length > max) throw new Error('Stored publication size limit');
    return JSON.parse(bytes.toString());
  };
  const root = validatePublicationRoot(await json(sha, PUBLICATION_LIMITS.root));
  const parts = new Array(root.cells.length);
  await forEachObject(root.cells.entries(), async ([i, h]) => {
    parts[i] = await json(h, PUBLICATION_LIMITS.cell);
  });
  const assembled = AssembledPublication.full(
    sha,
    root,
    await json(root.catalog, PUBLICATION_LIMITS.catalog),
    parts,
  );
  const world = await loadWorldBundle(assembled.manifest, (_path, h) => store.read(h));
  if (hash(canonicalJson(simulationProjection(world))) !== root.simulationConfigHash)
    throw new Error('Cached physics identity');
  const payloads = new Map<string, Uint8Array>();
  await forEachObject(
    assembled.manifest.graphics?.groups.flatMap((g) =>
      g.far.resources.flatMap((r) => [r.modelFile, r.partsFile]),
    ) ?? [],
    async (path) => {
      payloads.set(path, await store.read(assembled.manifest.files[path]));
    },
  );
  return { assembled, world, payloads };
}
