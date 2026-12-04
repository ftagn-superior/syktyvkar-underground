import { loadPublicationFromHttp } from '../packages/contracts/src/index.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@colyseus/sdk';
import type { RemoveStaticResult, WorldManifest } from '../packages/contracts/src/index.js';
import type { WorldState } from '../packages/protocol/src/index.js';
import { loginAdminAccount, responseCookie } from './helpers/account-fixture.js';
import { createSavedTerrainServer } from './helpers/saved-terrain-server.js';
import { prepareSdk } from './helpers/prepare.js';
import { percentile } from './helpers/static-layout-profile-metrics.js';
import { baselineLayoutSha, readLayout } from './perf-city/layout.js';

// Isolate the room-thread condition in §2 from browser render time. R2 performance acceptance uses the browser profile.
const snapshotFile = process.env.SU_LAYOUT_PROFILE_SNAPSHOT;
assert.ok(
  snapshotFile && process.env.SU_TEST_DATABASE_URL,
  'Set SU_LAYOUT_PROFILE_SNAPSHOT and SU_TEST_DATABASE_URL',
);
const { snapshot, digest } = await readLayout(snapshotFile, baselineLayoutSha, 'ring-block');
const app = await createSavedTerrainServer({
  worldDirectory: 'dist/worlds/ring-block',
  snapshotFile,
  modelCatalogDirectory: 'dist/model-catalogs/ring-block',
  expectedMapVersion: 'daf6330c1cf23cfa48fe7ffbc1ac8821b5b63f7ee493678f4fa1745b63634fd8',
});
async function until(ready: () => boolean) {
  const start = performance.now();
  while (!ready()) {
    assert.ok(performance.now() - start < 60000, 'City edit timed out');
    await delay(20);
  }
}
try {
  assert.equal(app.info.layoutRevision, snapshot.revision);
  const manifest: WorldManifest = await loadPublicationFromHttp(app.url + app.info.manifestUrl);
  const ids = [
    ...new Set(Object.values(manifest.generatedSupports ?? {}).map((s) => s.ownerId)),
  ].slice(0, 11);
  assert.equal(ids.length, 11);
  const cookie = responseCookie(
    (await loginAdminAccount(app.url, 's98-condition', app.accounts.store)).result,
    'su_session',
  );
  const room = await new Client(app.url, { headers: { Cookie: cookie } }).joinById<WorldState>(
    app.info.roomId,
    { ...app.info, accountMode: 'account' },
  );
  try {
    room.reconnection.enabled = false;
    const replies: RemoveStaticResult[] = [];
    room.onMessage<RemoveStaticResult>('staticRemovalResult', (r) => replies.push(r));
    for (const msg of ['problem', 'inventory', 'resync']) room.onMessage(msg, () => {});
    prepareSdk(room);
    await until(() => !!room.state?.players?.has(room.sessionId));
    const values = [];
    for (const [i, entityId] of ids.entries()) {
      if (i) await delay(2050);
      const operationId = randomUUID();
      room.send('removeStatic', {
        entityId,
        operationId,
        worldEpoch: app.info.worldEpoch,
        assetReleaseVersion: app.info.assetReleaseVersion,
        expectedLayoutRevision: snapshot.revision + i,
      });
      await until(() => replies.length === i + 1 && !app.room.diagnostics().staticPlacementBusy);
      assert.ok(replies[i].ok, JSON.stringify(replies[i]));
      const op = app.room
        .diagnostics()
        .staticPlacementHistory.find((t) => t.operationId === operationId)!;
      assert.equal(op.revision, snapshot.revision + i + 1);
      console.log(
        JSON.stringify({
          revision: op.revision,
          kind: op.kind,
          mode: op.mode,
          measured: i > 0,
          postWorkerMs: op.postWorkerMs,
          workerBuildMs: op.workerBuildMs,
          workerWriteMs: op.workerWriteMs,
          stages: op.stages,
        }),
      );
      if (i) values.push(op.postWorkerMs);
    }
    console.log(
      JSON.stringify({
        sha256: digest,
        startMapVersion: manifest.mapVersion,
        kind: 'remove',
        samples: values.length,
        postWorkerMs: {
          p50: percentile(values, 0.5),
          p90: percentile(values, 0.9),
          max: Math.max(...values),
        },
      }),
    );
  } finally {
    await room.leave();
  }
} finally {
  await app.close();
}
