import {
  validateGraphicsCoverage,
  validateWorld,
  validateWorldBuildingPlacements,
  validateBuildingPhysicsAsset,
  type WorldCell,
  type WorldCellManifest,
  type WorldDefinition,
  type WorldGrid,
  type WorldManifest,
} from '@su/contracts';
import {
  PublicationFiles,
  assembleManifest,
  assignCells,
  buildingCells,
  buildPack,
  checkWorldLimits,
  encodeAsset,
  encodeCell,
  encodeHeader,
  inspectGraphics,
  type CompiledWorldAsset,
  type WorldPublication,
  type WorldPublicationOptions,
} from './publication.js';

type Pack = { paths: string[]; packed: string[] };
type PackedGroup = { graphics: Pack; physics?: Pack };

function updateCells(base: PublicationState, world: WorldDefinition, ids: ReadonlySet<string>) {
  const cells = new Map(base.cells);
  const touched = new Set<string>();
  const edit = (id: string) => {
    if (!touched.has(id)) {
      const cell = cells.get(id)!;
      cells.set(id, {
        ...cell,
        statics: [...cell.statics],
        buildings: cell.buildings.filter((i) => !ids.has(i.entityId)),
      });
      touched.add(id);
    }
    return cells.get(id)!;
  };
  for (const id of ids) {
    const before = base.instances.get(id);
    if (before) for (const cell of buildingCells(base.world, base.grid, before)) edit(cell);
  }
  const changed = world.buildings.filter((i) => ids.has(i.entityId));
  validateWorldBuildingPlacements({ ...world, buildings: changed });
  for (const item of changed) {
    const asset = world.buildingAssets[item.assetId];
    if (asset !== base.world.buildingAssets[item.assetId]) {
      validateBuildingPhysicsAsset(asset);
      if (asset.assetId !== item.assetId) throw new Error('Physics asset key disagrees');
    }
    for (const id of buildingCells(world, base.grid, item)) edit(id).buildings.push(item);
  }
  return cells;
}

function assetMemberships(entries: Map<string, WorldCellManifest>, base?: PublicationState) {
  const memberships = new Map(base?.memberships);
  const changed = new Map<string, Set<string>>();
  const owners = (assetId: string) => {
    let ids = changed.get(assetId);
    if (!ids) changed.set(assetId, (ids = new Set(memberships.get(assetId))));
    return ids;
  };
  for (const [id, cell] of entries) {
    const old = base?.entries.get(id);
    if (old === cell) continue;
    for (const asset of old?.assetIds ?? []) owners(asset).delete(id);
    for (const asset of cell.assetIds) owners(asset).add(id);
  }
  const order = new Map([...entries.keys()].map((id, i) => [id, i]));
  for (const [id, cells] of changed) {
    if (cells.size)
      memberships.set(
        id,
        [...cells].sort((a, b) => order.get(a)! - order.get(b)!),
      );
    else memberships.delete(id);
  }
  return memberships;
}

function preparePacks(
  entries: Map<string, WorldCellManifest>,
  memberships: Map<string, string[]>,
  assets: WorldManifest['assets'],
  files: PublicationFiles,
  physics: boolean,
  base?: PublicationState,
) {
  const cells = new Map([...entries].map(([id, c]) => [id, { ...c }]));
  const groups = new Map<string, { owners: string[]; assets: string[] }>();
  // The format orders packs by the first asset encountered in row-major cell order.
  for (const cell of cells.values())
    for (const id of cell.assetIds) {
      const owners = memberships.get(id)!;
      if (owners[0] !== cell.cellId) continue;
      const key = owners.join(',');
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { owners, assets: [] }));
      group.assets.push(id);
    }
  const packs = new Map<string, PackedGroup>();
  for (const [key, group] of groups) {
    const ids = group.assets.sort();
    const pack = (kind: 'graphics' | 'physics', paths: string[]): Pack => {
      const old = base?.packs.get(key)?.[kind];
      let packed: string[];
      if (
        old &&
        old.paths.length === paths.length &&
        old.paths.every(
          (p, i) => p === paths[i] && base!.publication.manifest.files[p] === files.files[p],
        )
      ) {
        packed = old.packed;
        for (const path of packed) files.retain(path, base!.publication);
      } else packed = buildPack(paths, kind, files);
      const field = kind === 'physics' ? 'physicsPacks' : 'graphicsPacks';
      for (const owner of group.owners) {
        const cell = cells.get(owner)!;
        for (const path of packed) {
          const list = (cell[field] ??= []);
          if (!list.includes(path)) list.push(path);
        }
      }
      return { paths, packed };
    };
    const graphics = pack('graphics', [
      ...new Set(
        ids.flatMap((id) => {
          const a = assets[id];
          return a.modelFile ? [a.modelFile, a.partsFile] : [a.partsFile];
        }),
      ),
    ]);
    const entry: PackedGroup = { graphics };
    if (physics)
      entry.physics = pack('physics', [...new Set(ids.map((id) => assets[id].collisionFile))]);
    packs.set(key, entry);
  }
  return { packs, cells: [...cells.values()] };
}

/** A validated immutable publication. A successor shares unchanged cell, pack and asset bytes. */
export class PublicationState {
  readonly instances: Map<string, WorldDefinition['buildings'][number]>;
  private constructor(
    readonly world: WorldDefinition,
    readonly grid: WorldGrid,
    readonly compiled: Record<string, CompiledWorldAsset>,
    readonly cells: Map<string, WorldCell>,
    readonly entries: Map<string, WorldCellManifest>,
    readonly memberships: Map<string, string[]>,
    readonly packs: Map<string, PackedGroup>,
    readonly publication: WorldPublication,
  ) {
    this.instances = new Map(world.buildings.map((i) => [i.entityId, i]));
  }

  static build(
    world: WorldDefinition,
    grid: WorldGrid,
    compiled: Record<string, CompiledWorldAsset>,
    options: WorldPublicationOptions = {},
  ) {
    return PublicationState.prepare(world, grid, compiled, options);
  }
  applyChange(
    world: WorldDefinition,
    compiled: Record<string, CompiledWorldAsset>,
    ids: ReadonlySet<string>,
    options: WorldPublicationOptions,
  ) {
    for (const key of Object.keys(this.world) as (keyof WorldDefinition)[]) {
      if (key !== 'buildings' && key !== 'buildingAssets' && this.world[key] !== world[key])
        throw new Error('Changed immutable world header: ' + key);
    }
    const retained = new Set(this.instances.keys());
    for (const i of world.buildings) {
      if (!ids.has(i.entityId) && this.instances.get(i.entityId) !== i)
        throw new Error('Unlisted building change: ' + i.entityId);
      retained.delete(i.entityId);
    }
    for (const id of retained)
      if (!ids.has(id)) throw new Error('Unlisted building removal: ' + id);
    for (const id of new Set([...Object.keys(this.compiled), ...Object.keys(compiled)]))
      if (!ids.has(id) && this.compiled[id] !== compiled[id])
        throw new Error('Unlisted asset change: ' + id);
    return PublicationState.prepare(world, this.grid, compiled, options, { base: this, ids });
  }
  private static prepare(
    world: WorldDefinition,
    grid: WorldGrid,
    compiled: Record<string, CompiledWorldAsset>,
    options: WorldPublicationOptions,
    change?: { base: PublicationState; ids: ReadonlySet<string> },
  ) {
    const base = change?.base;
    checkWorldLimits(world);
    if (!base) validateWorld(world);
    options.onStage?.('validateMs');
    const cells = change ? updateCells(change.base, world, change.ids) : assignCells(world, grid);
    options.onStage?.('cellsMs');
    const files = new PublicationFiles(options.source);
    const worldFile = base
      ? files.retain(base.publication.manifest.worldFile, base.publication)
      : encodeHeader(world, files.put);
    const assets: WorldManifest['assets'] = {};
    for (const id of Object.keys(compiled).sort()) {
      if (base && base.compiled[id] === compiled[id]) {
        const asset = (assets[id] = base.publication.manifest.assets[id]);
        for (const p of [asset.modelFile, asset.collisionFile, asset.partsFile])
          if (p) files.retain(p, base.publication);
      } else assets[id] = encodeAsset(id, compiled[id], files.put);
    }
    options.onStage?.('assetsMs');
    const entries = new Map<string, WorldCellManifest>();
    for (const [id, cell] of cells) {
      if (base && cell === base.cells.get(id)) {
        const entry = base.entries.get(id)!;
        entries.set(id, entry);
        files.retain(entry.file, base.publication);
      } else entries.set(id, encodeCell(world, grid, cell, files.put));
    }
    options.onStage?.('cellsMs');
    const memberships = assetMemberships(entries, base);
    const packed = preparePacks(entries, memberships, assets, files, !!options.physicsPacks, base);
    options.onStage?.('packsMs');
    if (options.graphics) {
      const { graphics, payloads } = options.graphics;
      if (!base) validateGraphicsCoverage(world, grid, graphics.groups);
      const old = new Map(
        base?.publication.manifest.graphics?.groups.map((g) => [g.groupId, g.version]),
      );
      for (const group of graphics.groups) {
        if (base && old.get(group.groupId) === group.version) {
          for (const r of group.far.resources) {
            files.retain(r.modelFile, base.publication);
            files.retain(r.partsFile, base.publication);
          }
        } else inspectGraphics(group, payloads, files.put);
      }
    }
    options.onStage?.('graphicsMs');
    const manifest = assembleManifest(
      world,
      grid,
      worldFile,
      packed.cells,
      assets,
      files.files,
      options,
    );
    options.onStage?.('manifestMs');
    return new PublicationState(world, grid, compiled, cells, entries, memberships, packed.packs, {
      manifest,
      payloads: files.payloads,
      ...(files.stored ? { stored: files.stored } : {}),
    });
  }
}

export function createWorldPublication(
  world: WorldDefinition,
  grid: WorldGrid,
  compiled: Record<string, CompiledWorldAsset>,
  options: WorldPublicationOptions = {},
) {
  return PublicationState.build(world, grid, compiled, options).publication;
}
