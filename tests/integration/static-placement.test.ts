import { ContentStore, hash } from '../../packages/world-release/src/index.js';
import { readStoredPublication } from '../../apps/server/src/layout/stored-publication.js';
import { assertStoreContents } from '../helpers/publication.js';
import { partPath, type WorldPublicationRoot } from '../../packages/contracts/src/index.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, type Room } from '@colyseus/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGameServer } from '../helpers/game-server.js';
import {
  createAccountFixture,
  loginAccount,
  loginAdminAccount,
  responseCookie,
} from '../helpers/account-fixture.js';
import { prepareSdk } from '../helpers/prepare.js';
import { buildStaticPlacementWorld } from '../helpers/static-placement-world.js';
import type {
  PlaceStaticRequest,
  PlaceStaticResult,
  WorldInfo,
  ActionResult,
} from '../../packages/contracts/src/index.js';
import { MoveInputSchema } from '../../packages/protocol/src/index.js';
import { LayoutPreparation } from '../../apps/server/src/layout/preparation.js';
import type { WorldState } from '../../packages/protocol/src/index.js';
import { AuthoritativeWorld } from '../../packages/simulation/src/server.js';
import { StaticLayoutStore } from '../../apps/server/src/layout/store.js';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let n = 0; n < 500; n++) {
    if (await predicate()) return;
    await wait(20);
  }
  throw new Error('Static placement timed out');
}
describe.skipIf(!process.env.SU_TEST_DATABASE_URL)('live static placement', () => {
  let directory: string,
    worldDirectory: string,
    fixture: Awaited<ReturnType<typeof createAccountFixture>>;
  let app: Awaited<ReturnType<typeof createGameServer>>, info: WorldInfo;
  const rooms: Room<WorldState>[] = [];
  async function start(prepareTimeoutMs = 1000) {
    app = await createGameServer({
      port: 0,
      accounts: fixture,
      worldDirectory,
      prepareTimeoutMs,
    });
    fixture.config.publicOrigin = app.url;
    info = await fetch(app.url + '/api/world').then((r) => r.json());
  }
  async function connect(cookie?: string, automatic = true) {
    info = await fetch(app.url + '/api/world').then((r) => r.json());
    const room = await new Client(
      app.url,
      cookie ? { headers: { Cookie: cookie } } : {},
    ).joinById<WorldState>(info.roomId, { ...info, accountMode: cookie ? 'account' : 'guest' });
    rooms.push(room);
    room.reconnection.enabled = false;
    const results: PlaceStaticResult[] = [],
      actions: ActionResult[] = [];
    room.onMessage('staticPlacementResult', (r) => results.push(r));
    room.onMessage('actionResult', (r) => actions.push(r));
    for (const message of ['problem', 'resync', 'inventory', 'layoutChanged'])
      room.onMessage(message, () => {});
    const preparation = prepareSdk(room, automatic);
    if (!automatic) {
      await until(() => preparation.plans.length > 0);
      preparation.ready();
    }
    await until(() => room.state?.players?.has(room.sessionId));
    return { room, results, actions, preparation };
  }
  function request(): PlaceStaticRequest {
    return {
      operationId: randomUUID(),
      worldEpoch: info.worldEpoch,
      assetReleaseVersion: info.assetReleaseVersion!,
      assetId: 'bench-0152a250d22ef0a9',
      placementCatalogVersion: info.placementCatalog!.placementCatalogVersion,
      expectedLayoutRevision: info.layoutRevision!,
      position: { x: 10, z: 10 },
      yawStep: 6,
    };
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'su-live-static-'));
    worldDirectory = await buildStaticPlacementWorld(directory);
    fixture = await createAccountFixture(process.env.SU_TEST_DATABASE_URL!);
    await start();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(rooms.splice(0).map((r) => r.leave()));
    await app?.close();
    await fixture?.close();
    await rm(directory, { recursive: true, force: true });
  });
  it('opens privately, commits once, switches both client revisions and survives restart', async () => {
    const cookie = responseCookie(
      (await loginAdminAccount(app.url, 'builder', fixture.store)).result,
      'su_session',
    );
    const owner = await connect(cookie),
      observer = await connect();
    owner.room.send('requestChat', {
      requestId: 1,
      worldEpoch: info.worldEpoch,
      text: '/motherlode',
    });
    await until(() => owner.actions.length === 1);
    expect(owner.actions[0]).toMatchObject({ ok: true, effect: { kind: 'staticPlacement' } });
    const initial = { x: app.room.state.players.get(owner.room.sessionId)!.x };
    const req = request();
    owner.room.send('placeStatic', req);
    owner.room.send('placeStatic', req);
    await until(() => owner.results.length === 2 && !app.room.state.paused);
    expect(owner.results[0], JSON.stringify(owner.results[0])).toMatchObject({
      ok: true,
      entityId: `placed_${req.operationId}`,
    });
    expect(owner.results[1]).toEqual(owner.results[0]);
    expect(owner.preparation.changes).toHaveLength(1);
    expect(observer.preparation.changes).toHaveLength(1);
    expect(owner.preparation.changes[0]).toMatchObject({
      operationId: req.operationId,
      previousLayoutRevision: req.expectedLayoutRevision,
      publication: { layoutRevision: req.expectedLayoutRevision + 1 },
    });
    expect(owner.preparation.changes[0].changedCellIds.length).toBeGreaterThan(0);
    expect(app.room.state.players.get(owner.room.sessionId)!.x).toBeCloseTo(initial.x);
    expect(observer.actions).toEqual([]);
    expect(app.room.state.players.get(owner.room.sessionId)!.chatText).toBe('');
    const rows = (
      await fixture.pool.query("SELECT * FROM world_static_operations WHERE source='game'")
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].account_id).toBeTruthy();
    owner.room.send('placeStatic', { ...req, worldEpoch: 'old', expectedLayoutRevision: 999 });
    await until(() => owner.results.length === 3);
    expect(owner.results[2]).toEqual(owner.results[0]);
    owner.room.send('placeStatic', { ...req, yawStep: 1 });
    await until(() => owner.results.length === 4);
    expect(owner.results[3]).toMatchObject({ code: 'OPERATION_CONFLICT' });
    const current = await fetch(app.url + '/api/world').then((r) => r.json());
    expect(current.worldEpoch).toBe(info.worldEpoch);
    expect(current.mapVersion).not.toBe(info.mapVersion);
    expect((await fetch(app.url + current.manifestUrl)).status).toBe(200);
    await Promise.all(rooms.splice(0).map((r) => r.leave()));
    await app.close();
    await start();
    const restored = await connect(cookie);
    restored.room.send('placeStatic', req);
    await until(() => restored.results.length === 1);
    expect(restored.results[0]).toEqual(owner.results[0]);
    expect(
      (
        await fixture.pool.query(
          'SELECT count(*)::int AS n FROM world_static_instances WHERE entity_id=$1',
          [`placed_${req.operationId}`],
        )
      ).rows[0].n,
    ).toBe(1);
  }, 30000);
  it('resolves a lost commit acknowledgement before resuming the changed geometry', async () => {
    const cookie = responseCookie(
      (await loginAdminAccount(app.url, 'uncertain', fixture.store)).result,
      'su_session',
    );
    const owner = await connect(cookie);
    const req = request();
    const original = StaticLayoutStore.prototype.createGame;
    vi.spyOn(StaticLayoutStore.prototype, 'createGame').mockImplementationOnce(async function (
      this: StaticLayoutStore,
      ...args
    ) {
      await original.apply(this, args);
      throw new Error('lost commit acknowledgement');
    });
    owner.room.send('placeStatic', req);
    await until(() => owner.results.length === 1 && !app.room.state.paused);
    expect(owner.results[0]).toMatchObject({ ok: true });
    expect(
      (
        await fixture.pool.query(
          "SELECT count(*)::int AS n FROM world_static_operations WHERE source='game'",
        )
      ).rows[0].n,
    ).toBe(1);
    expect(app.room.isReady()).toBe(true);
  }, 20000);
  it('keeps a committed geometry failure unavailable until a normal restart restores the saved instance', async () => {
    const cookie = responseCookie(
      (await loginAdminAccount(app.url, 'apply-failure', fixture.store)).result,
      'su_session',
    );
    const owner = await connect(cookie);
    const req = request();
    const prepare = AuthoritativeWorld.prototype.prepareStaticReplacement;
    vi.spyOn(AuthoritativeWorld.prototype, 'prepareStaticReplacement').mockImplementationOnce(
      function (this: AuthoritativeWorld, definition) {
        const staged = prepare.call(this, definition);
        return {
          ...staged,
          commit: () => {
            throw new Error('injected Havok apply failure');
          },
        };
      },
    );
    owner.room.send('placeStatic', req);
    await until(() => !app.room.isReady());
    await until(() => owner.results.length > 0);
    expect(app.room.state.paused).toBe(true);
    expect((await fetch(app.url + '/health/ready')).status).toBe(503);
    expect(
      (
        await fixture.pool.query(
          "SELECT count(*)::int AS n FROM world_static_operations WHERE source='game'",
        )
      ).rows[0].n,
    ).toBe(1);
    await Promise.allSettled(rooms.splice(0).map((r) => r.leave()));
    await app.close();
    await start();
    const restored = await connect(cookie);
    restored.room.send('placeStatic', req);
    await until(() => restored.results.length === 1);
    expect(restored.results[0]).toMatchObject({ ok: true, entityId: `placed_${req.operationId}` });
    expect(app.room.isReady()).toBe(true);
  }, 20000);

  it('publishes several additions and releases old runtime publications after every client acknowledgement', async () => {
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'sequential', fixture.store)).result,
        'su_session',
      ),
    );
    await connect();
    let previous = info.manifestUrl;
    const bodies = app.room.diagnostics().bodies;
    for (let n = 0; n < 3; n++) {
      if (n) await wait(2050);
      info = await fetch(app.url + '/api/world').then((r) => r.json());
      owner.room.send('placeStatic', {
        ...request(),
        position: { x: 10, z: 6 + n * 4 },
        yawStep: 0,
      });
      await until(() => owner.results.length === n + 1 && !app.room.state.paused);
      expect(owner.results[n]).toMatchObject({ ok: true });
      const current = await fetch(app.url + '/api/world').then((r) => r.json());
      await until(async () => (await fetch(app.url + previous)).status === 404);
      expect((await fetch(app.url + previous)).status).toBe(404);
      expect((await fetch(app.url + current.manifestUrl)).status).toBe(200);
      expect(app.room.diagnostics().bodies).toBe(bodies + n + 1);
      previous = current.manifestUrl;
    }
    expect(
      (
        await fixture.pool.query(
          "SELECT count(*)::int AS n FROM world_static_operations WHERE source='game'",
        )
      ).rows[0].n,
    ).toBe(3);
    await until(() => !app.room.diagnostics().staticPlacementBusy);
    const store = new ContentStore(join(worldDirectory, 'store')),
      finalVersion = app.room.state.mapVersion;
    const final = await readStoredPublication(store, finalVersion);
    await app.close();
    await assertStoreContents(store, final.assembled.objects.keys());
    const orphan = Buffer.from('uncommitted candidate');
    await store.put(hash(orphan), orphan);
    const path = join(store.directory, 'objects', '00');
    await mkdir(path, { recursive: true });
    await writeFile(join(path, '.tmp-interrupted'), 'partial');
    vi.stubEnv('SU_STORE_VERIFY', '1');
    try {
      await start();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(info.mapVersion).toBe(finalVersion);
    await expect(access(join(path, '.tmp-interrupted'))).rejects.toThrow();
    await expect(access(store.objectPath(hash(orphan)))).rejects.toThrow();
    await until(
      async () =>
        !(await fetch(app.url + '/api/diagnostics').then((r) => r.json())).worldEncodings.working,
    );
    await assertStoreContents(store, final.assembled.objects.keys());
  }, 20000);

  it('rolls back a failed SQL insert and preserves item ownership before retrying the same operation', async () => {
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'rollback', fixture.store)).result,
        'su_session',
      ),
    );
    owner.room.send('requestChat', {
      requestId: 1,
      worldEpoch: info.worldEpoch,
      text: '/giveme wooden-crate',
    });
    await until(() => owner.actions.length === 1);
    expect(owner.actions[0].ok).toBe(true);
    const itemOwnership = (
      await fixture.pool.query(
        'SELECT id,world_id,slot_id,placement_version FROM item_instances ORDER BY id',
      )
    ).rows;
    const before = (
      await fixture.pool.query(
        'SELECT revision,validated_revision,validated_hash FROM world_layouts',
      )
    ).rows;
    const compatibility = (
      await fixture.pool.query('SELECT compatibility_hash FROM persistent_worlds')
    ).rows;
    await fixture.pool
      .query(`CREATE FUNCTION reject_game_creation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.entity_id LIKE 'placed_%' THEN RAISE EXCEPTION 'injected insert failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_game_creation AFTER INSERT ON world_static_instances FOR EACH ROW EXECUTE FUNCTION reject_game_creation();`);
    try {
      owner.room.send('placeStatic', request());
      await until(() => app.room.state.pauseReason === 'STORAGE_UNAVAILABLE');
      expect(
        (
          await fixture.pool.query(
            'SELECT revision,validated_revision,validated_hash FROM world_layouts',
          )
        ).rows,
      ).toEqual(before);
      expect(
        (await fixture.pool.query('SELECT compatibility_hash FROM persistent_worlds')).rows,
      ).toEqual(compatibility);
      expect(
        (await fixture.pool.query("SELECT 1 FROM world_static_operations WHERE source='game'"))
          .rows,
      ).toEqual([]);
      expect(
        (
          await fixture.pool.query(
            'SELECT id,world_id,slot_id,placement_version FROM item_instances ORDER BY id',
          )
        ).rows,
      ).toEqual(itemOwnership);
    } finally {
      await fixture.pool.query(
        'DROP TRIGGER reject_game_creation ON world_static_instances; DROP FUNCTION reject_game_creation();',
      );
    }
    await until(() => owner.results.length === 1 && !app.room.state.paused);
    expect(owner.results[0]).toMatchObject({ ok: true });
    expect(
      (
        await fixture.pool.query(
          'SELECT id,world_id,slot_id,placement_version FROM item_instances ORDER BY id',
        )
      ).rows,
    ).toEqual(itemOwnership);
  }, 20000);

  it('keeps simulation, entry and item commands ready while an old client is retained, then evicts it', async () => {
    await app.close();
    await start(8000);
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'nonblocking', fixture.store)).result,
        'su_session',
      ),
    );
    const slow = await connect(undefined, false);
    const old = slow.preparation.plans.at(-1)!;
    const oldManifest = info.manifestUrl;
    const oldRoot: WorldPublicationRoot = await fetch(app.url + oldManifest).then((r) => r.json());
    owner.room.send('placeStatic', request());
    await until(() => owner.results.length === 1 && slow.preparation.changes.length === 1);
    expect(owner.results[0]).toMatchObject({ ok: true });
    expect(app.room.state.paused).toBe(false);
    const tick = app.room.state.serverTick;
    slow.preparation.ready(old);
    slow.preparation.applied({
      ...slow.preparation.changes[0],
      publication: { ...slow.preparation.changes[0].publication, mapVersion: old.mapVersion },
    });
    await wait(5000);
    expect(app.room.diagnostics().staticPlacementBusy).toBe(true);
    expect(app.room.state.paused).toBe(false);
    expect(app.room.state.serverTick).toBeGreaterThan(tick);
    expect(app.room.isReady()).toBe(true);
    expect((await fetch(app.url + '/health/ready')).status).toBe(200);
    expect((await fetch(app.url + oldManifest)).status).toBe(200);
    const url = new URL(slow.preparation.changes[0].publication.manifestUrl, app.url);
    const readCompressed = async (path: URL, sha: string) => {
      const r = await fetch(path, { headers: { 'accept-encoding': 'br, gzip' } });
      expect(r.headers.get('content-encoding')).toBe('br');
      expect(r.headers.get('cache-control')).toContain('immutable');
      const bytes = Buffer.from(await r.arrayBuffer());
      expect(hash(bytes)).toBe(sha);
      return JSON.parse(bytes.toString());
    };
    const root: WorldPublicationRoot = await readCompressed(
      url,
      slow.preparation.changes[0].publication.mapVersion,
    );
    for (const [i, h] of root.cells.entries())
      if (oldRoot.cells[i] !== h) {
        await readCompressed(new URL(partPath(h), url), h);
        await readCompressed(
          new URL(partPath(oldRoot.cells[i]), new URL(oldManifest, app.url)),
          oldRoot.cells[i],
        );
      }
    info = await fetch(app.url + '/api/world').then((r) => r.json());
    owner.room.send('placeStatic', { ...request(), position: { x: 10, z: 14 } });
    await until(() => owner.results.length === 2);
    expect(owner.results[1]).toMatchObject({ code: 'WORLD_NOT_READY' });
    owner.room.send('requestChat', {
      requestId: 9,
      worldEpoch: info.worldEpoch,
      text: '/giveme wooden-crate',
    });
    await until(() => owner.actions.length === 1);
    expect(owner.actions[0].ok).toBe(true);
    const joined = await connect();
    expect(joined.preparation.plans[0].layoutRevision).toBe(info.layoutRevision);
    expect(joined.preparation.plans[0].mapVersion).toBe(info.mapVersion);
    await until(() => !app.room.state.players.has(slow.room.sessionId));
    await until(async () => (await fetch(app.url + oldManifest)).status === 404);
    expect(app.room.isReady()).toBe(true);
    expect(app.room.state.players.has(owner.room.sessionId)).toBe(true);
  }, 20000);

  it('does not recreate a successful local plan while layoutApplied is still in flight', async () => {
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'local-ready', fixture.store)).result,
        'su_session',
      ),
    );
    const observer = await connect(undefined, false);
    owner.room.send('placeStatic', request());
    await until(
      () => owner.results.length === 1 && observer.preparation.plans.at(-1)?.reason === 'layout',
    );
    const plan = observer.preparation.plans.at(-1)!;
    observer.preparation.ready(plan);
    await until(() =>
      observer.preparation.results.some(
        (result) => result.prepareId === plan.prepareId && result.ok,
      ),
    );
    const count = observer.preparation.plans.length;
    const tick = app.room.state.serverTick;
    await wait(150);
    expect(app.room.state.serverTick).toBeGreaterThan(tick);
    expect(observer.preparation.plans).toHaveLength(count);
    expect(app.room.state.players.has(observer.room.sessionId)).toBe(true);
    observer.preparation.applied();
    await until(() => app.room.diagnostics().layoutTransitionPending.length === 0);
  }, 15000);

  it('supplies the current publication when authentication overlaps a layout commit', async () => {
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'join-race', fixture.store)).result,
        'su_session',
      ),
    );
    const old = { ...info };
    const original = app.room.onAuth;
    let release!: () => void;
    let authenticated = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(app.room, 'onAuth').mockImplementationOnce(async (...args) => {
      const result = await original.apply(app.room, args);
      authenticated = true;
      await gate;
      return result;
    });
    const joining = new Client(app.url).joinById<WorldState>(old.roomId, {
      ...old,
      accountMode: 'guest',
    });
    try {
      await until(() => authenticated);
      owner.room.send('placeStatic', request());
      await until(() => owner.results.length === 1);
      expect(owner.results[0].ok).toBe(true);
    } finally {
      release();
    }
    const joined = await joining;
    rooms.push(joined);
    joined.reconnection.enabled = false;
    for (const message of ['problem', 'resync', 'inventory']) joined.onMessage(message, () => {});
    const preparation = prepareSdk(joined);
    await until(
      () => preparation.changes.length === 1 && joined.state?.players?.has(joined.sessionId),
    );
    expect(preparation.changes[0].publication).toMatchObject({
      mapVersion: app.room.state.mapVersion,
      layoutRevision: app.room.state.layoutRevision,
    });
    expect(preparation.changes[0].publication.mapVersion).not.toBe(old.mapVersion);
    expect(preparation.plans.at(-1)?.mapVersion).toBe(app.room.state.mapVersion);
  }, 15000);

  it('serves movement, inventory commands and new entry while publication preparation is pending', async () => {
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'background', fixture.store)).result,
        'su_session',
      ),
    );
    const observer = await connect();
    const original = LayoutPreparation.prototype.prepare;
    let release!: () => void;
    let preparing = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(LayoutPreparation.prototype, 'prepare').mockImplementationOnce(async function (
      this: LayoutPreparation,
      ...args
    ) {
      preparing = true;
      await gate;
      return original.apply(this, args);
    });
    const req = request();
    try {
      owner.room.send('placeStatic', req);
      await until(() => preparing);
      const tick = app.room.state.serverTick;
      const x = app.room.state.players.get(observer.room.sessionId)!.x;
      const input = observer.room.input({ type: MoveInputSchema, mode: 'reliable' });
      input.data.moveX = 1;
      const movement = setInterval(() => input.send(), 16);
      try {
        await until(() => app.room.state.players.get(observer.room.sessionId)!.x > x + 0.2);
      } finally {
        clearInterval(movement);
      }
      expect(app.room.state.serverTick).toBeGreaterThan(tick);
      expect(app.room.state.paused).toBe(false);
      expect((await fetch(app.url + '/health/ready')).status).toBe(200);
      owner.room.send('requestChat', {
        requestId: 1,
        worldEpoch: info.worldEpoch,
        text: '/giveme wooden-crate',
      });
      await until(() => owner.actions.length === 1);
      expect(owner.actions[0].ok).toBe(true);
      const joined = await connect();
      expect(joined.preparation.plans[0].layoutRevision).toBe(req.expectedLayoutRevision);
      expect(owner.results).toHaveLength(0);
    } finally {
      release();
    }
    await until(() => owner.results.length === 1);
    expect(owner.results[0]).toMatchObject({ ok: true });
  }, 20000);
  it('joins and reconnects against the committed revision on both sides of an incremental broadcast', async () => {
    const builder = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'incremental-entry', fixture.store)).result,
        'su_session',
      ),
    );
    builder.room.send('placeStatic', request());
    await until(() => builder.results.length === 1 && !app.room.diagnostics().staticPlacementBusy);
    expect(builder.results[0].ok).toBe(true);
    const observer = await connect();
    const holding = await connect(undefined, false);
    const reconnect = async (old: Room<WorldState>) => {
      const token = old.reconnectionToken;
      old.connection.close(1000);
      await until(() => app.room.diagnostics().reserved === 1);
      const restored = await new Client(app.url).reconnect<WorldState>(token);
      rooms.splice(rooms.indexOf(old), 1, restored);
      restored.reconnection.enabled = false;
      for (const msg of ['resync', 'inventory', 'problem']) restored.onMessage(msg, () => {});
      const preparation = prepareSdk(restored);
      await until(
        () =>
          preparation.changes.some((c) => c.operationId === 'reconnect') &&
          preparation.results.some((r) => r.ok),
      );
      return { room: restored, preparation };
    };
    await wait(2100);
    const original = LayoutPreparation.prototype.prepare;
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    let staged = false;
    vi.spyOn(LayoutPreparation.prototype, 'prepare').mockImplementationOnce(async function (
      this: LayoutPreparation,
      ...args
    ) {
      const built = await original.apply(this, args);
      expect(built.mode).toBe('incremental');
      staged = true;
      await gate;
      return built;
    });
    const revision = info.layoutRevision,
      previous = info.manifestUrl;
    builder.room.send('placeStatic', { ...request(), position: { x: -10, z: 10 } });
    let pre: Awaited<ReturnType<typeof reconnect>>;
    try {
      await until(() => staged);
      const joined = await connect();
      expect(joined.preparation.plans[0].layoutRevision).toBe(revision);
      pre = await reconnect(observer.room);
      expect(pre.preparation.changes[0].publication.layoutRevision).toBe(revision);
    } finally {
      unlock();
    }
    await until(() => holding.preparation.changes.length === 1 && builder.results.length === 2);
    expect(builder.results[1].ok).toBe(true);
    expect((await fetch(app.url + previous)).status).toBe(200);
    const joined = await connect();
    expect(joined.preparation.plans[0].layoutRevision).toBe(revision + 1);
    const post = await reconnect(pre.room);
    expect(post.preparation.changes[0].publication.layoutRevision).toBe(revision + 1);
    holding.preparation.ready();
    await until(() =>
      holding.preparation.results.some((r) => r.ok && r.layoutRevision === revision + 1),
    );
    holding.preparation.applied();
    await until(() => !app.room.diagnostics().staticPlacementBusy);
    expect((await fetch(app.url + previous)).status).toBe(404);
  }, 30000);

  it('serializes ten competing pairs of admin edits without duplicating a SQL operation', async () => {
    const editors: Awaited<ReturnType<typeof connect>>[] = [];
    for (const id of ['one', 'two']) {
      const player = await connect(
        responseCookie(
          (await loginAdminAccount(app.url, 'incremental-race-' + id, fixture.store)).result,
          'su_session',
        ),
      );
      player.room.onMessage<PlaceStaticResult>('staticRemovalResult', (r) =>
        player.results.push(r),
      );
      editors.push(player);
    }
    const start = info.layoutRevision;
    let entityId = '';
    for (let i = 0; i < 10; i++) {
      if (i) await wait(2050);
      info = await fetch(app.url + '/api/world').then((r) => r.json());
      for (const editor of editors) {
        const req = request();
        if (i % 2 === 0) editor.room.send('placeStatic', req);
        else
          editor.room.send('removeStatic', {
            operationId: req.operationId,
            entityId,
            worldEpoch: req.worldEpoch,
            assetReleaseVersion: req.assetReleaseVersion,
            expectedLayoutRevision: req.expectedLayoutRevision,
          });
      }
      await until(
        () =>
          editors.every((e) => e.results.length === i + 1) &&
          !app.room.diagnostics().staticPlacementBusy,
      );
      const results = editors.map((e) => e.results[i]);
      const wins = results.filter((r) => r.ok);
      expect(wins).toHaveLength(1);
      expect(wins[0].layoutRevision).toBe(start + i + 1);
      entityId = wins[0].entityId;
      expect(results.find((r) => !r.ok)?.code).toMatch(
        /WORLD_NOT_READY|LAYOUT_CHANGED|ALREADY_REMOVED/,
      );
    }
    expect(
      (await fixture.pool.query("SELECT 1 FROM world_static_operations WHERE source='game'"))
        .rowCount,
    ).toBe(10);
  }, 45000);

  it('rechecks live geometry when a player arrives at the prepared placement', async () => {
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'occupied-during-build', fixture.store)).result,
        'su_session',
      ),
    );
    const observer = await connect();
    const original = LayoutPreparation.prototype.prepare;
    let release!: () => void;
    let preparing = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(LayoutPreparation.prototype, 'prepare').mockImplementationOnce(async function (
      this: LayoutPreparation,
      ...args
    ) {
      preparing = true;
      await gate;
      return original.apply(this, args);
    });
    const req = request();
    const bodies = app.room.diagnostics().bodies;
    const previous = info.mapVersion;
    try {
      owner.room.send('placeStatic', req);
      await until(() => preparing);
      const world = (app.room as unknown as { world: AuthoritativeWorld }).world;
      expect(
        world.respawnPlayer(app.room.state.players.get(observer.room.sessionId)!.entityId, {
          x: req.position.x,
          y: 0,
          z: req.position.z,
        }),
      ).toBe(true);
    } finally {
      release();
    }
    await until(() => owner.results.length === 1);
    expect(owner.results[0]).toMatchObject({ ok: false, code: 'BLOCKED' });
    expect(app.room.diagnostics().bodies).toBe(bodies);
    expect((await fetch(app.url + '/api/world').then((r) => r.json())).mapVersion).toBe(previous);
    expect(
      (await fixture.pool.query("SELECT 1 FROM world_static_operations WHERE source='game'"))
        .rowCount,
    ).toBe(0);
    expect(app.room.state.paused).toBe(false);
    expect(app.room.state.players.get(observer.room.sessionId)!.x).toBeCloseTo(req.position.x);
  }, 20000);

  it('rejects guests, changed headers and blocked geometry without a game row', async () => {
    const guest = await connect();
    guest.room.send('placeStatic', request());
    await until(() => guest.results.length === 1);
    expect(guest.results[0]).toMatchObject({ code: 'AUTH_REQUIRED' });
    const ordinary = await connect(
      responseCookie((await loginAccount(app.url, 'ordinary-builder')).result, 'su_session'),
    );
    ordinary.room.send('placeStatic', request());
    await until(() => ordinary.results.length === 1);
    expect(ordinary.results[0]).toMatchObject({ ok: false, code: 'ADMIN_REQUIRED' });
    const owner = await connect(
      responseCookie(
        (await loginAdminAccount(app.url, 'invalid', fixture.store)).result,
        'su_session',
      ),
    );
    for (const override of [
      { worldEpoch: 'old' },
      { expectedLayoutRevision: 999 },
      { placementCatalogVersion: 'a'.repeat(64) },
      { assetId: 'tree-birch-small' },
      { placementCatalogVersion: '0'.repeat(64) },
      { position: { x: 5, z: 0 } },
      { position: { x: 0, z: -10 } },
      { position: { x: 20, z: 10 } },
    ]) {
      owner.room.send('placeStatic', { ...request(), ...override });
      const n = owner.results.length;
      await until(() => owner.results.length > n);
      expect(owner.results.at(-1)!.ok).toBe(false);
      expect(app.room.state.paused).toBe(false);
    }
    expect(
      (
        await fixture.pool.query(
          "SELECT count(*)::int AS n FROM world_static_operations WHERE source='game'",
        )
      ).rows[0].n,
    ).toBe(0);
  }, 20000);
});
