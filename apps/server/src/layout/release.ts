import {
  VisualGroupBuilder,
  validateVisualSource,
  visualTemplate,
  type VisualSource,
  type PreparedGraphics,
} from '@su/visual-build';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  canonicalJson,
  GROUP_RENDER_LIMITS,
  MAX_EDITABLE_STATIC_INSTANCES,
  validateWorldBuildingPlacements,
  type StaticObjectInstance,
  type WorldLayoutSnapshot,
  type WorldDefinition,
  type BuildingInstance,
  type BuildingPhysicsAsset,
} from '@su/contracts';
import {
  authoringMetadata,
  PublicationState,
  type WorldPublication,
  WorldPublicationContentLimitError,
  hash,
  PRIVATE_TERRAIN_MAX_BYTES,
  validatePrivateTerrainReference,
  validatePrivateVisualReference,
  type AuthoringMetadata,
  type CompiledWorldAsset,
  type PublicationStage,
  type PublicationSource,
} from '@su/world-release';
import {
  validateTerrainPrivateData,
  validateTerrainCoverage,
  type TerrainPrivateData,
} from '@su/terrain-build/private-data';
import { compileGeneratedAsset } from '@su/terrain-build/assets';
import { generateSupportAssets, selectSupportRule } from '@su/terrain-build/supports';
import { readWorldDirectory } from '../world-bundle.js';

export async function readAuthoringRelease(directory: string) {
  const { manifest, definition } = await readWorldDirectory(directory);
  const metadata: AuthoringMetadata = JSON.parse(
    await readFile(resolve(directory, 'authoring.json'), 'utf8'),
  );
  if (
    !metadata ||
    metadata.formatVersion !== 2 ||
    !Array.isArray(metadata.fixedInstanceIds) ||
    canonicalJson(metadata) !==
      canonicalJson(
        authoringMetadata(
          definition,
          manifest,
          metadata.fixedInstanceIds,
          metadata.terrain,
          metadata.visual,
        ),
      )
  )
    throw new Error('Invalid authored release metadata. Run pnpm world:build.');
  let terrain: TerrainPrivateData | undefined;
  if (metadata.terrain !== undefined) {
    const reference = validatePrivateTerrainReference(metadata.terrain);
    const path = resolve(directory, reference.file);
    if ((await stat(path)).size > PRIVATE_TERRAIN_MAX_BYTES)
      throw new Error('Private terrain byte limit');
    const bytes = await readFile(path);
    if (bytes.byteLength > PRIVATE_TERRAIN_MAX_BYTES || hash(bytes) !== reference.sha256)
      throw new Error('Private terrain hash mismatch');
    terrain = validateTerrainPrivateData(JSON.parse(bytes.toString('utf8')));
    if (terrain.worldId !== manifest.worldId) throw new Error('Private terrain world mismatch');
    validateTerrainCoverage(terrain.grid, manifest.bounds);
    const owners = new Map(definition.buildings.map((b) => [b.entityId, b.assetId]));
    const fixed = new Set(metadata.fixedInstanceIds);
    const fixedAssets = new Set(
      definition.buildings.filter((b) => fixed.has(b.entityId)).map((b) => b.assetId),
    );
    for (const support of terrain.supports) {
      // The lab's v1 foundations are authored fixed geometry. V2 rules are inputs
      // for editable owners, including instances created after this release.
      if (support.kind === 'rectangle-v1' && owners.get(support.ownerId) !== support.assetId)
        throw new Error(`Unknown terrain support owner: ${support.ownerId}`);
      if (
        support.kind !== 'rectangle-v1' &&
        (!Object.hasOwn(manifest.assets, support.assetId) || fixedAssets.has(support.assetId))
      )
        throw new Error(`Terrain support requires an editable model: ${support.assetId}`);
    }
  }
  let visual: VisualSource | undefined;
  if (metadata.visual) {
    const ref = validatePrivateVisualReference(metadata.visual);
    const path = resolve(directory, ref.file);
    if ((await stat(path)).size > GROUP_RENDER_LIMITS.sourceBytes)
      throw new Error('Private visual byte limit');
    const bytes = await readFile(path);
    if (bytes.length > GROUP_RENDER_LIMITS.sourceBytes || hash(bytes) !== ref.sha256)
      throw new Error('Private visual hash mismatch');
    visual = validateVisualSource(JSON.parse(bytes.toString('utf8')), manifest.worldId);
    if (manifest.graphics?.sourceVersion !== ref.sha256)
      throw new Error('Public/private visual identity mismatch');
  } else if (manifest.graphics) throw new Error('Missing private visual source');
  const fixed = new Set(metadata.fixedInstanceIds);
  const seed: StaticObjectInstance[] = definition.buildings
    .filter((i) => !fixed.has(i.entityId))
    .map((i) => ({ ...i, instanceRevision: 1, enabled: true }));
  return { manifest, definition, metadata, seed, terrain, visual, directory: resolve(directory) };
}
export type AuthoringRelease = Awaited<ReturnType<typeof readAuthoringRelease>>;
export function editableStaticAssetIds(release: AuthoringRelease): string[] {
  const fixed = new Set(release.metadata.fixedInstanceIds);
  const fixedAssets = new Set(
    release.definition.buildings.filter((i) => fixed.has(i.entityId)).map((i) => i.assetId),
  );
  return Object.keys(release.manifest.assets)
    .filter((id) => !fixedAssets.has(id))
    .sort();
}
export function layoutHash(snapshot: WorldLayoutSnapshot) {
  return hash(
    canonicalJson({
      assetReleaseVersion: snapshot.assetReleaseVersion,
      instances: snapshot.instances
        .filter((i) => i.enabled)
        .map(({ instanceRevision: _r, enabled: _e, ...instance }) => instance)
        .sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0)),
    }),
  );
}
/** Stable identity; geometry/resource versions change independently with accepted poses. */
export function terrainSupportId(worldId: string, ownerId: string, role: string) {
  return `support-${hash(canonicalJson({ worldId, ownerId, role }))}`;
}
/** Offline callers re-read source files, while a worker can pin one verified release. */
export async function createLayoutPublication(
  release: AuthoringRelease,
  snapshot: WorldLayoutSnapshot,
  mode: 'startup' | 'full' = 'full',
) {
  const source = mode === 'startup' ? publicationSource(release) : undefined;
  const { world, publication, hash } = await prepareLayoutPublication(release, snapshot, {
    load: async () =>
      source ? openCompiledLayoutAssets(release, source) : readCompiledLayoutAssets(release),
    source,
  });
  return { world, publication, hash };
}
type StageCheckpoint = (stage: PublicationStage | 'supportsMs') => void;
type CachedSupport = {
  signature: string;
  rule: NonNullable<ReturnType<typeof selectSupportRule>>;
  assets: { compiled: CompiledWorldAsset; visual: ReturnType<typeof visualTemplate> }[];
};
export interface PublishedLayout {
  snapshot: WorldLayoutSnapshot;
  world: WorldDefinition;
  hash: string;
  state: PublicationState;
  publication: WorldPublication;
  visualDerived: Record<string, ReturnType<typeof visualTemplate>>;
}
type LiveChange = {
  base: PublishedLayout;
  owner: StaticObjectInstance;
  ids: ReadonlySet<string>;
  reuse?: PublishedLayout;
  partitioned?: boolean;
};
export function createReleaseLayoutPublisher(
  release: AuthoringRelease,
  graphics?: PreparedGraphics,
) {
  let assets: Promise<Record<string, CompiledWorldAsset>> | undefined;
  const graphicsBuilder = new VisualGroupBuilder();
  if (graphics) graphicsBuilder.seed(graphics.graphics, graphics.payloads);
  const supportCache = new Map<string, CachedSupport>();
  return (snapshot: WorldLayoutSnapshot, onStage?: StageCheckpoint, change?: LiveChange) =>
    prepareLayoutPublication(
      release,
      snapshot,
      { load: () => (assets ??= readCompiledLayoutAssets(release)) },
      graphicsBuilder,
      supportCache,
      onStage,
      change,
    );
}
async function prepareLayoutPublication(
  release: AuthoringRelease,
  snapshot: WorldLayoutSnapshot,
  compiledAssets: {
    load: () => Promise<Record<string, CompiledWorldAsset>>;
    source?: PublicationSource;
  },
  graphicsBuilder = new VisualGroupBuilder(),
  supportCache = new Map<string, CachedSupport>(),
  onStage?: StageCheckpoint,
  change?: LiveChange,
): Promise<PublishedLayout> {
  if (
    snapshot.formatVersion !== 1 ||
    !Array.isArray(snapshot.instances) ||
    !Number.isInteger(snapshot.revision) ||
    snapshot.revision < 1 ||
    snapshot.revision > 2147483647 ||
    !/^[a-f0-9]{64}$/.test(snapshot.seedVersion)
  )
    throw new Error('Invalid layout snapshot');
  if (snapshot.instances.length > MAX_EDITABLE_STATIC_INSTANCES)
    throw new WorldPublicationContentLimitError('editable static instances');
  const reserved = new Set([
    ...release.metadata.fixedInstanceIds,
    ...release.definition.entities.map((i) => i.entityId),
  ]);
  const ids = new Set<string>();
  const prior = change && new Map(change.base.snapshot.instances.map((i) => [i.entityId, i]));
  const edited = change?.owner.entityId;
  // A reused map may have the same visible geometry but different disabled rows.
  // Only the validated records of this exact base may skip placement validation.
  if (change && snapshot.revision !== change.base.snapshot.revision + 1)
    throw new Error('Incremental snapshot revision mismatch');
  const editableAssets = new Set(editableStaticAssetIds(release));
  for (const instance of snapshot.instances) {
    if (reserved.has(instance.entityId) || ids.has(instance.entityId))
      throw new Error(`Reserved/duplicate static ID: ${instance.entityId}`);
    ids.add(instance.entityId);
    if (prior && instance.entityId !== edited) {
      if (!isDeepStrictEqual(prior.get(instance.entityId), instance))
        throw new Error('Unlisted snapshot change: ' + instance.entityId);
      prior.delete(instance.entityId);
      continue;
    }
    if (
      !Number.isSafeInteger(instance.instanceRevision) ||
      instance.instanceRevision < 1 ||
      instance.instanceRevision > 2147483647 ||
      typeof instance.enabled !== 'boolean'
    )
      throw new Error('Invalid static instance revision or enabled state');
    const q = instance.rotation;
    if (
      !q ||
      !Number.isFinite(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w) ||
      Math.abs(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w - 1) >= 0.000001
    )
      throw new Error('Static rotation must be a finite unit quaternion');
    if (!editableAssets.has(instance.assetId))
      throw new Error(`Unknown static asset: ${instance.assetId}`);
  }
  if (prior) {
    prior.delete(edited!);
    if (prior.size) throw new Error('Unlisted snapshot removal');
  }
  if (
    snapshot.worldId !== release.definition.worldId ||
    snapshot.assetReleaseVersion !== release.metadata.assetReleaseVersion
  )
    throw new Error('Layout belongs to a different world or asset release');
  const ownersToBuild = change
    ? snapshot.instances.filter((i) => i.entityId === edited)
    : snapshot.instances;
  const instances = ownersToBuild.map(({ instanceRevision: _r, enabled: _e, ...i }) => i);
  // Disabled records must still have valid references, transforms and containing world bounds.
  if (release.metadata.fixedInstanceIds.length + snapshot.instances.length > 10_000)
    throw new WorldPublicationContentLimitError('world building references');
  const retained = change
    ? change.base.world.buildings.filter((i) => !change.ids.has(i.entityId))
    : release.definition.buildings.filter((i) => reserved.has(i.entityId));
  validateWorldBuildingPlacements({
    ...release.definition,
    buildings: change ? instances : [...retained, ...instances],
  });
  onStage?.('validateMs');
  const nextHash = layoutHash(snapshot);
  onStage?.('manifestMs');
  const reuse = change?.reuse;
  if (reuse?.hash === nextHash) {
    // layoutHash includes the sealed release and every active pose. Disabled
    // records were validated above and must not reserve a generated ID either.
    if (Object.keys(reuse.publication.manifest.generatedSupports ?? {}).some((id) => ids.has(id)))
      throw new Error('Reserved/duplicate terrain support ID');
    return { ...reuse, snapshot };
  }
  const world = {
    ...release.definition,
    buildingAssets: { ...(change?.base.world.buildingAssets ?? release.definition.buildingAssets) },
    buildings: [...retained, ...instances.filter((_, n) => ownersToBuild[n].enabled)],
  };
  const assets = { ...(change?.base.state.compiled ?? (await compiledAssets.load())) };
  onStage?.('assetsMs');
  const visualDerived: PublishedLayout['visualDerived'] = { ...change?.base.visualDerived };
  const generatedSupports: NonNullable<WorldPublication['manifest']['generatedSupports']> = {
    ...change?.base.publication.manifest.generatedSupports,
  };
  if (change) {
    if (generatedSupports[edited!]) throw new Error('Reserved generated owner ID');
    for (const id of change.ids) {
      if (generatedSupports[id]?.ownerId !== edited) continue;
      delete generatedSupports[id];
      delete assets[id];
      delete world.buildingAssets[id];
      delete visualDerived[id];
    }
  }
  const nextSupportCache = new Map<string, CachedSupport>();
  // Start from the immutable authored release every time. Dynamic supports are
  // never source buildings, DB rows or editable catalog entries, so disabling,
  // deleting or changing a model cannot retain an earlier generated resource.
  if (release.terrain?.formatVersion === 2) {
    const usedIds = new Set([...reserved, ...ids, ...Object.keys(assets)]);
    const owners = ownersToBuild
      .filter((instance) => instance.enabled)
      .slice()
      .sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
    for (const owner of owners) {
      const rule = selectSupportRule(release.terrain.supports, owner);
      if (!rule) continue;
      const derivedIds = {
        foundation: terrainSupportId(world.worldId, owner.entityId, 'foundation'),
        approaches: Object.fromEntries(
          (rule.approaches ?? []).map((approach) => [
            approach.id,
            terrainSupportId(world.worldId, owner.entityId, `approach:${approach.id}`),
          ]),
        ),
      };
      for (const id of [derivedIds.foundation, ...Object.values(derivedIds.approaches)]) {
        if (usedIds.has(id)) throw new Error(`Reserved/duplicate terrain support ID: ${id}`);
        usedIds.add(id);
      }
      const signature = canonicalJson({
        assetId: owner.assetId,
        position: owner.position,
        rotation: owner.rotation,
      });
      let cached = supportCache.get(owner.entityId);
      if (cached?.signature !== signature || cached.rule !== rule) {
        const generated: ReturnType<typeof generateSupportAssets> = (() => {
          try {
            return generateSupportAssets(release.terrain!.grid, rule, owner, derivedIds);
          } catch (error) {
            throw new Error(
              `Terrain support for ${owner.entityId} (${owner.assetId}): ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
        })();
        cached = {
          signature,
          rule,
          assets: generated.map(({ asset }) => ({
            compiled: compileGeneratedAsset(asset.physics.assetId, asset),
            visual: visualTemplate('support', asset.parts),
          })),
        };
      }
      nextSupportCache.set(owner.entityId, cached);
      for (const [id, role] of [
        [derivedIds.foundation, 'foundation'],
        ...Object.entries(derivedIds.approaches).map(([role, id]) => [id, `approach:${role}`]),
      ])
        generatedSupports[id] = { ownerId: owner.entityId, role };
      for (const { compiled, visual } of cached.assets) {
        const assetId = compiled.physics.assetId;
        assets[assetId] = compiled;
        visualDerived[assetId] = visual;
        world.buildingAssets[assetId] = compiled.physics;
        world.buildings.push({
          entityId: assetId,
          assetId,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        });
      }
    }
  }
  world.buildings.sort((a, b) => a.entityId.localeCompare(b.entityId));
  onStage?.('supportsMs');
  const physicsPacks = release.manifest.cells.some((cell) => cell.physicsPacks?.length);
  const graphics = release.visual
    ? graphicsBuilder.build(
        world,
        release.manifest.grid,
        release.visual,
        release.metadata.visual!.sha256,
        visualDerived,
        change?.base.publication.manifest.graphics
          ? {
              ids: change.ids,
              base: {
                graphics: change.base.publication.manifest.graphics,
                payloads: change.base.publication.payloads,
              },
            }
          : undefined,
      )
    : undefined;
  onStage?.('graphicsMs');
  const options = {
    source: compiledAssets.source,
    partitioned: change?.partitioned,
    onStage,
    physicsPacks,
    graphics,
    ...(Object.keys(generatedSupports).length
      ? {
          generatedSupports: change
            ? Object.fromEntries(
                Object.entries(generatedSupports).sort(([, a], [, b]) =>
                  a.ownerId < b.ownerId ? -1 : a.ownerId > b.ownerId ? 1 : 0,
                ),
              )
            : generatedSupports,
        }
      : {}),
  };
  const state = change
    ? change.base.state.applyChange(world, assets, change.ids, options)
    : PublicationState.build(world, release.manifest.grid, assets, options);
  supportCache.clear();
  for (const [id, value] of nextSupportCache) supportCache.set(id, value);
  return {
    world,
    snapshot,
    state,
    visualDerived,
    publication: state.publication,
    hash: nextHash,
  };
}

function publicationSource(release: AuthoringRelease): PublicationSource {
  const { directory, manifest } = release;
  return {
    files: manifest.files,
    read(path) {
      const bytes = readFileSync(resolve(directory, path));
      if (hash(bytes) !== manifest.files[path])
        throw new Error(`World resource changed during preparation: ${path}`);
      return bytes;
    },
  };
}

// PublicationState builds synchronously before the room starts. Only the current
// asset or pack needs its source bytes. Never pin these readers in the live worker.
function openCompiledLayoutAssets(release: AuthoringRelease, source: PublicationSource) {
  const assets: Record<string, CompiledWorldAsset> = {};
  for (const [id, descriptor] of Object.entries(release.manifest.assets))
    assets[id] = {
      version: descriptor.version,
      bounds: descriptor.bounds,
      physics: release.definition.buildingAssets[id],
      get model() {
        return descriptor.modelFile ? source.read(descriptor.modelFile) : undefined;
      },
      get collision() {
        return source.read(descriptor.collisionFile);
      },
      get parts() {
        return source.read(descriptor.partsFile);
      },
    };
  return assets;
}

async function readCompiledLayoutAssets(release: AuthoringRelease) {
  const read = async (path: string) => {
    const bytes = await readFile(resolve(release.directory, path));
    if (hash(bytes) !== release.manifest.files[path])
      throw new Error(`World resource changed during preparation: ${path}`);
    return bytes;
  };
  const assets: Record<string, CompiledWorldAsset> = {};
  const entries = Object.entries(release.manifest.assets);
  let cursor = 0;
  const load = async () => {
    while (cursor < entries.length) {
      const [id, descriptor] = entries[cursor++];
      const [model, collision, parts] = await Promise.all([
        descriptor.modelFile ? read(descriptor.modelFile) : undefined,
        read(descriptor.collisionFile),
        read(descriptor.partsFile),
      ]);
      assets[id] = {
        version: descriptor.version,
        bounds: descriptor.bounds,
        physics: release.definition.buildingAssets[id],
        model,
        collision,
        parts,
      };
    }
  };
  await Promise.all(Array.from({ length: 8 }, load));
  return assets;
}

/** Only the changed owner and its declared generated collision geometry cross the worker boundary. */
export interface StaticLayoutGeometryDelta {
  removedIds: string[];
  buildings: BuildingInstance[];
  assets: Record<string, BuildingPhysicsAsset>;
}
/** Assemble the same world as the publisher without regenerating terrain meshes or GLB payloads. */
export function applyPreparedLayoutDelta(
  release: AuthoringRelease,
  snapshot: WorldLayoutSnapshot,
  current: WorldDefinition,
  delta: StaticLayoutGeometryDelta,
): WorldDefinition {
  const priorBuildings = new Map(current.buildings.map((i) => [i.entityId, i]));
  const fixed = new Set(release.metadata.fixedInstanceIds);
  const owners = new Set(snapshot.instances.map((i) => i.entityId));
  const removed = new Set(delta.removedIds);
  const derived = [
    ...current.buildings.filter(
      (i) => !fixed.has(i.entityId) && !owners.has(i.entityId) && !removed.has(i.entityId),
    ),
    ...delta.buildings.filter((i) => !fixed.has(i.entityId) && !owners.has(i.entityId)),
  ];
  const buildingAssets = { ...release.definition.buildingAssets };
  for (const instance of derived) {
    const asset = delta.assets[instance.assetId] ?? current.buildingAssets[instance.assetId];
    if (!asset) throw new Error(`Missing prepared terrain asset: ${instance.assetId}`);
    buildingAssets[instance.assetId] = asset;
  }
  return {
    ...release.definition,
    buildingAssets,
    buildings: [
      ...release.definition.buildings.filter((i) => fixed.has(i.entityId)),
      ...snapshot.instances
        .filter((i) => i.enabled)
        .map(({ instanceRevision: _r, enabled: _e, ...instance }) => {
          const prior = priorBuildings.get(instance.entityId);
          // Keep the validated object only when *every* own field matches this snapshot.
          // A changed pose or sourceRef still reaches the independent static-change guard.
          const keys = Object.keys(instance) as (keyof BuildingInstance)[];
          return prior &&
            keys.length === Object.keys(prior).length &&
            keys.every((key) => Object.hasOwn(prior, key) && prior[key] === instance[key])
            ? prior
            : instance;
        }),
      ...derived,
    ].sort((a, b) => a.entityId.localeCompare(b.entityId)),
  };
}
