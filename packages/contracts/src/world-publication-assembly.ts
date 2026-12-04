import type { WorldManifest, WorldCellManifest } from './world-types.js';
import { worldCellBounds } from './world-grid.js';
import { canonicalJson } from './world.js';
import { registerAssembledManifest } from './world-bundle.js';
import { graphicsGroupIdentity } from './graphics-groups.js';
import {
  assetPaths,
  checkPublication,
  validateCatalogPart,
  validateCellPart,
  validatePublicationRoot,
  publicationBaseIdentity,
  validSha,
  partPath,
  bundlePath,
  type WorldCellPart,
  type WorldCatalogPart,
  type WorldPublicationRoot,
} from './world-publication-format.js';

export interface ChangedPart {
  index: number;
  sha: string;
  part: WorldCellPart;
}
export interface PublicationDelta {
  from: WorldManifest;
  to: WorldManifest;
  changedCellIds: string[];
  changedGroupIds: string[];
}
function supportIdentity(p: WorldCellPart, id: string) {
  const a = p.assets[id];
  return a ? canonicalJson([p.supports[id], a, ...assetPaths(a).map((path) => p.files[path])]) : '';
}
export function diffPublicationCells(before: WorldCellPart, after: WorldCellPart) {
  return (
    before.files[before.cell.file] !== after.files[after.cell.file] ||
    canonicalJson(before.cell.assetIds) !== canonicalJson(after.cell.assetIds) ||
    [...new Set([...Object.keys(before.supports), ...Object.keys(after.supports)])].some(
      (id) => supportIdentity(before, id) !== supportIdentity(after, id),
    )
  );
}
function adjust<K>(counts: Map<K, number>, key: K, amount: number) {
  const n = (counts.get(key) ?? 0) + amount;
  if (n) counts.set(key, n);
  else counts.delete(key);
  return n;
}
export class AssembledPublication {
  readonly manifest: WorldManifest;
  readonly parts: WorldCellPart[];
  readonly addedObjects: string[];
  readonly releasedObjects: string[];
  readonly diffMs: number;
  readonly delta?: PublicationDelta;
  readonly changedIndices: number[];
  private readonly paths: Map<string, number>;
  private readonly supports: Map<string, number>;
  private readonly roles: Map<string, string>;
  private readonly members: Map<string, string>;
  readonly objects: ReadonlyMap<string, number>;
  private readonly transport: Map<string, string>;

  private constructor(
    readonly rootSha: string,
    readonly root: WorldPublicationRoot,
    readonly catalog: WorldCatalogPart,
    changes: ChangedPart[],
    previous?: AssembledPublication,
  ) {
    checkPublication(validSha(rootSha), 'root hash');
    validatePublicationRoot(root);
    const old = previous?.manifest;
    if (previous)
      checkPublication(
        publicationBaseIdentity(root) === publicationBaseIdentity(previous.root),
        'incompatible publication base',
      );
    else validateCatalogPart(catalog, root);
    const files: WorldManifest['files'] = Object.assign(
      Object.create(null),
      old?.files ?? catalog.files,
    );
    const assets: WorldManifest['assets'] = Object.assign(
      Object.create(null),
      old?.assets ?? catalog.assets,
    );
    const registry: NonNullable<WorldManifest['generatedSupports']> = Object.assign(
      Object.create(null),
      old?.generatedSupports,
    );
    this.parts = previous?.parts.slice() ?? new Array(root.cells.length);
    const cells: WorldCellManifest[] = old?.cells.slice() ?? new Array(root.cells.length);
    this.paths = new Map(previous?.paths);
    this.supports = new Map(previous?.supports);
    this.roles = new Map(previous?.roles);
    this.members = new Map(previous?.members);
    const objects = new Map(previous?.objects);
    const touched = new Set<string>();
    const ref = (sha: string, n: number) => {
      adjust(objects, sha, n);
      touched.add(sha);
    };
    this.objects = objects;
    this.transport = new Map([
      [partPath(root.catalog), root.catalog],
      ...root.cells.map((sha) => [partPath(sha), sha] as const),
      ...root.bundles.map((b) => [bundlePath(b.sha), b.sha] as const),
    ]);
    if (previous) {
      ref(previous.rootSha, -1);
      for (const b of previous.root.bundles) ref(b.sha, -1);
    } else {
      ref(root.catalog, 1);
      for (const [path, sha] of Object.entries(files)) {
        this.paths.set(path, 1);
        ref(sha, 1);
      }
    }
    ref(rootSha, 1);
    for (const b of root.bundles) ref(b.sha, 1);
    const changed: number[] = [];
    this.changedIndices = changed;
    for (let i = 0; i < root.cells.length; i++)
      if (previous?.root.cells[i] !== root.cells[i]) changed.push(i);
    const required = new Set(changed);
    for (const { index, sha, part } of changes) {
      checkPublication(required.delete(index) && root.cells[index] === sha, 'part set');
      validateCellPart(part, root, index);
    }
    checkPublication(!required.size, 'missing parts');
    if (previous)
      for (const i of changed) {
        const part = previous.parts[i];
        ref(previous.root.cells[i], -1);
        for (const [path, sha] of Object.entries(part.files)) {
          if (!adjust(this.paths, path, -1)) delete files[path];
          ref(sha, -1);
        }
        for (const [id, s] of Object.entries(part.supports))
          if (!adjust(this.supports, id, -1)) {
            delete assets[id];
            delete registry[id];
            this.roles.delete(s.ownerId + ':' + s.role);
          }
        for (const id of part.group?.memberIds ?? []) this.members.delete(id);
      }
    for (const { index, sha, part } of changes) {
      ref(sha, 1);
      this.parts[index] = part;
      cells[index] = {
        ...part.cell,
        bounds: worldCellBounds(root.bounds, root.grid, part.cell.cellId),
      };
      for (const [path, h] of Object.entries(part.files)) {
        checkPublication(!this.paths.has(path) || files[path] === h, 'conflicting path');
        adjust(this.paths, path, 1);
        files[path] = h;
        ref(h, 1);
      }
      for (const [id, s] of Object.entries(part.supports)) {
        checkPublication(!Object.hasOwn(catalog.assets, id), 'support shadows catalog');
        if (this.supports.has(id))
          checkPublication(
            canonicalJson([registry[id], assets[id]]) === canonicalJson([s, part.assets[id]]),
            'conflicting support',
          );
        const key = s.ownerId + ':' + s.role;
        checkPublication(
          !this.roles.has(key) || this.roles.get(key) === id,
          'duplicate support role',
        );
        this.roles.set(key, id);
        adjust(this.supports, id, 1);
        registry[id] = s;
        assets[id] = part.assets[id];
      }
      for (const id of part.cell.assetIds)
        checkPublication(
          Object.hasOwn(catalog.assets, id) || Object.hasOwn(part.supports, id),
          'unlisted asset',
        );
      for (const id of part.group?.memberIds ?? []) {
        checkPublication(!this.members.has(id), 'duplicate graphics member');
        this.members.set(id, part.group!.groupId);
      }
    }
    checkPublication(
      this.paths.size <= 100000 && Object.keys(catalog.assets).length + this.supports.size <= 10000,
      'manifest limits',
    );
    this.manifest = registerAssembledManifest({
      formatVersion: root.manifestFormatVersion,
      worldId: root.worldId,
      mapVersion: rootSha,
      simulationConfigHash: root.simulationConfigHash,
      bounds: root.bounds,
      grid: root.grid,
      worldFile: root.worldFile,
      cells,
      files,
      assets,
      ...(this.supports.size ? { generatedSupports: registry } : {}),
      ...(root.graphics
        ? {
            graphics: {
              ...root.graphics,
              groups: this.parts
                .flatMap((p) => (p.group ? [p.group] : []))
                .sort((a, b) => (a.groupId < b.groupId ? -1 : 1)),
            },
          }
        : {}),
    });
    this.addedObjects = [];
    this.releasedObjects = [];
    for (const h of touched) {
      if (objects.has(h) && !previous?.objects.has(h)) this.addedObjects.push(h);
      if (!objects.has(h) && previous?.objects.has(h)) this.releasedObjects.push(h);
    }
    const start = performance.now();
    if (previous)
      this.delta = {
        from: previous.manifest,
        to: this.manifest,
        changedCellIds: changed
          .filter((i) => diffPublicationCells(previous.parts[i], this.parts[i]))
          .map((i) => cells[i].cellId)
          .sort(),
        changedGroupIds: changed
          .filter((i) => {
            const a = previous.parts[i].group,
              b = this.parts[i].group;
            return (
              canonicalJson(a && graphicsGroupIdentity(previous.manifest, a)) !==
              canonicalJson(b && graphicsGroupIdentity(this.manifest, b))
            );
          })
          .map((i) => 'group-' + cells[i].cellId)
          .sort(),
      };
    this.diffMs = performance.now() - start;
  }
  static full(
    sha: string,
    root: WorldPublicationRoot,
    catalog: WorldCatalogPart,
    parts: WorldCellPart[],
  ) {
    return new AssembledPublication(
      sha,
      root,
      catalog,
      parts.map((part, index) => ({ part, index, sha: root.cells[index] })),
    );
  }
  next(sha: string, root: WorldPublicationRoot, changes: ChangedPart[]) {
    return new AssembledPublication(sha, root, this.catalog, changes, this);
  }
  fileSha(file: string) {
    return file === 'manifest.json'
      ? this.rootSha
      : (this.transport.get(file) ?? this.manifest.files[file]);
  }
}
export function checkLivePublicationDelta(
  before: AssembledPublication,
  after: AssembledPublication,
  allowed: ReadonlySet<string>,
  derived: ReadonlySet<string>,
) {
  if (
    after.delta?.from !== before.manifest ||
    publicationBaseIdentity(before.root) !== publicationBaseIdentity(after.root)
  )
    return false;
  const groups = new Set(after.delta?.changedGroupIds);
  for (const i of after.changedIndices) {
    const a = before.parts[i],
      b = after.parts[i];
    for (const id of new Set([...Object.keys(a.supports), ...Object.keys(b.supports)]))
      if (!derived.has(id) && supportIdentity(a, id) !== supportIdentity(b, id)) return false;
    if (
      groups.has('group-' + a.cell.cellId) &&
      ![...(a.group?.memberIds ?? []), ...(b.group?.memberIds ?? [])].some((id) => allowed.has(id))
    )
      return false;
  }
  return true;
}
