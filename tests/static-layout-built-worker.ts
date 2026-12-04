import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  canonicalJson,
  changedWorldPublicationCells,
  STATIC_PLACEMENT_ASSET_ID,
  type StaticObjectInstance,
  type WorldLayoutSnapshot,
} from '../packages/contracts/src/index.js';
import { storeLayoutPublication } from '../apps/server/src/layout/prepare.js';
import { assertStoredPartition } from './helpers/publication.js';
import { partitionPublication } from '../packages/world-release/src/index.js';
import {
  readAuthoringRelease,
  createReleaseLayoutPublisher,
  applyPreparedLayoutDelta,
} from '../apps/server/src/layout/release.js';
import { worldCompatibility } from '../apps/server/src/items/store.js';
import { resolveStaticPlacement } from '../apps/server/src/layout/placement-pose.js';
import type {
  PreparationJob,
  PreparationReply,
} from '../apps/server/src/layout/preparation-types.js';
import { buildTerrainPlacementWorld } from './helpers/terrain-placement-world.js';
import { readLayout, baselineLayoutSha } from './perf-city/layout.js';

const temp = await mkdtemp(join(tmpdir(), 'su-built-layout-'));
const verify = async (directory: string, label: string, saved?: WorldLayoutSnapshot) => {
  const worker = new Worker(resolve('dist/server/preparation-worker.mjs'), {
    env: { ...process.env, SU_LAYOUT_VERIFY_FULL: '1' },
    execArgv: [],
  });
  try {
    const release = await readAuthoringRelease(directory);
    const publish = createReleaseLayoutPublisher(release);
    let snap: WorldLayoutSnapshot = saved ?? {
      formatVersion: 1,
      revision: 1,
      seedVersion: release.metadata.seedVersion,
      worldId: release.definition.worldId,
      assetReleaseVersion: release.metadata.assetReleaseVersion,
      instances: release.seed,
    };
    let before = await publish(snap);
    const stored = await storeLayoutPublication(release.directory, before.publication);
    let assembled = stored.assembled;
    const request = async (job: PreparationJob) => {
      const received = once(worker, 'message');
      worker.postMessage(job);
      const [reply] = (await received) as [PreparationReply];
      assert.ok(reply.ok, JSON.stringify(reply.ok ? null : reply));
      return reply.value;
    };
    const owners: StaticObjectInstance[] = saved
      ? [
          ...new Set(
            Object.values(before.publication.manifest.generatedSupports ?? {}).map(
              (s) => s.ownerId,
            ),
          ),
        ]
          .slice(0, 3)
          .map((id) => snap.instances.find((i) => i.entityId === id && i.enabled)!)
      : label === 'v1'
        ? [release.seed[0]]
        : [
            resolveStaticPlacement(release, {
              operationId: '00000000-0000-4000-8000-000000000098',
              assetId: STATIC_PLACEMENT_ASSET_ID,
              worldEpoch: 'built',
              assetReleaseVersion: snap.assetReleaseVersion,
              expectedLayoutRevision: snap.revision,
              placementCatalogVersion: 'a'.repeat(64),
              position: { x: 0, z: 0 },
              yawStep: 0,
            }),
          ];
    if (saved) assert.equal(owners.length, 3);
    const edits = label === 'v2' ? [...owners, ...owners] : owners;
    const jobBase = {
      worldEpoch: 'built',
      assetReleaseVersion: snap.assetReleaseVersion,
      releaseDirectory: release.directory,
    };
    // Seed this worker's candidate using its own full path. The following edits are all incremental.
    if (label === 'v2')
      await request({
        ...jobBase,
        id: 'warm',
        operationId: 'warm',
        snapshot: snap,
        persist: false,
      });
    console.log(
      JSON.stringify({
        fixture: label,
        revision: snap.revision,
        layoutHash: before.hash,
        mapVersion: assembled.rootSha,
        legacyMapVersion: before.publication.manifest.mapVersion,
      }),
    );
    for (const [i, owner] of edits.entries()) {
      const remove = snap.instances.some((r) => r.entityId === owner.entityId && r.enabled);
      const next = {
        ...snap,
        revision: snap.revision + 1,
        instances: remove
          ? snap.instances.map((r) =>
              r.entityId === owner.entityId
                ? { ...r, enabled: false, instanceRevision: r.instanceRevision + 1 }
                : r,
            )
          : [...snap.instances, owner],
      };
      const edit = String(i);
      const result = await request({
        ...jobBase,
        id: edit,
        operationId: edit,
        snapshot: next,
        change: { beforeSnapshot: snap, beforeMapVersion: assembled.rootSha, owner },
      });
      assert.equal(
        result.mode,
        label === 'v2' || i > 0 ? 'incremental' : 'full',
        result.fallbackReason ?? '',
      );
      const reference = await publish(next);
      const full = partitionPublication(reference.publication);
      assembled = assembled.next(result.rootSha, result.root, result.changedParts);
      assert.equal(assembled.rootSha, full.root.sha);
      assert.equal(
        canonicalJson(assembled.manifest),
        canonicalJson({ ...reference.publication.manifest, mapVersion: full.root.sha }),
      );
      await assertStoredPartition(stored.store, full, reference.publication);
      assert.equal(result.layoutHash, reference.hash);
      assert.equal(result.compatibilityHash, worldCompatibility(reference.world));
      assert.deepEqual(
        result.changedCellIds,
        changedWorldPublicationCells(before.publication.manifest, reference.publication.manifest),
      );
      assert.equal(
        canonicalJson(applyPreparedLayoutDelta(release, next, before.world, result.geometryDelta!)),
        canonicalJson(reference.world),
      );
      console.log(
        JSON.stringify({
          fixture: label,
          revision: next.revision,
          kind: remove ? 'remove' : 'place',
          mode: result.mode,
          writtenObjects: result.writtenObjects,
          writtenBytes: result.writtenBytes,
          stages: result.stages,
        }),
      );
      await stored.store.remove(result.releasedObjects);
      before = reference;
      snap = next;
    }
  } finally {
    await worker.terminate();
  }
};
try {
  if (process.env.SU_LAYOUT_PROFILE_SNAPSHOT) {
    const { snapshot } = await readLayout(
      process.env.SU_LAYOUT_PROFILE_SNAPSHOT,
      baselineLayoutSha,
      'ring-block',
    );
    await verify(resolve('dist/worlds/ring-block'), 'city', snapshot);
  } else {
    await verify(resolve('dist/worlds/terrain-lab'), 'v1');
    await verify(await buildTerrainPlacementWorld(temp, true, 10), 'v2');
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
