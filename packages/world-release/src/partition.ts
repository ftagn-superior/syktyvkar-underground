import {
  AssembledPublication,
  assetPaths,
  cellPaths,
  partPath,
  encodeGraphicsPack,
  PUBLICATION_LIMITS,
  canonicalJson,
  type WorldCellPart,
  type WorldCatalogPart,
  type WorldPublicationRoot,
} from '@su/contracts';
import {
  hash,
  jsonBytes,
  type WorldPublication,
  WorldPublicationContentLimitError,
} from './publication.js';

function encoded<T>(value: T, max: number) {
  const bytes = jsonBytes(value);
  if (bytes.length > max) throw new WorldPublicationContentLimitError('publication part');
  return { value, bytes, sha: hash(bytes) };
}
type ObjectBytes = { bytes: Uint8Array; sha: string };
type Cell = ReturnType<typeof encoded<WorldCellPart>>;
type Bundle = ObjectBytes & { first: number; count: number };
export interface Partition {
  assembled: AssembledPublication;
  root: ObjectBytes;
  catalog: ReturnType<typeof encoded<WorldCatalogPart>>;
  cells: Cell[];
  bundles: Bundle[];
}
function rowBundles(cells: Cell[], first: number, end: number) {
  const result: Bundle[] = [];
  while (first < end) {
    const entries: [string, Uint8Array][] = [];
    let size = 9; // eight-byte prefix and the closing bracket (each entry includes one delimiter)
    for (let i = first; i < end && entries.length < PUBLICATION_LIMITS.entries; i++) {
      const { sha, bytes } = cells[i];
      const path = partPath(sha);
      const n = bytes.length + JSON.stringify([path, bytes.length]).length + 1;
      if (size + n > PUBLICATION_LIMITS.bundle) break;
      entries.push([path, bytes]);
      size += n;
    }
    if (!entries.length) throw new WorldPublicationContentLimitError('row bundle');
    const bytes = encodeGraphicsPack(entries);
    result.push({ bytes, sha: hash(bytes), first, count: entries.length });
    first += entries.length;
  }
  return result;
}
const equalList = (a?: string[], b?: string[]) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));
export function partitionPublication(
  publication: WorldPublication,
  base?: Partition,
  ids?: ReadonlySet<string>,
): Partition {
  const m = publication.manifest;
  const files = (paths: string[]) =>
    Object.fromEntries(
      paths.map((path) => {
        if (!Object.hasOwn(m.files, path)) throw new Error('Missing publication file ' + path);
        return [path, m.files[path]];
      }),
    );
  function catalogPart(): WorldCatalogPart {
    const assets = Object.fromEntries(
      Object.entries(m.assets).filter(([id]) => !Object.hasOwn(m.generatedSupports ?? {}, id)),
    );
    return {
      formatVersion: 1,
      kind: 'catalog',
      assets,
      files: files([m.worldFile, ...Object.values(assets).flatMap(assetPaths)]),
    };
  }
  const catalog = base?.catalog ?? encoded(catalogPart(), PUBLICATION_LIMITS.catalog);
  const groups = new Map(m.graphics?.groups.map((g) => [g.ownerCellId, g]));
  const cells = m.cells.map((entry, i) => {
    const prior = base?.cells[i];
    const group = groups.get(entry.cellId) ?? null;
    if (prior && ids) {
      const p = prior.value,
        a = p.cell;
      if (
        a.file === entry.file &&
        p.files[a.file] === m.files[entry.file] &&
        equalList(a.assetIds, entry.assetIds) &&
        equalList(a.graphicsPacks, entry.graphicsPacks) &&
        equalList(a.physicsPacks, entry.physicsPacks) &&
        (p.group === group ||
          (p.group &&
            group &&
            p.group.version === group.version &&
            equalList(p.group.memberIds, group.memberIds) &&
            equalList(p.group.coverageCellIds, group.coverageCellIds) &&
            canonicalJson(p.group.bounds) === canonicalJson(group.bounds) &&
            equalList(p.group.far.packs, group.far.packs))) &&
        !a.assetIds.some((id) => ids.has(id)) &&
        !entry.assetIds.some((id) => ids.has(id))
      )
        return prior;
    }
    const { bounds: _bounds, ...cell } = entry;
    const supportIds = cell.assetIds.filter((id) => Object.hasOwn(m.generatedSupports ?? {}, id));
    const assets = Object.fromEntries(supportIds.map((id) => [id, m.assets[id]]));
    const supports = Object.fromEntries(supportIds.map((id) => [id, m.generatedSupports![id]]));
    return encoded<WorldCellPart>(
      {
        formatVersion: 1,
        kind: 'cell',
        cell,
        group,
        supports,
        assets,
        files: files([...cellPaths({ cell, group }), ...Object.values(assets).flatMap(assetPaths)]),
      },
      PUBLICATION_LIMITS.cell,
    );
  });
  const bundles: Bundle[] = [];
  for (let first = 0; first < cells.length; first += m.grid.columns) {
    const end = first + m.grid.columns;
    if (base && cells.slice(first, end).every((c, i) => c.sha === base.cells[first + i].sha))
      bundles.push(...base.bundles.filter((b) => b.first >= first && b.first < end));
    else bundles.push(...rowBundles(cells, first, end));
  }
  const root = encoded<WorldPublicationRoot>(
    {
      formatVersion: 1,
      manifestFormatVersion: 6,
      worldId: m.worldId,
      simulationConfigHash: m.simulationConfigHash,
      bounds: m.bounds,
      grid: m.grid,
      worldFile: m.worldFile,
      graphics: m.graphics
        ? { sourceVersion: m.graphics.sourceVersion, policyVersion: m.graphics.policyVersion }
        : null,
      catalog: catalog.sha,
      cells: cells.map((c) => c.sha),
      bundles: bundles.map(({ sha, first, count }) => ({ sha, first, count })),
    },
    PUBLICATION_LIMITS.root,
  );
  const assembled = base
    ? base.assembled.next(
        root.sha,
        root.value,
        cells.flatMap((c, index) =>
          c.sha === base.cells[index].sha ? [] : [{ sha: c.sha, index, part: c.value }],
        ),
      )
    : AssembledPublication.full(
        root.sha,
        root.value,
        catalog.value,
        cells.map((c) => c.value),
      );
  if (!base && Object.keys(assembled.manifest.files).length !== Object.keys(m.files).length)
    throw new Error('Unreferenced manifest file');
  return { root, catalog, cells, bundles, assembled };
}
