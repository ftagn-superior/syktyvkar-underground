import { mkdtemp, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inject } from 'vitest';
import { buildWorld } from '../../tools/world-build/src/index.js';
import { prepareFlatRingSource } from './flat-ring-source.js';

export const RING_BLOCK_FIXTURE_TIMEOUT = 12 * 60_000;

/** Multiple suites read the same legacy flat release. A suite that edits it must copy its inputs. */
export async function flatRingBlockRelease(): Promise<string> {
  const root = inject('releaseFixturesDirectory');
  const directory = join(root, 'ring-block-flat');
  if (existsSync(directory)) return directory;
  const temporary = await mkdtemp(join(root, 'ring-block-building-'));
  try {
    const worldFile = await prepareFlatRingSource(temporary);
    const release = join(temporary, 'release');
    await buildWorld(worldFile, release, { terrainRelease: false });
    try {
      await rename(release, directory);
    } catch (error) {
      // Another test worker may have finished the identical build while this one was running.
      if (!existsSync(directory)) throw error;
    }
    return directory;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
