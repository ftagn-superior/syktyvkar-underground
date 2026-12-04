import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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
import { writeWorldPublication } from '../packages/world-release/src/index.js';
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
    let baseDirectory = join(temp, label + '-base');
    await writeWorldPublication(before.publication, baseDirectory, 8);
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
        stagingDirectory: join(temp, 'built-warm'),
      });
    console.log(
      JSON.stringify({
        fixture: label,
        revision: snap.revision,
        layoutHash: before.hash,
        mapVersion: before.publication.manifest.mapVersion,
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
      const edit = String(i),
        stagingDirectory = join(temp, label + '-' + i);
      const result = await request({
        ...jobBase,
        id: edit,
        operationId: edit,
        snapshot: next,
        stagingDirectory,
        baseDirectory,
        beforeMapVersion: before.publication.manifest.mapVersion,
        change: { beforeSnapshot: snap, beforeManifest: before.publication.manifest, owner },
      });
      assert.equal(
        result.mode,
        label === 'v2' || i > 0 ? 'incremental' : 'full',
        result.fallbackReason ?? '',
      );
      const reference = await publish(next);
      assert.equal(canonicalJson(result.manifest), canonicalJson(reference.publication.manifest));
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
      const files = (await readdir(stagingDirectory, { recursive: true, withFileTypes: true }))
        .filter((d) => d.isFile())
        .map((d) => join(d.parentPath, d.name).slice(stagingDirectory.length + 1))
        .sort();
      assert.deepEqual(files, [...reference.publication.payloads.keys(), 'manifest.json'].sort());
      assert.equal(
        await readFile(join(stagingDirectory, 'manifest.json'), 'utf8'),
        JSON.stringify(reference.publication.manifest, null, 2) + '\n',
      );
      for (const [path, bytes] of reference.publication.payloads)
        assert.equal((await readFile(join(stagingDirectory, path))).compare(bytes), 0, path);
      console.log(
        JSON.stringify({
          fixture: label,
          revision: next.revision,
          kind: remove ? 'remove' : 'place',
          mode: result.mode,
          writtenFiles: result.writtenFiles,
          linkedFiles: result.linkedFiles,
          writtenBytes: result.writtenBytes,
          linkedBytes: result.linkedBytes,
          stages: result.stages,
        }),
      );
      await rm(baseDirectory, { recursive: true, force: true });
      baseDirectory = stagingDirectory;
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
