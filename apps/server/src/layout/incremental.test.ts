import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AssembledPublication,
  canonicalJson,
  changedWorldPublicationCells,
  STATIC_PLACEMENT_ASSET_ID,
  type StaticObjectInstance,
  type WorldLayoutSnapshot,
} from '@su/contracts';
import {
  assertStoredPartition,
  assertStoreContents,
} from '../../../../tests/helpers/publication.js';
import { storeLayoutPublication } from './prepare.js';
import { ContentStore, partitionPublication, PublicationState } from '@su/world-release';
import { buildTerrainPlacementWorld } from '../../../../tests/helpers/terrain-placement-world.js';
import { worldCompatibility } from '../items/store.js';
import { LayoutWorker } from './worker-publisher.js';
import {
  createReleaseLayoutPublisher,
  readAuthoringRelease,
  applyPreparedLayoutDelta,
} from './release.js';
import { resolveStaticPlacement } from './placement-pose.js';
import { expectedStaticChange, staticChangeIds } from './static-change.js';
import { LayoutPreparation } from './preparation.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const temp = await mkdtemp(join(tmpdir(), 'su-incremental-'));
  cleanup.push(() => rm(temp, { recursive: true, force: true }));
  const directory = await buildTerrainPlacementWorld(temp, true, 10);
  const release = await readAuthoringRelease(directory);
  const snapshot: WorldLayoutSnapshot = {
    formatVersion: 1,
    revision: 1,
    worldId: release.definition.worldId,
    seedVersion: release.metadata.seedVersion,
    assetReleaseVersion: release.metadata.assetReleaseVersion,
    instances: release.seed,
  };
  const full = createReleaseLayoutPublisher(release);
  const initial = await full(snapshot);
  const stored = await storeLayoutPublication(directory, initial.publication);
  const baseDirectory = stored.manifest.mapVersion;
  const bench = (n: number, x: number, z: number, yawStep = 0) =>
    resolveStaticPlacement(release, {
      operationId: '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0'),
      worldEpoch: 'epoch',
      assetReleaseVersion: snapshot.assetReleaseVersion,
      expectedLayoutRevision: 1,
      placementCatalogVersion: 'a'.repeat(64),
      assetId: STATIC_PLACEMENT_ASSET_ID,
      position: { x, z },
      yawStep,
    });
  const add = (before: WorldLayoutSnapshot, owner: StaticObjectInstance) => ({
    ...before,
    revision: before.revision + 1,
    instances: [...before.instances, owner],
  });
  let id = 0;
  const job = (
    beforeSnapshot: WorldLayoutSnapshot,
    beforeMapVersion: string,
    snapshot: WorldLayoutSnapshot,
    owner: StaticObjectInstance,
  ) => ({
    id: String(++id),
    operationId: String(id),
    worldEpoch: 'epoch',
    releaseDirectory: directory,
    assetReleaseVersion: snapshot.assetReleaseVersion,
    snapshot,
    change: { beforeSnapshot, beforeMapVersion, owner },
  });
  return { temp, directory, release, snapshot, initial, full, baseDirectory, bench, add, job };
}

it('matches a full publication and its complete directory after 200 seeded terrain edits', async () => {
  const f = await fixture(),
    worker = new LayoutWorker();
  let before = f.initial,
    directory = f.baseDirectory;
  let random = 98;
  const sample = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  // Centres, seams, a four-way corner, a ramp crossing a seam beyond its owner, and both world edges.
  const positions = [
    [0, 0],
    [0, -5],
    [4, -1],
    [9, 9],
    [-18, -17],
    [17, 17],
    [-10, 0],
    [10, 10],
    [3, -0.8],
  ];
  const active: StaticObjectInstance[] = [];
  let fourCells = false,
    crossingRamp = false,
    repeated = false,
    membershipChanged = false;
  const known = new Set([before.hash]);
  const store = new ContentStore(join(f.directory, 'store'));
  let previous = partitionPublication(before.publication).assembled;
  for (let i = 0; i < 200; i++) {
    const place = active.length === 0 || (active.length < 3 && sample() < 0.47);
    let next: WorldLayoutSnapshot, owner: StaticObjectInstance;
    if (place) {
      const [x, z] = positions[i < positions.length ? i : Math.floor(sample() * positions.length)];
      owner = f.bench(i + 1, x, z, Math.floor(sample() * 4) * 6);
      active.push(owner);
      next = f.add(before.snapshot, owner);
    } else {
      owner = active.splice(Math.floor(sample() * active.length), 1)[0];
      next = {
        ...before.snapshot,
        revision: before.snapshot.revision + 1,
        instances: before.snapshot.instances.map((r) =>
          r.entityId === owner.entityId
            ? { ...r, enabled: false, instanceRevision: r.instanceRevision + 1 }
            : r,
        ),
      };
    }
    const result = await worker.prepare(f.job(before.snapshot, directory, next, owner));
    const ref = await f.full(next);
    assert.equal(result.mode, i === 0 ? 'full' : 'incremental', result.fallbackReason ?? '');
    const partition = partitionPublication(ref.publication);
    const assembled = previous.next(result.rootSha, result.root, result.changedParts);
    assert.equal(result.rootSha, partition.root.sha);
    assert.equal(
      canonicalJson(assembled.manifest),
      canonicalJson({ ...ref.publication.manifest, mapVersion: result.rootSha }),
    );
    await assertStoredPartition(store, partition, ref.publication);
    await assertStoreContents(
      store,
      new Set([...previous.objects.keys(), ...assembled.objects.keys()]),
    );
    assert.deepEqual(new Set(result.releasedObjects), new Set(assembled.releasedObjects));
    await store.remove(result.releasedObjects);
    await assertStoreContents(store, assembled.objects.keys());
    previous = assembled;
    assert.equal(result.compatibilityHash, worldCompatibility(ref.world));
    assert.equal(result.layoutHash, ref.hash);
    assert.deepEqual(
      result.changedCellIds,
      changedWorldPublicationCells(before.publication.manifest, ref.publication.manifest),
    );
    assert.deepEqual(result.geometryDelta!.removedIds, [...staticChangeIds(f.release, owner)]);
    assert.equal(
      canonicalJson(applyPreparedLayoutDelta(f.release, next, before.world, result.geometryDelta!)),
      canonicalJson(ref.world),
    );
    const ownerCells = [...ref.state.cells.values()].filter((c) =>
      c.buildings.some((b) => b.entityId === owner.entityId),
    );
    fourCells ||= ownerCells.length >= 4;
    crossingRamp ||= [...ref.state.cells.values()].some(
      (c) =>
        !ownerCells.includes(c) &&
        c.buildings.some(
          (b) => assembled.manifest.generatedSupports?.[b.assetId]?.ownerId === owner.entityId,
        ),
    );
    membershipChanged ||= ref.publication.manifest.cells.some(
      (c, j) =>
        c.file === before.publication.manifest.cells[j].file &&
        canonicalJson(c.graphicsPacks) !==
          canonicalJson(before.publication.manifest.cells[j].graphicsPacks),
    );
    repeated ||= known.has(ref.hash);
    known.add(ref.hash);
    directory = result.rootSha;
    before = ref;
  }
  expect({ fourCells, crossingRamp, repeated, membershipChanged }).toEqual({
    fourCells: true,
    crossingRamp: true,
    repeated: true,
    membershipChanged: true,
  });
}, 180000);

it('selects the committed base across an abandoned candidate, falls back in-job and warms again after restart', async () => {
  const f = await fixture();
  let worker = new LayoutWorker();
  const a = f.bench(1, 0, 0),
    b = f.bench(2, 0, -6),
    c = f.bench(3, -10, 5);
  const base = f.add(f.snapshot, a);
  const first = await worker.prepare(f.job(f.snapshot, f.baseDirectory, base, a));
  const alternative = (owner: StaticObjectInstance) =>
    f.job(base, first.rootSha, f.add(base, owner), owner);
  expect((await worker.prepare(alternative(b))).mode).toBe('incremental');
  const accepted = await worker.prepare(alternative(c));
  expect(accepted.mode).toBe('incremental');
  expect(accepted.rootSha).toBe(
    partitionPublication((await f.full(f.add(base, c))).publication).root.sha,
  );
  vi.spyOn(PublicationState.prototype, 'applyChange').mockImplementationOnce(() => {
    throw new Error('injected incremental fault');
  });
  const fallback = await worker.prepare(alternative(b));
  expect(fallback).toMatchObject({ mode: 'full', fallbackReason: 'injected incremental fault' });
  expect(fallback.rootSha).toBe(
    partitionPublication((await f.full(f.add(base, b))).publication).root.sha,
  );
  vi.spyOn(AssembledPublication.prototype, 'next').mockImplementationOnce(() => {
    throw new Error('injected partition fault');
  });
  const repartitioned = await worker.prepare(alternative(b));
  expect(repartitioned).toMatchObject({
    rootSha: fallback.rootSha,
    mode: 'full',
    fallbackReason: 'injected partition fault',
  });
  worker = new LayoutWorker();
  const cold = await worker.prepare(alternative(c));
  expect(cold).toMatchObject({ mode: 'full', fallbackReason: 'cold-start' });
  const both = f.add(base, c);
  expect((await worker.prepare(f.job(both, cold.rootSha, f.add(both, b), b))).mode).toBe(
    'incremental',
  );
}, 30000);

it('discards all newly written objects on a partial put failure', async () => {
  const f = await fixture(),
    store = new ContentStore(join(f.directory, 'store'));
  const owner = f.bench(1, 0, 0),
    worker = new LayoutWorker();
  const put = ContentStore.prototype.put;
  let writes = 0;
  vi.spyOn(ContentStore.prototype, 'put').mockImplementation(async function (
    this: ContentStore,
    sha,
    bytes,
  ) {
    if (++writes === 4) throw new Error('injected put failure');
    return put.call(this, sha, bytes);
  });
  await expect(
    worker.prepare(f.job(f.snapshot, f.baseDirectory, f.add(f.snapshot, owner), owner)),
  ).rejects.toThrow('injected put failure');
  await assertStoreContents(
    store,
    partitionPublication(f.initial.publication).assembled.objects.keys(),
  );
});
it('refuses a corrupt disk base without activating a candidate', async () => {
  const f = await fixture(),
    store = new ContentStore(join(f.directory, 'store')),
    owner = f.bench(1, 0, 0);
  await writeFile(store.objectPath(f.baseDirectory), 'damaged');
  const worker = new LayoutPreparation(f.directory, f.snapshot.assetReleaseVersion);
  cleanup.push(() => worker.close());
  await expect(
    worker.prepare(f.add(f.snapshot, owner), 'edit', 'epoch', {
      beforeMapVersion: f.baseDirectory,
      beforeSnapshot: f.snapshot,
      owner,
    }),
  ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
});
it('preserves full-builder rejection for a disabled out-of-bounds instance and the global limit', async () => {
  const f = await fixture(),
    worker = new LayoutWorker(),
    owner = f.bench(1, 0, 0);
  const next = f.add(f.snapshot, owner);
  const first = await worker.prepare(f.job(f.snapshot, f.baseDirectory, next, owner));
  const invalid = { ...owner, enabled: false, position: { ...owner.position, x: 1000 } };
  const disabled = {
    ...next,
    revision: next.revision + 1,
    instances: [...f.snapshot.instances, invalid],
  };
  await expect(worker.prepare(f.job(next, first.rootSha, disabled, owner))).rejects.toThrow(
    /bounds/i,
  );
  const tooMany = {
    ...next,
    revision: next.revision + 1,
    instances: Array.from({ length: 10001 }, (_, i) => ({ ...owner, entityId: 'instance-' + i })),
  };
  await expect(worker.prepare(f.job(next, first.rootSha, tooMany, owner))).rejects.toMatchObject({
    name: 'WorldPublicationContentLimitError',
  });
});

it('keeps unchanged building references and still checks every mismatching building value', async () => {
  const f = await fixture(),
    owner = f.bench(1, -5, 0),
    next = f.add(f.snapshot, owner);
  const ref = await f.full(next);
  const worker = new LayoutWorker();
  const result = await worker.prepare(f.job(f.snapshot, f.baseDirectory, next, owner));
  const world = applyPreparedLayoutDelta(f.release, next, f.initial.world, result.geometryDelta!);
  const prior = f.initial.world.buildings.find((i) => i.entityId === 'profile-seed-bench')!;
  expect(world.buildings.find((i) => i.entityId === prior.entityId)).toBe(prior);
  const clone = structuredClone(world);
  const test = () =>
    expectedStaticChange(
      f.release,
      { definition: f.initial.world, manifest: f.initial.publication.manifest },
      { world: clone, publication: ref.publication },
      owner,
    );
  expect(test()).toBe(true);
  clone.buildings.find((i) => i.entityId === prior.entityId)!.sourceRef = {
    provider: 'changed',
    type: 'fixture',
    id: '1',
  };
  expect(test()).toBe(false);
});
