export * from './model-catalog.js';
export * from './static-asset-remap.js';
export {
  hash,
  jsonBytes,
  WorldPublicationContentLimitError,
  type WorldPublication,
  type WorldPublicationOptions,
  type PublicationSource,
  type PublicationStage,
  type CompiledWorldAsset,
} from './publication.js';
export { PublicationState, createWorldPublication } from './incremental.js';
import { mkdir, writeFile, rename, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  GROUP_RENDER_LIMITS,
  canonicalJson,
  validateWorldManifest,
  type WorldDefinition,
  type WorldManifest,
} from '@su/contracts';
import { hash, byId } from './publication.js';

export { writeWorldPublication, writeStagedPublication } from './writer.js';

/** Offline build cleanup. Runtime layout publication deliberately does not call this. */
export async function pruneWorldPublication(outputDirectory: string) {
  const manifest = validateWorldManifest(
    JSON.parse(await readFile(resolve(outputDirectory, 'manifest.json'), 'utf8')),
  );
  const obsolete: string[] = [];
  const directories: string[] = [];
  const scan = async (relative: string) => {
    for (const entry of await readdir(resolve(outputDirectory, relative), {
      withFileTypes: true,
    })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (
        !relative &&
        !['assets', 'cells', 'graphics', 'physics', 'layouts', 'hlod'].includes(entry.name) &&
        !/^header\.[a-f0-9]{64}\.json$/.test(entry.name)
      )
        continue;
      if (entry.isSymbolicLink()) throw new Error(`Cannot prune symbolic link: ${path}`);
      if (entry.isDirectory()) {
        await scan(path);
        directories.push(path);
      } else if (entry.isFile() && !Object.hasOwn(manifest.files, path)) obsolete.push(path);
    }
  };
  await scan('');
  // Validate the complete retained release before deleting anything.
  for (const [path, expected] of Object.entries(manifest.files)) {
    if (hash(await readFile(resolve(outputDirectory, path))) !== expected)
      throw new Error(`Cannot prune an incomplete or corrupt release: ${path}`);
  }
  for (const path of obsolete) await unlink(resolve(outputDirectory, path));
  for (const path of directories) {
    const absolute = resolve(outputDirectory, path);
    if ((await readdir(absolute)).length === 0) await rmdir(absolute);
  }
  return obsolete.length;
}

export interface AuthoringMetadata {
  formatVersion: 2;
  assetReleaseVersion: string;
  seedVersion: string;
  fixedInstanceIds: string[];
  terrain?: PrivateTerrainReference;
  visual?: PrivateTerrainReference;
}

export interface PrivateTerrainReference {
  file: string;
  sha256: string;
}
export const PRIVATE_TERRAIN_MAX_BYTES = 64 * 1024 * 1024;
export function validatePrivateTerrainReference(value: unknown): PrivateTerrainReference {
  const ref = value as PrivateTerrainReference;
  if (
    !ref ||
    typeof ref !== 'object' ||
    Object.keys(ref).length !== 2 ||
    typeof ref.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ref.sha256) ||
    ref.file !== `private/terrain.${ref.sha256}.json`
  )
    throw new Error('Invalid private terrain reference');
  return ref;
}

export function validatePrivateVisualReference(value: unknown): PrivateTerrainReference {
  const ref = value as PrivateTerrainReference;
  if (
    !ref ||
    Object.keys(ref).length !== 2 ||
    !/^[a-f0-9]{64}$/.test(ref.sha256) ||
    ref.file !== `private/visual-source.${ref.sha256}.json`
  )
    throw new Error('Invalid private visual reference');
  return ref;
}

export function authoringMetadata(
  world: WorldDefinition,
  manifest: WorldManifest,
  fixedInstanceIds: string[],
  terrain?: PrivateTerrainReference,
  visual?: PrivateTerrainReference,
): AuthoringMetadata {
  if (terrain) validatePrivateTerrainReference(terrain);
  if (visual) validatePrivateVisualReference(visual);
  const ids = new Set(fixedInstanceIds);
  if (
    ids.size !== fixedInstanceIds.length ||
    fixedInstanceIds.some((id) => !world.buildings.some((b) => b.entityId === id))
  )
    throw new Error('Invalid fixed placement IDs');
  const fixed = world.buildings.filter((b) => ids.has(b.entityId)).sort(byId);
  const seed = world.buildings.filter((b) => !ids.has(b.entityId)).sort(byId);
  return {
    formatVersion: 2,
    assetReleaseVersion: hash(
      canonicalJson({
        worldId: world.worldId,
        header: manifest.worldFile,
        grid: manifest.grid,
        assets: manifest.assets,
        statics: [...world.entities].sort(byId),
        fixed,
        ...(terrain ? { terrain } : {}),
        ...(visual ? { visual } : {}),
      }),
    ),
    seedVersion: hash(canonicalJson(seed)),
    fixedInstanceIds: [...fixedInstanceIds].sort(),
    ...(terrain ? { terrain } : {}),
    ...(visual ? { visual } : {}),
  };
}
export async function writeAuthoringMetadata(
  world: WorldDefinition,
  manifest: WorldManifest,
  fixedIds: string[],
  directory: string,
  terrainBytes?: Uint8Array,
  visualBytes?: Uint8Array,
) {
  let terrain: PrivateTerrainReference | undefined;
  if (terrainBytes !== undefined) {
    if (terrainBytes.byteLength > PRIVATE_TERRAIN_MAX_BYTES)
      throw new Error('Private terrain byte limit');
    const sha256 = hash(terrainBytes);
    terrain = { file: `private/terrain.${sha256}.json`, sha256 };
  }
  let visual: PrivateTerrainReference | undefined;
  if (visualBytes) {
    if (visualBytes.length > GROUP_RENDER_LIMITS.sourceBytes)
      throw new Error('Private visual byte limit');
    const sha256 = hash(visualBytes);
    visual = { file: `private/visual-source.${sha256}.json`, sha256 };
    await mkdir(resolve(directory, 'private'), { recursive: true });
    await writeFile(resolve(directory, visual.file), visualBytes);
  }
  const metadata = authoringMetadata(world, manifest, fixedIds, terrain, visual);
  if (terrain && terrainBytes) {
    await mkdir(resolve(directory, 'private'), { recursive: true });
    // Write and close the immutable payload before publishing its metadata reference.
    const pending = resolve(directory, 'private/.terrain.tmp');
    await writeFile(pending, terrainBytes);
    await rename(pending, resolve(directory, terrain.file));
  }
  const temporary = resolve(directory, '.authoring.tmp');
  await writeFile(temporary, JSON.stringify(metadata, null, 2) + '\n');
  await rename(temporary, resolve(directory, 'authoring.json'));
}

export * from './partition.js';
export * from './store.js';
export * from './store-publication.js';
