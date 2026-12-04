import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import {
  STATIC_PLACEMENT_ASSET_ID,
  STATIC_PLACEMENT_COOLDOWN_MS,
  type StaticObjectInstance,
  type WorldLayoutSnapshot,
} from '../packages/contracts/src/index.js';
import { readAuthoringRelease } from '../apps/server/src/layout/release.js';
import { resolveStaticPlacement } from '../apps/server/src/layout/placement-pose.js';
import type {
  PreparationJob,
  PreparationReply,
} from '../apps/server/src/layout/preparation-types.js';
import { buildTerrainPlacementWorld } from './helpers/terrain-placement-world.js';

// RSS is process-wide in Node. Use a single preparation worker and an idle driver, without a room or browser.
const burst = process.argv.includes('--burst');
const temp = await mkdtemp(join(tmpdir(), 'su-worker-memory-'));
const worker = new Worker(resolve('dist/server/preparation-worker.mjs'), {
  env: { ...process.env, SU_LAYOUT_VERIFY_FULL: '0' },
  execArgv: [],
});
try {
  const release = await readAuthoringRelease(
    await buildTerrainPlacementWorld(temp, true, burst ? 10 : undefined),
  );
  let before: WorldLayoutSnapshot = {
    formatVersion: 1,
    revision: 1,
    worldId: release.definition.worldId,
    seedVersion: release.metadata.seedVersion,
    assetReleaseVersion: release.metadata.assetReleaseVersion,
    instances: release.seed,
  };
  let directory = join(temp, 'initial');
  const job = async (
    snapshot: WorldLayoutSnapshot,
    stagingDirectory: string,
    change?: PreparationJob['change'],
  ) => {
    const received = once(worker, 'message');
    const id = randomUUID();
    worker.postMessage({
      id,
      operationId: id,
      worldEpoch: 'memory',
      releaseDirectory: release.directory,
      assetReleaseVersion: snapshot.assetReleaseVersion,
      stagingDirectory,
      snapshot,
      change,
      beforeMapVersion: change?.beforeManifest.mapVersion,
      baseDirectory: change && directory,
    } satisfies PreparationJob);
    const [reply] = (await received) as [PreparationReply];
    assert.ok(reply.ok, JSON.stringify(reply.ok ? null : reply));
    return reply.value;
  };
  let publication = await job(before, directory);
  const memory = async () => {
    const heap = await worker.getHeapStatistics();
    return {
      rss: process.memoryUsage.rss(),
      workerUsedHeap: heap.used_heap_size,
      workerHeapTotal: heap.total_heap_size,
      workerExternal: heap.external_memory,
    };
  };
  const samples = [];
  let owner: StaticObjectInstance | undefined;
  const warm = 20,
    count = 60;
  for (let i = 0; i < warm + count * (burst ? 3 : 1); i++) {
    if (i && !burst) await delay(STATIC_PLACEMENT_COOLDOWN_MS);
    if (i === warm) samples.push(await memory());
    const remove = i % 2 === 1;
    if (!remove)
      owner = resolveStaticPlacement(release, {
        operationId: randomUUID(),
        assetId: STATIC_PLACEMENT_ASSET_ID,
        worldEpoch: 'memory',
        assetReleaseVersion: before.assetReleaseVersion,
        expectedLayoutRevision: before.revision,
        placementCatalogVersion: 'a'.repeat(64),
        position: { x: 0, z: 0 },
        yawStep: 0,
      });
    assert.ok(owner);
    const next = {
      ...before,
      revision: before.revision + 1,
      instances: remove
        ? before.instances.map((r) =>
            r.entityId === owner!.entityId
              ? { ...r, enabled: false, instanceRevision: r.instanceRevision + 1 }
              : r,
          )
        : [...before.instances, owner],
    };
    const stage = join(temp, 'edit-' + i);
    publication = await job(next, stage, {
      beforeSnapshot: before,
      beforeManifest: publication.manifest,
      owner,
    });
    assert.equal(publication.mode, 'incremental', publication.fallbackReason ?? '');
    await rm(directory, { recursive: true });
    directory = stage;
    before = next;
    if (i >= warm) samples.push(await memory());
  }
  for (let offset = 0; offset + count < samples.length; offset += count) {
    const start = samples[offset],
      end = samples[offset + count];
    console.log(
      JSON.stringify({
        schedule: burst ? 'back-to-back, 10 m cells' : 'R1, game cooldown',
        warmupEdits: warm,
        offset,
        measuredEdits: count,
        start,
        end,
        maxRss: Math.max(...samples.slice(offset, offset + count + 1).map((s) => s.rss)),
        growthPercent: (end.rss / start.rss - 1) * 100,
        workerHeapGrowthPercent: (end.workerUsedHeap / start.workerUsedHeap - 1) * 100,
      }),
    );
  }
} finally {
  await worker.terminate();
  await rm(temp, { recursive: true, force: true });
}
