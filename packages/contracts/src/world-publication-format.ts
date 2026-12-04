import { canonicalJson } from './world.js';
import { createWorldGrid } from './world-grid.js';
import { validateBounds, resourcePath } from './world-bundle.js';
import {
  GRAPHICS_POLICY_VERSION,
  validateGraphicsGroup,
  type GraphicsGroup,
} from './graphics-groups.js';
import { WORLD_FORMAT_VERSION, type WorldManifest, type WorldCellManifest } from './world-types.js';

export const WORLD_PUBLICATION_FORMAT_VERSION = 1;
export const PUBLICATION_LIMITS = {
  root: 1 << 20,
  cell: 2 << 20,
  catalog: 16 << 20,
  bundle: 4 << 20,
  entries: 256,
};
export const partPath = (sha: string) => `parts/${sha}.json`;
export const bundlePath = (sha: string) => `parts/${sha}.pack`;
export interface WorldPublicationRoot extends Pick<
  WorldManifest,
  'worldId' | 'simulationConfigHash' | 'bounds' | 'grid' | 'worldFile'
> {
  formatVersion: 1;
  manifestFormatVersion: typeof WORLD_FORMAT_VERSION;
  graphics: Omit<NonNullable<WorldManifest['graphics']>, 'groups'> | null;
  catalog: string;
  cells: string[];
  bundles: { sha: string; first: number; count: number }[];
}
interface Part {
  formatVersion: 1;
  assets: WorldManifest['assets'];
  files: WorldManifest['files'];
}
export interface WorldCatalogPart extends Part {
  kind: 'catalog';
}
export interface WorldCellPart extends Part {
  kind: 'cell';
  cell: Omit<WorldCellManifest, 'bounds'>;
  supports: NonNullable<WorldManifest['generatedSupports']>;
  group: GraphicsGroup | null;
}
export function checkPublication(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('Invalid world publication: ' + message);
}
const record = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
export const validSha = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const assetId = (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(v);
export const cellIdAt = (root: WorldPublicationRoot, i: number) =>
  `${i % root.grid.columns}_${Math.floor(i / root.grid.columns)}`;
export function publicationBaseIdentity({
  simulationConfigHash: _sim,
  cells: _cells,
  bundles: _bundles,
  ...base
}: WorldPublicationRoot) {
  return canonicalJson(base);
}
export function validatePublicationRoot(input: unknown) {
  const r = input as WorldPublicationRoot;
  checkPublication(
    r?.formatVersion === 1 &&
      r.manifestFormatVersion === WORLD_FORMAT_VERSION &&
      assetId(r.worldId) &&
      validSha(r.simulationConfigHash) &&
      validSha(r.catalog),
    'root identity',
  );
  validateBounds(r.bounds);
  const grid = createWorldGrid(r.bounds, r.grid.cellSize);
  checkPublication(canonicalJson(r.grid) === canonicalJson(grid), 'grid');
  resourcePath(r.worldFile);
  checkPublication(
    Array.isArray(r.cells) &&
      r.cells.length === grid.columns * grid.rows &&
      r.cells.every(validSha),
    'cell hashes',
  );
  checkPublication(
    r.graphics === null
      ? r.worldId !== 'ring-block'
      : validSha(r.graphics?.sourceVersion) && r.graphics.policyVersion === GRAPHICS_POLICY_VERSION,
    'graphics policy',
  );
  let first = 0;
  checkPublication(Array.isArray(r.bundles), 'bundles');
  for (const b of r.bundles) {
    checkPublication(
      validSha(b.sha) &&
        b.first === first &&
        Number.isInteger(b.count) &&
        b.count > 0 &&
        b.count <= PUBLICATION_LIMITS.entries &&
        (first % grid.columns) + b.count <= grid.columns,
      'bundle range',
    );
    first += b.count;
  }
  checkPublication(first === r.cells.length, 'bundle coverage');
  return r;
}
export function assetPaths(a: WorldManifest['assets'][string]) {
  return a.modelFile === undefined
    ? [a.partsFile, a.collisionFile]
    : [a.modelFile, a.partsFile, a.collisionFile];
}
export function cellPaths(p: Pick<WorldCellPart, 'cell' | 'group'>) {
  const g = p.group;
  return [
    p.cell.file,
    ...(p.cell.graphicsPacks ?? []),
    ...(p.cell.physicsPacks ?? []),
    ...(g?.far.resources.flatMap((r) => [r.modelFile, r.partsFile]) ?? []),
    ...(g?.far.packs ?? []),
  ];
}
function validateFiles(part: Part, paths: string[]) {
  checkPublication(record(part.assets) && record(part.files), 'part dictionaries');
  const used = new Set(paths);
  for (const [id, a] of Object.entries(part.assets)) {
    checkPublication(assetId(id) && a?.assetId === id && validSha(a.version), 'asset');
    validateBounds(a.bounds);
    for (const path of assetPaths(a)) used.add(path);
  }
  checkPublication(Object.keys(part.files).length === used.size, 'extra file');
  for (const path of used) {
    resourcePath(path);
    checkPublication(
      path !== 'manifest.json' &&
        !path.startsWith('parts/') &&
        Object.hasOwn(part.files, path) &&
        validSha(part.files[path]),
      'file reference',
    );
  }
}
export function validateCatalogPart(input: unknown, root: WorldPublicationRoot) {
  const p = input as WorldCatalogPart;
  checkPublication(p?.formatVersion === 1 && p.kind === 'catalog', 'catalog');
  validateFiles(p, [root.worldFile]);
  return p;
}
export function validateCellPart(input: unknown, root: WorldPublicationRoot, i: number) {
  const p = input as WorldCellPart;
  checkPublication(
    p?.formatVersion === 1 &&
      p.kind === 'cell' &&
      p.cell?.cellId === cellIdAt(root, i) &&
      !Object.hasOwn(p.cell, 'bounds'),
    'cell index',
  );
  const ids = p.cell.assetIds;
  checkPublication(
    Array.isArray(ids) &&
      ids.length <= 10000 &&
      ids.every((id, n) => assetId(id) && (!n || ids[n - 1] < id)),
    'cell assets',
  );
  for (const packs of [p.cell.graphicsPacks, p.cell.physicsPacks])
    if (packs !== undefined)
      checkPublication(
        Array.isArray(packs) && packs.length <= 20000 && new Set(packs).size === packs.length,
        'cell packs',
      );
  checkPublication(
    record(p.supports) &&
      record(p.assets) &&
      Object.keys(p.assets).length === Object.keys(p.supports).length,
    'support descriptors',
  );
  const used = new Set(ids);
  for (const [id, s] of Object.entries(p.supports)) {
    checkPublication(
      /^support-[a-f0-9]{64}$/.test(id) &&
        used.has(id) &&
        Object.hasOwn(p.assets, id) &&
        typeof s.ownerId === 'string' &&
        /^[a-zA-Z0-9_-]{1,80}$/.test(s.ownerId) &&
        typeof s.role === 'string' &&
        /^(foundation|approach:[a-zA-Z0-9_-]{1,80})$/.test(s.role),
      'support identity',
    );
  }
  if (p.group !== null) {
    checkPublication(root.graphics && p.group.ownerCellId === p.cell.cellId, 'group owner');
    validateGraphicsGroup(
      p.group,
      (id) => {
        const [x, z] = id.split('_').map(Number);
        return (
          Number.isInteger(x) &&
          Number.isInteger(z) &&
          x >= 0 &&
          z >= 0 &&
          x < root.grid.columns &&
          z < root.grid.rows &&
          id === `${x}_${z}`
        );
      },
      (path) => checkPublication(Object.hasOwn(p.files, path), 'group file'),
    );
  }
  validateFiles(p, cellPaths(p));
  return p;
}
