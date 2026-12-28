import { resolve } from 'node:path';
import { ContentStore, partitionPublication, persistPublication } from '@su/world-release';
import type { WorldDefinition } from '@su/contracts';
import { createAuthoritativeWorld } from '@su/simulation/server';
import { ItemStore } from '../items/store.js';
import { WorldOwnership } from '../world-ownership.js';
import { readAuthoringRelease, createLayoutPublication } from './release.js';
import { StaticLayoutStore } from './store.js';

export async function validateLayoutSpawns(world: WorldDefinition) {
  const physics = await createAuthoritativeWorld({ ...world, initialItems: [] });
  try {
    for (const spawn of world.spawnPoints)
      if (!physics.findSpawn(undefined, [spawn]))
        throw new Error('Static placement blocks a spawn point');
  } finally {
    physics.dispose();
  }
}

/** All callers keep the same ownership session until the room or offline operation ends. */
export async function prepareLayoutWorld(
  directory: string,
  ownership: WorldOwnership,
  allowReleaseChange = false,
  preparedRelease?: Awaited<ReturnType<typeof readAuthoringRelease>>,
) {
  const release = preparedRelease ?? (await readAuthoringRelease(directory));
  await ownership.connect();
  const layouts = new StaticLayoutStore(ownership, release);
  const candidate = await layouts.readCandidate(allowReleaseChange);
  const { world, publication, hash } = await createLayoutPublication(
    release,
    candidate.snapshot,
    'startup',
  );
  await validateLayoutSpawns(world);
  const commit = () => layouts.commit(candidate, hash);
  const items = new ItemStore(ownership.pool, world, ownership.epoch, ownership, commit);
  await items.migrateGeometry(undefined, true);
  const stored = await storeLayoutPublication(directory, publication);

  return {
    definition: world,
    ...stored,
    items,
    commit,
    snapshot: candidate.snapshot,
    layoutHash: hash,
    release,
  };
}

export async function storeLayoutPublication(
  directory: string,
  publication: import('@su/world-release').WorldPublication,
) {
  const store = new ContentStore(resolve(directory, 'store'));
  const started = performance.now();
  const parts = partitionPublication(publication);
  const assembled = parts.assembled;
  const stored = await persistPublication(store, publication, parts, assembled.addedObjects, true);
  const startup = {
    legacyMapVersion: publication.manifest.mapVersion,
    writtenObjects: stored.writtenObjects,
    fillMs: performance.now() - started,
  };
  console.info('World content store', startup);
  return { assembled, manifest: assembled.manifest, store, startup, variants: stored.variants };
}
