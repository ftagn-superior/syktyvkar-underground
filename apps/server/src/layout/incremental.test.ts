import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  changedWorldPublicationCells,
  STATIC_PLACEMENT_ASSET_ID,
  type StaticObjectInstance,
  type WorldLayoutSnapshot,
  type WorldManifest,
} from '@su/contracts';
import { PublicationState, writeWorldPublication } from '@su/world-release';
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
  const baseDirectory = join(temp, 'initial');
  await writeWorldPublication(initial.publication, baseDirectory, 8);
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
    beforeManifest: WorldManifest,
    baseDirectory: string,
    snapshot: WorldLayoutSnapshot,
    owner: StaticObjectInstance,
  ) => ({
    id: String(++id),
    operationId: String(id),
    worldEpoch: 'epoch',
    releaseDirectory: directory,
    assetReleaseVersion: snapshot.assetReleaseVersion,
    snapshot,
    beforeMapVersion: beforeManifest.mapVersion,
    baseDirectory,
    stagingDirectory: join(temp, 'edit-' + id),
    change: { beforeSnapshot, beforeManifest, owner },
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
    const result = await worker.prepare(
      f.job(before.snapshot, before.publication.manifest, directory, next, owner),
    );
    const ref = await f.full(next);
    assert.equal(result.mode, i === 0 ? 'full' : 'incremental', result.fallbackReason ?? '');
    assert.equal(canonicalJson(result.manifest), canonicalJson(ref.publication.manifest));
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
    const files = (await readdir(result.stagingDirectory, { recursive: true, withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => join(d.parentPath, d.name).slice(result.stagingDirectory.length + 1))
      .sort();
    assert.deepEqual(files, [...ref.publication.payloads.keys(), 'manifest.json'].sort());
    assert.equal(
      await readFile(join(result.stagingDirectory, 'manifest.json'), 'utf8'),
      JSON.stringify(ref.publication.manifest, null, 2) + '\n',
    );
    for (const [path, bytes] of ref.publication.payloads)
      assert.equal((await readFile(join(result.stagingDirectory, path))).compare(bytes), 0, path);
    assert.ok(result.linkedBytes > 0 && result.writtenBytes < result.bytes);
    const ownerCells = [...ref.state.cells.values()].filter((c) =>
      c.buildings.some((b) => b.entityId === owner.entityId),
    );
    fourCells ||= ownerCells.length >= 4;
    crossingRamp ||= [...ref.state.cells.values()].some(
      (c) =>
        !ownerCells.includes(c) &&
        c.buildings.some(
          (b) => result.manifest.generatedSupports?.[b.assetId]?.ownerId === owner.entityId,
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
    await rm(directory, { recursive: true, force: true });
    directory = result.stagingDirectory;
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
  const first = await worker.prepare(
    f.job(f.snapshot, f.initial.publication.manifest, f.baseDirectory, base, a),
  );
  const alternative = (owner: StaticObjectInstance) =>
    f.job(base, first.manifest, first.stagingDirectory, f.add(base, owner), owner);
  expect((await worker.prepare(alternative(b))).mode).toBe('incremental');
  const accepted = await worker.prepare(alternative(c));
  expect(accepted.mode).toBe('incremental');
  expect(accepted.manifest).toEqual((await f.full(f.add(base, c))).publication.manifest);
  vi.spyOn(PublicationState.prototype, 'applyChange').mockImplementationOnce(() => {
    throw new Error('injected incremental fault');
  });
  const fallback = await worker.prepare(alternative(b));
  expect(fallback).toMatchObject({ mode: 'full', fallbackReason: 'injected incremental fault' });
  expect(fallback.manifest).toEqual((await f.full(f.add(base, b))).publication.manifest);
  worker = new LayoutWorker();
  const cold = await worker.prepare(alternative(c));
  expect(cold).toMatchObject({ mode: 'full', fallbackReason: 'cold-start' });
  const both = f.add(base, c);
  expect(
    (await worker.prepare(f.job(both, cold.manifest, cold.stagingDirectory, f.add(both, b), b)))
      .mode,
  ).toBe('incremental');
}, 30000);

it('rejects a missing reusable file, drains staging and leaves the SQL base publication intact', async () => {
  const f = await fixture();
  const worker = new LayoutPreparation(f.directory, f.snapshot.assetReleaseVersion);
  cleanup.push(() => worker.close());
  const owner = f.bench(1, 0, 0);
  await expect(
    worker.prepare(f.add(f.snapshot, owner), 'missing', 'epoch', {
      beforeSnapshot: f.snapshot,
      beforeManifest: f.initial.publication.manifest,
      baseDirectory: join(f.temp, 'missing-base'),
      owner,
    }),
  ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  expect(
    (await readdir(join(f.directory, 'layouts')).catch(() => [])).filter((p) =>
      p.startsWith('.pending-'),
    ),
  ).toEqual([]);
  expect(JSON.parse(await readFile(join(f.baseDirectory, 'manifest.json'), 'utf8'))).toEqual(
    f.initial.publication.manifest,
  );
});

it('reconstructs a damaged disk base and publishes fresh verified files', async () => {
  const f = await fixture(),
    worker = new LayoutWorker();
  const base = join(f.directory, 'layouts', f.snapshot.assetReleaseVersion, f.initial.hash);
  await mkdir(base, { recursive: true });
  await writeWorldPublication(f.initial.publication, base);
  await writeFile(join(base, 'manifest.json'), 'broken');
  const owner = f.bench(1, 0, 0),
    next = f.add(f.snapshot, owner);
  const result = await worker.prepare(
    f.job(f.snapshot, f.initial.publication.manifest, base, next, owner),
  );
  expect(result).toMatchObject({
    mode: 'full',
    linkedFiles: 0,
    fallbackReason: expect.stringMatching(/^invalid-base:/),
  });
  expect(result.manifest).toEqual((await f.full(next)).publication.manifest);
});

it('preserves full-builder rejection for a disabled out-of-bounds instance and the global limit', async () => {
  const f = await fixture(),
    worker = new LayoutWorker(),
    owner = f.bench(1, 0, 0);
  const next = f.add(f.snapshot, owner);
  const first = await worker.prepare(
    f.job(f.snapshot, f.initial.publication.manifest, f.baseDirectory, next, owner),
  );
  const invalid = { ...owner, enabled: false, position: { ...owner.position, x: 1000 } };
  const disabled = {
    ...next,
    revision: next.revision + 1,
    instances: [...f.snapshot.instances, invalid],
  };
  await expect(
    worker.prepare(f.job(next, first.manifest, first.stagingDirectory, disabled, owner)),
  ).rejects.toThrow(/bounds/i);
  const tooMany = {
    ...next,
    revision: next.revision + 1,
    instances: Array.from({ length: 10001 }, (_, i) => ({ ...owner, entityId: 'instance-' + i })),
  };
  await expect(
    worker.prepare(f.job(next, first.manifest, first.stagingDirectory, tooMany, owner)),
  ).rejects.toMatchObject({ name: 'WorldPublicationContentLimitError' });
});

it('keeps unchanged building references and still checks every mismatching building value', async () => {
  const f = await fixture(),
    owner = f.bench(1, -5, 0),
    next = f.add(f.snapshot, owner);
  const ref = await f.full(next);
  const worker = new LayoutWorker();
  const result = await worker.prepare(
    f.job(f.snapshot, f.initial.publication.manifest, f.baseDirectory, next, owner),
  );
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
