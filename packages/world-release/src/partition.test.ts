import { describe, expect, it } from 'vitest';
import {
  AssembledPublication,
  canonicalJson,
  changedWorldPublicationCells,
  checkLivePublicationDelta,
  createWorldGrid,
  worldCellBounds,
  worldManifestIdentity,
  validateWorldManifest,
  fetchPublication,
  bundlePath,
  partPath,
  WorldVersionMismatch,
  type WorldCellPart,
  type WorldManifest,
} from '@su/contracts';
import { hash, jsonBytes } from './publication.js';
import { partitionPublication } from './partition.js';

const sha = hash('test'),
  support = 'support-' + sha,
  bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 10, z: 10 } },
  grid = createWorldGrid(bounds, 10);
function fixture() {
  const files: Record<string, string> = {};
  const file = (path: string) => ((files[path] = hash(path)), path);
  const desc = (id: string) => ({
    assetId: id,
    version: sha,
    bounds,
    modelFile: file(id + '.glb'),
    collisionFile: file(id + '.collision'),
    partsFile: file(id + '.json'),
  });
  const manifest: WorldManifest = {
    formatVersion: 6,
    worldId: 'unit',
    worldFile: file('header.json'),
    simulationConfigHash: sha,
    mapVersion: sha,
    bounds,
    grid,
    generatedSupports: { [support]: { ownerId: 'owner', role: 'foundation' } },
    assets: { bench: desc('bench'), [support]: desc(support) },
    files,
    cells: ['0_0', '1_0'].map((cellId) => ({
      cellId,
      bounds: worldCellBounds(bounds, grid, cellId),
      file: file(cellId + '.json'),
      assetIds: ['bench', support],
      physicsPacks: [file('shared.pack')],
    })),
    graphics: {
      sourceVersion: sha,
      policyVersion: 'city-hlod-1',
      groups: ['0_0', '1_0'].map((cellId, i) => ({
        ownerCellId: cellId,
        groupId: 'group-' + cellId,
        version: sha,
        bounds,
        memberIds: [i ? 'other' : 'owner'],
        coverageCellIds: [cellId],
        far: {
          geometryBytes: 1,
          triangles: 1,
          drawUnits: 1,
          resources: [
            {
              partsFile: file('hlod/' + sha + '/far.json'),
              modelFile: file('hlod/' + sha + '/far.glb'),
            },
          ],
        },
      })),
    },
  };
  manifest.mapVersion = hash(canonicalJson(worldManifestIdentity(manifest)));
  validateWorldManifest(manifest);
  return { manifest, payloads: new Map<string, Uint8Array>() };
}
describe('partitioned publication', () => {
  it('round trips every field, the legacy identity, and excludes pack-only changes from the cell delta', () => {
    const full = fixture(),
      before = partitionPublication(full);
    expect(canonicalJson(before.assembled.manifest)).toBe(
      canonicalJson({ ...full.manifest, mapVersion: before.root.sha }),
    );
    expect(hash(canonicalJson(worldManifestIdentity(before.assembled.manifest)))).toBe(
      full.manifest.mapVersion,
    );
    const m = full.manifest;
    m.cells[1].physicsPacks = [];
    m.files[m.cells[0].file] = hash('edit');
    const next = partitionPublication(full, before, new Set(['owner']));
    expect(next.root.sha).toBe(partitionPublication(full).root.sha);
    expect(next.assembled.delta!.changedCellIds).toEqual(
      changedWorldPublicationCells(before.assembled.manifest, next.assembled.manifest),
    );
    expect(next.assembled.delta!.changedCellIds).toEqual(['0_0']);
  });
  const mutations: Record<string, (p: WorldCellPart[]) => void> = {
    'swapped indices': (p) => p.reverse(),
    'extra path': (p) => {
      p[0].files.extra = sha;
    },
    'conflicting shared path': (p) => {
      p[1].files['shared.pack'] = sha;
    },
    'conflicting support descriptor': (p) => {
      p[1].assets[support].version = hash('other');
    },
    'unlisted asset': (p) => {
      p[1].cell.assetIds.push('unknown');
    },
    'shadowed catalog asset': (p) => {
      p[1].supports.bench = { ownerId: 'shadow', role: 'foundation' };
    },
    'duplicate role': (p) => {
      const id = 'support-' + hash('second');
      p[0].cell.assetIds.push(id);
      p[0].cell.assetIds.sort();
      p[0].supports[id] = p[0].supports[support];
      p[0].assets[id] = { ...p[0].assets[support], assetId: id };
    },
    'duplicate group member': (p) => {
      p[1].group!.memberIds = ['owner'];
    },
    'bad group coverage': (p) => {
      p[1].group!.coverageCellIds = ['20_0'];
    },
  };
  it.each(Object.keys(mutations))('rejects %s', (name) => {
    const f = partitionPublication(fixture()),
      parts = f.cells.map((c) => structuredClone(c.value));
    mutations[name](parts);
    expect(() =>
      AssembledPublication.full(f.root.sha, f.assembled.root, f.catalog.value, parts),
    ).toThrow();
  });
  it('rejects unrelated support changes and group changes on the live path', () => {
    const f = fixture(),
      before = partitionPublication(f);
    f.manifest.generatedSupports![support] = { ownerId: 'intruder', role: 'foundation' };
    const next = partitionPublication(f, before, new Set([support]));
    expect(
      checkLivePublicationDelta(before.assembled, next.assembled, new Set(['owner']), new Set()),
    ).toBe(false);
    f.manifest = structuredClone(f.manifest);
    f.manifest.graphics!.groups[1].far.triangles++;
    const full = partitionPublication(f),
      after = before.assembled.next(
        full.root.sha,
        full.assembled.root,
        full.cells.flatMap((p, index) =>
          p.sha !== before.cells[index].sha ? [{ index, sha: p.sha, part: p.value }] : [],
        ),
      );
    expect(
      checkLivePublicationDelta(before.assembled, after, new Set(['owner']), new Set([support])),
    ).toBe(false);
  });
  it('uses row bundles on entry, fetches only changed cells on recovery, and checks raw bytes and format versions', async () => {
    const full = fixture(),
      first = partitionPublication(full);
    full.manifest.files['0_0.json'] = hash('placement');
    const second = partitionPublication(full);
    const url = new URL('https://unit.invalid/p/map/manifest.json'),
      requests: string[] = [];
    const serve = (p: typeof first) => {
      const data = new Map([
        ['manifest.json', p.root.bytes],
        [partPath(p.catalog.sha), p.catalog.bytes],
        ...p.cells.map((c) => [partPath(c.sha), c.bytes] as const),
        ...p.bundles.map((b) => [bundlePath(b.sha), b.bytes] as const),
      ]);
      return {
        data,
        read: async (href: string) => {
          const path = href.slice(new URL('.', url).href.length);
          requests.push(path);
          return new Response(Uint8Array.from(data.get(path)!));
        },
      };
    };
    const loaded = (await fetchPublication(url, first.root.sha, serve(first).read)).publication;
    expect(requests).toContain(bundlePath(first.bundles[0].sha));
    requests.length = 0;
    const transport = serve(second);
    const { publication, timings } = await fetchPublication(
      url,
      second.root.sha,
      transport.read,
      loaded,
    );
    expect(timings.partsFetched).toBe(1);
    expect(requests).toEqual(['manifest.json', partPath(second.cells[0].sha)]);
    expect(publication.delta!.changedCellIds).toEqual(['0_0']);
    transport.data.set(partPath(second.cells[0].sha), jsonBytes({}));
    await expect(
      fetchPublication(url, second.root.sha, transport.read, loaded),
    ).rejects.toBeInstanceOf(WorldVersionMismatch);
    const bad = jsonBytes({ ...second.assembled.root, formatVersion: 7 });
    await expect(
      fetchPublication(url, hash(bad), async () => new Response(Uint8Array.from(bad))),
    ).rejects.toBeInstanceOf(WorldVersionMismatch);
    full.manifest.files[full.manifest.worldFile] = hash('new header');
    const incompatible = partitionPublication(full);
    expect(
      (await fetchPublication(url, incompatible.root.sha, serve(incompatible).read, loaded))
        .publication.delta,
    ).toBeUndefined();
  });
});
