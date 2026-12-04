import { createHash } from 'node:crypto';
import {
  WORLD_FORMAT_VERSION,
  WORLD_RESOURCE_LIMITS,
  GRAPHICS_PACK_LIMITS,
  encodeGraphicsPack,
  canonicalJson,
  validateWorldManifest,
  validateBuildingParts,
  worldManifestIdentity,
  simulationProjection,
  worldCellBounds,
  cellsIntersectingBounds,
  primitiveBounds,
  buildingBounds,
  type GraphicsGroup,
  type BuildingInstance,
  validateGroupRenderParts,
  inspectGroupGlb,
  GROUP_RENDER_LIMITS,
  type WorldGraphics,
  type WorldDefinition,
  type WorldGrid,
  type WorldCell,
  type WorldCellManifest,
  type WorldManifest,
  type BuildingAssetManifest,
  type BuildingPhysicsAsset,
  type Bounds,
  type StaticEntityDefinition,
} from '@su/contracts';

export interface CompiledWorldAsset {
  version: string;
  bounds: Bounds;
  physics: BuildingPhysicsAsset;
  model?: Uint8Array;
  collision: Uint8Array;
  parts: Uint8Array;
}
/** Deterministic format/loader budget failure, distinct from storage and malformed content. */
export class WorldPublicationContentLimitError extends Error {
  constructor(readonly resource: string) {
    super(`World publication content limit: ${resource}`);
    this.name = 'WorldPublicationContentLimitError';
  }
}

export interface WorldPublication {
  manifest: WorldManifest;
  payloads: Map<string, Uint8Array>;
}
export type PublicationStage =
  'validateMs' | 'assetsMs' | 'cellsMs' | 'packsMs' | 'graphicsMs' | 'manifestMs';
export interface WorldPublicationOptions {
  /** The live worker validates parts and assigns the root hash after assembly. */
  partitioned?: boolean;
  /** Optional elapsed-time checkpoints; never included in the publication. */
  onStage?: (stage: PublicationStage) => void;
  /** Explicit transport opt-in; old authored publications remain byte-identical by default. */
  physicsPacks?: boolean;
  generatedSupports?: WorldManifest['generatedSupports'];
  graphics?: { graphics: WorldGraphics; payloads: Map<string, Uint8Array> };
}
export const hash = (input: string | Uint8Array) =>
  createHash('sha256').update(input).digest('hex');
export const jsonBytes = (value: unknown) => new TextEncoder().encode(canonicalJson(value) + '\n');
export const byId = (a: { entityId: string }, b: { entityId: string }) =>
  a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0;

export class PublicationFiles {
  readonly files: Record<string, string> = {};
  readonly payloads = new Map<string, Uint8Array>();
  put = (path: string, bytes: Uint8Array, maxBytes: number, sha = hash(bytes)) => {
    if (bytes.byteLength > maxBytes) throw new WorldPublicationContentLimitError(path);
    this.files[path] = sha;
    this.payloads.set(path, bytes);
    return path;
  };
  retain(path: string, base: WorldPublication) {
    const bytes = base.payloads.get(path);
    if (!bytes || !base.manifest.files[path])
      throw new Error('Missing publication base payload: ' + path);
    this.files[path] = base.manifest.files[path];
    this.payloads.set(path, bytes);
    return path;
  }
}
export function checkWorldLimits(world: WorldDefinition) {
  // Keep the existing format and client budgets; validate before any files or DB are written.
  if (world.buildings.length > 10_000)
    throw new WorldPublicationContentLimitError('world building references');
  if (world.entities.length > 1000)
    throw new WorldPublicationContentLimitError('world static primitives');
  if (
    world.entities.length + world.buildings.length > 16_384 &&
    new Set([...world.entities, ...world.buildings].map((i) => i.entityId)).size > 16_384
  )
    throw new WorldPublicationContentLimitError('unique static instances');
}
export function buildingCells(world: WorldDefinition, grid: WorldGrid, item: BuildingInstance) {
  return cellsIntersectingBounds(
    world.bounds,
    grid,
    buildingBounds(item, world.buildingAssets[item.assetId].bounds),
  );
}
export function assignCells(world: WorldDefinition, grid: WorldGrid) {
  const cells = new Map<string, WorldCell>();
  for (let z = 0; z < grid.rows; z++)
    for (let x = 0; x < grid.columns; x++) {
      const cellId = `${x}_${z}`;
      cells.set(cellId, { formatVersion: 2, cellId, statics: [], buildings: [] });
    }
  for (const item of world.entities) {
    const ids = cellsIntersectingBounds(world.bounds, grid, primitiveBounds(item));
    if (ids.length === 0) throw new Error(`Static outside world: ${item.entityId}`);
    for (const id of ids) cells.get(id)!.statics.push(item as StaticEntityDefinition);
  }
  for (const item of world.buildings) {
    const ids = buildingCells(world, grid, item);
    for (const id of ids) cells.get(id)!.buildings.push(item);
  }
  return cells;
}
export function encodeHeader(world: WorldDefinition, put: PublicationFiles['put']) {
  const { entities: _entities, buildings: _buildings, buildingAssets: _assets, ...header } = world;
  const bytes = jsonBytes(header);
  const sha = hash(bytes);
  return put(`header.${sha}.json`, bytes, WORLD_RESOURCE_LIMITS.headerBytes, sha);
}
export function encodeAsset(
  assetId: string,
  asset: CompiledWorldAsset,
  put: PublicationFiles['put'],
): BuildingAssetManifest {
  const prefix = `assets/${asset.version}`;
  const parts = JSON.parse(new TextDecoder().decode(asset.parts));
  if (parts.tree || parts.renderMode !== undefined) {
    validateBuildingParts(parts);
    if (parts.assetId !== assetId) throw new Error(`Parts asset ID mismatch: ${assetId}`);
  }
  if (!!parts.tree !== (asset.model === undefined))
    throw new Error(`Asset must contain either an instanced tree or a GLB: ${assetId}`);
  return {
    assetId,
    version: asset.version,
    bounds: asset.bounds,
    ...(asset.model === undefined
      ? {}
      : {
          modelFile: put(`${prefix}/model.glb`, asset.model, WORLD_RESOURCE_LIMITS.modelBytes),
        }),
    collisionFile: put(
      `${prefix}/colliders.json`,
      asset.collision,
      WORLD_RESOURCE_LIMITS.collisionBytes,
    ),
    partsFile: put(`${prefix}/parts.json`, asset.parts, WORLD_RESOURCE_LIMITS.partsBytes),
  };
}
export function encodeCell(
  world: WorldDefinition,
  grid: WorldGrid,
  cell: WorldCell,
  put: PublicationFiles['put'],
): WorldCellManifest {
  cell.statics.sort(byId);
  cell.buildings.sort(byId);
  if (cell.buildings.length > 10_000)
    throw new WorldPublicationContentLimitError(`cell ${cell.cellId} building references`);
  const bytes = jsonBytes(cell);
  const hashValue = hash(bytes);
  return {
    cellId: cell.cellId,
    file: put(
      `cells/${cell.cellId}.${hashValue}.json`,
      bytes,
      WORLD_RESOURCE_LIMITS.cellBytes,
      hashValue,
    ),
    bounds: worldCellBounds(world.bounds, grid, cell.cellId),
    assetIds: [...new Set(cell.buildings.map((building) => building.assetId))].sort(),
  };
}
export function buildPack(
  paths: string[],
  kind: 'graphics' | 'physics',
  { put, payloads }: PublicationFiles,
) {
  const packedPaths: string[] = [];
  let pending: [string, Uint8Array][] = [];
  let pendingBytes = 10; // magic, header length, JSON brackets
  const flush = () => {
    if (!pending.length) return;
    const packed = encodeGraphicsPack(pending);
    const path = put(`${kind}/${hash(packed)}.pack`, packed, GRAPHICS_PACK_LIMITS.bytes);
    packedPaths.push(path);
    pending = [];
    pendingBytes = 10;
  };
  for (const path of paths) {
    const resource = payloads.get(path)!;
    const entryBytes = resource.length + JSON.stringify([path, resource.length]).length + 1;
    if (entryBytes + 10 > GRAPHICS_PACK_LIMITS.bytes) continue;
    if (
      pendingBytes + entryBytes > GRAPHICS_PACK_LIMITS.bytes ||
      pending.length >= GRAPHICS_PACK_LIMITS.entries
    )
      flush();
    pending.push([path, resource]);
    pendingBytes += entryBytes;
  }
  flush();
  return packedPaths;
}
export function inspectGraphics(
  group: GraphicsGroup,
  payloads: Map<string, Uint8Array>,
  put: PublicationFiles['put'],
) {
  const stats = { geometryBytes: 0, triangles: 0, drawUnits: 0 };
  for (const resource of group.far.resources) {
    const partsBytes = payloads.get(resource.partsFile),
      model = payloads.get(resource.modelFile);
    if (!partsBytes || !model) throw new Error('Missing HLOD resources');
    const parts = validateGroupRenderParts(
      JSON.parse(new TextDecoder().decode(partsBytes)),
      group.groupId,
    );
    const inspected = inspectGroupGlb(model, parts);
    for (const key of ['geometryBytes', 'triangles', 'drawUnits'] as const)
      stats[key] += inspected[key];
    for (const [path, limit] of [
      [resource.modelFile, GROUP_RENDER_LIMITS.modelBytes],
      [resource.partsFile, GROUP_RENDER_LIMITS.partsBytes],
    ] as const) {
      const bytes = payloads.get(path);
      if (!bytes) throw new Error(`Missing HLOD payload: ${path}`);
      put(path, bytes, limit);
    }
  }
  for (const key of ['geometryBytes', 'triangles', 'drawUnits'] as const)
    if (stats[key] !== group.far[key])
      throw new Error(`HLOD statistics mismatch: ${group.groupId}/${key}`);
}
export function assembleManifest(
  world: WorldDefinition,
  grid: WorldGrid,
  worldFile: string,
  cellEntries: WorldCellManifest[],
  assets: WorldManifest['assets'],
  files: WorldManifest['files'],
  options: WorldPublicationOptions,
) {
  const manifest: WorldManifest = {
    formatVersion: WORLD_FORMAT_VERSION,
    worldId: world.worldId,
    worldFile,
    mapVersion: '0'.repeat(64),
    simulationConfigHash: hash(canonicalJson(simulationProjection(world))),
    bounds: world.bounds,
    grid,
    cells: cellEntries,
    assets,
    files,
    ...(options.graphics ? { graphics: options.graphics.graphics } : {}),
    ...(options.generatedSupports && Object.keys(options.generatedSupports).length
      ? { generatedSupports: options.generatedSupports }
      : {}),
  };
  if (!options.partitioned) {
    manifest.mapVersion = hash(canonicalJson(worldManifestIdentity(manifest)));
    validateWorldManifest(manifest);
  }
  return manifest;
}
