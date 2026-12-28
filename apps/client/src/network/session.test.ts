import { publicationTransport, transportFixture } from '../../../../tests/helpers/publication.js';
import { CLIENT_CATALOG_VERSIONS } from '../presentation/catalog-versions';
import {
  createWorldPublication,
  type WorldPublication,
} from '../../../../packages/world-release/src/index.js';
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  PROTOCOL_VERSION,
  precipitationCode,
  applyDayClockAction,
  DEFAULT_WEATHER,
  DEFAULT_DAY_CLOCK,
  canonicalJson,
  placementCatalogIdentity,
  type PlacementCatalog,
  type PlacementCatalogReference,
  loadWorldBundle,
  type WorldInfo,
  type WorldManifest,
  type LayoutChanged,
  type PrepareArea,
  worldNeighborhood,
} from '@su/contracts';
import type { PredictionWorld } from '@su/simulation/prediction';
import { buildWorld } from '../../../../tools/world-build/src/index.js';
import { GameSession } from './session';
import type { PredictionHistory } from './prediction-history';
import { cellNeighborhood } from '../streaming/cells';

const mocks = vi.hoisted(() => ({
  createPhysics: vi.fn(),
  reserve: vi.fn(),
  reconnect: vi.fn(),
}));
vi.mock('@su/simulation/prediction', () => ({
  createLocalPredictionWorld: mocks.createPhysics,
}));
vi.mock('@colyseus/sdk', () => ({
  Client: class {
    joinById = mocks.reserve;
    reconnect = mocks.reconnect;
  },
  CloseCode: {},
  Predict: {},
}));

let directory: string;
let manifest: WorldManifest;
let initialTransport: ReturnType<typeof publicationTransport>;
let info: WorldInfo;
let publicationA: WorldPublication,
  publicationB: WorldPublication,
  livePublication: WorldPublication;
const sessions: GameSession[] = [];
const requests: string[] = [];
const events: string[] = [];
let wasmResponse: () => Promise<Response>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  const deadline = performance.now() + 5000;
  while (!predicate() && performance.now() < deadline)
    await new Promise<void>((resolve) => setImmediate(resolve));
  expect(predicate()).toBe(true);
}
function physics() {
  return {
    clear: vi.fn(),
    dispose: vi.fn(),
    retainStatic: vi.fn(),
    releaseStatic: vi.fn(),
    syncRemote: vi.fn(),
    staticDiagnostics: () => ({
      entities: 0,
      references: 0,
      buildings: { instances: 0, assets: 0, shapes: 0, references: 0 },
      bodies: 0,
      items: 0,
      remotePlayers: 0,
    }),
  };
}
function session() {
  const instance = new GameSession(vi.fn(), vi.fn());
  sessions.push(instance);
  return instance;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'su-session-lazy-'));
  manifest = await buildWorld(resolve('content/worlds/physics-lab/world.json'), directory);
  const world = await loadWorldBundle(manifest, (path) => readFile(join(directory, path)));
  const compiled = Object.fromEntries(
    await Promise.all(
      Object.entries(manifest.assets).map(async ([id, asset]) => [
        id,
        {
          version: asset.version,
          bounds: asset.bounds,
          physics: world.buildingAssets[id],
          model: asset.modelFile ? await readFile(join(directory, asset.modelFile)) : undefined,
          collision: await readFile(join(directory, asset.collisionFile)),
          parts: await readFile(join(directory, asset.partsFile)),
        },
      ]),
    ),
  );
  publicationA = createWorldPublication(
    {
      ...world,
      routes: {
        'context-a': [
          { x: 0, z: 0 },
          { x: 1, z: 1 },
        ],
      },
    },
    manifest.grid,
    compiled,
  );
  publicationB = createWorldPublication(
    {
      ...world,
      routes: {
        'context-b': [
          { x: 0, z: 0 },
          { x: 2, z: 2 },
        ],
      },
    },
    manifest.grid,
    compiled,
  );
  livePublication = createWorldPublication(
    { ...world, buildings: world.buildings.slice(1) },
    manifest.grid,
    compiled,
  );
  initialTransport = publicationTransport(manifest);
  manifest = initialTransport.manifest;
  publicationA = transportFixture(publicationA);
  publicationB = transportFixture(publicationB);
  livePublication = transportFixture(livePublication);
  info = {
    roomId: 'room',
    assetReleaseVersion: 'a'.repeat(64),
    layoutRevision: 1,
    layoutHash: 'b'.repeat(64),
    worldEpoch: 'epoch',
    protocolVersion: PROTOCOL_VERSION,
    catalogVersions: { ...CLIENT_CATALOG_VERSIONS },
    mapVersion: manifest.mapVersion,
    simulationConfigHash: manifest.simulationConfigHash,
    manifestUrl: '/worlds/test/manifest.json',
    maxPlayers: 8,
    available: true,
  };
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  requests.length = events.length = 0;
  vi.stubGlobal('location', new URL('http://localhost/'));
  vi.stubGlobal('document', { hidden: false });
  const storage = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  wasmResponse = async () => new Response(new Uint8Array([0, 97, 115, 109]));
  vi.stubGlobal('fetch', async (url: string | URL | Request) => {
    const path = new URL(String(url), 'http://localhost/').pathname;
    requests.push(path);
    if (path === '/api/world') return Response.json(info);
    if (path.endsWith('.wasm')) {
      events.push('wasm');
      return wasmResponse();
    }
    const part = initialTransport.payloads.get(path.slice('/worlds/test/'.length));
    if (part) return new Response(Uint8Array.from(part));
    return new Response(await readFile(join(directory, path.slice('/worlds/test/'.length))));
  });
  mocks.createPhysics.mockImplementation(async () => {
    events.push('physics');
    return physics();
  });
  // Reservation ends the fixture; real room/message lifecycle remains covered by browser tests.
  mocks.reserve.mockImplementation(async () => {
    events.push('reserve');
    throw new Error('Fixture reservation ended');
  });
  mocks.reconnect.mockImplementation(async () => {
    events.push('reconnect');
    throw new Error('Fixture restoration ended');
  });
});
afterEach(() => {
  for (const instance of sessions.splice(0)) instance.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('static removal confirmation', () => {
  it('requires the selected publication and never silently retargets a newer layout', () => {
    const instance = session();
    instance.info = { ...info };
    instance.accountId = 'account';
    instance.state = 'playing';
    const send = vi.fn();
    instance.room = { send } as unknown as NonNullable<GameSession['room']>;
    const selectedPublication = { ...info };
    instance.info.layoutRevision++;
    expect(instance.removeStatic('seed-building', selectedPublication)).toBe(false);
    expect(instance.staticRemovalPending).toBe(false);
    expect(send).not.toHaveBeenCalled();
    // A selection made in the current publication sends one durable request.
    expect(instance.removeStatic('seed-building', instance.info)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'removeStatic',
      expect.objectContaining({
        entityId: 'seed-building',
        expectedLayoutRevision: instance.info.layoutRevision,
        worldEpoch: info.worldEpoch,
      }),
    );
    expect(instance.removeStatic('second-building', instance.info)).toBe(false);
    expect(instance.placeStatic({ x: 1, z: 2 }, 0, 'bench', 'c'.repeat(64))).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem('su:static-removal:account')!)).toMatchObject({
      entityId: 'seed-building',
      expectedLayoutRevision: instance.info.layoutRevision,
    });
    instance.room = undefined;
  });
  it('does not send a removal as a guest, during pause or without a room', () => {
    const instance = session();
    instance.info = { ...info };
    instance.state = 'playing';
    const send = vi.fn();
    instance.room = { send } as unknown as NonNullable<GameSession['room']>;
    expect(instance.removeStatic('seed-building', instance.info)).toBe(false);
    instance.accountId = 'account';
    (instance as unknown as { persistencePaused: boolean }).persistencePaused = true;
    expect(instance.removeStatic('seed-building', instance.info)).toBe(false);
    (instance as unknown as { persistencePaused: boolean }).persistencePaused = false;
    instance.room = undefined;
    expect(instance.removeStatic('seed-building', instance.info)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(instance.staticRemovalPending).toBe(false);
  });
});

describe('saved spawn resource preparation', () => {
  async function joined(strict = false) {
    const messages = new Map<string, (value: unknown) => void | Promise<void>>();
    const notice = vi.fn();
    const instance = new GameSession(vi.fn(), notice, strict);
    sessions.push(instance);
    const room = {
      sessionId: 'self',
      leave: vi.fn(),
      reconnectionToken: 'token',
      reconnection: {},
      state: {
        worldEpoch: '',
        layoutRevision: info.layoutRevision,
        mapVersion: info.mapVersion,
        players: new Map(),
        items: new Map(),
        serverTick: 0,
      },
      onStateChange: vi.fn(),
      onDrop: vi.fn(),
      onReconnect: vi.fn(),
      onLeave: vi.fn(),
      onError: vi.fn(),
      onMessage: (name: string, callback: (value: unknown) => void) => messages.set(name, callback),
      send: vi.fn(),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    await instance.load();
    instance.markPrepared();
    await instance.join();
    room.state.worldEpoch = info.worldEpoch;
    const streamer = {
      setArea: vi.fn(),
      setPreparationArea: vi.fn(),
      retry: vi.fn(),
      cancelTransition: vi.fn(),
      pumpFrame: vi.fn(),
      dispose: vi.fn(),
      residencyBytes: () => undefined,
      preparationQueueSample: () => undefined,
      problem: undefined as string | undefined,
      backgroundProblem: undefined as string | undefined,
      criticalReady: false,
      moveReady: undefined as boolean | undefined,
      get movementReady() {
        return this.moveReady ?? this.criticalReady;
      },
      nearProblem: undefined as string | undefined,
      get preparationProblem() {
        return this.problem ?? this.nearProblem;
      },
      trackNearCover: vi.fn(),
      criticalBlockers: vi.fn(() => ({
        blockingCells: 1,
        blockingGroups: 0,
        oldestBlockerStage: 'preparing',
        oldestBlockerAgeMs: 9,
      })),
      lastCriticalPreparationAt: undefined as number | undefined,
    };
    (instance as unknown as { streamer: unknown }).streamer = streamer;
    const plan = (prepareId: string, spawnSource: 'saved' | 'default'): PrepareArea => {
      const position = { x: 0, y: 0.92, z: 0 };
      return {
        prepareId,
        layoutRevision: info.layoutRevision,
        worldEpoch: info.worldEpoch,
        mapVersion: info.mapVersion,
        reason: 'spawn',
        spawnSource,
        position,
        cellIds: worldNeighborhood(manifest.bounds, manifest.grid, position),
        expiresAt: Date.now() + 15000,
      };
    };
    const frame = () =>
      instance.frame(performance.now(), 1 / 60, { moveX: 0, moveZ: 0, sprint: false });
    return { instance, room, messages, streamer, notice, plan, frame };
  }

  it('loads the area again after a lost server and leaves an ordinary arrival alone', async () => {
    const v = await joined();
    await v.messages.get('prepareArea')!(v.plan('arrival', 'default'));
    await v.messages.get('prepareArea')!(v.plan('respawn', 'default'));
    expect(v.streamer.retry).not.toHaveBeenCalled();
    v.room.onDrop.mock.calls[0][0]();
    v.room.onReconnect.mock.calls[0][0]();
    await v.messages.get('prepareArea')!(v.plan('return', 'saved'));
    expect(v.streamer.retry).toHaveBeenCalledTimes(1);
    await v.messages.get('prepareArea')!(v.plan('next', 'default'));
    expect(v.streamer.retry).toHaveBeenCalledTimes(1);
  });

  it('loads the area again when the entry screen sees the server return', async () => {
    const v = await joined();
    await v.instance.leave();
    await v.instance.refreshPublication();
    expect(v.streamer.retry).not.toHaveBeenCalled();
    const served = globalThis.fetch;
    vi.stubGlobal('fetch', async () => new Response('', { status: 502 }));
    await expect(v.instance.refreshPublication()).rejects.toThrow('502');
    expect(v.streamer.retry).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', served);
    await v.instance.refreshPublication();
    await v.instance.refreshPublication();
    expect(v.streamer.retry).toHaveBeenCalledTimes(1);
  });

  it('reports a final critical resource error once per active plan without requiring reload', async () => {
    const v = await joined();
    const saved = v.plan('saved', 'saved');
    await v.messages.get('prepareArea')!(saved);
    v.streamer.backgroundProblem = 'Resource version/SHA-256 mismatch: background.glb';
    v.frame();
    expect(v.room.send).not.toHaveBeenCalledWith('areaFailed', expect.anything());
    v.streamer.problem = 'Resource version/SHA-256 mismatch: saved.glb';
    v.frame();
    v.frame();
    expect(v.room.send.mock.calls.filter(([name]) => name === 'areaFailed')).toEqual([
      [
        'areaFailed',
        {
          prepareId: saved.prepareId,
          layoutRevision: saved.layoutRevision,
          worldEpoch: saved.worldEpoch,
          mapVersion: saved.mapVersion,
          code: 'RESOURCE_UNAVAILABLE',
        },
      ],
    ]);
    expect(v.instance.reloadRequired).toBe(false);
    expect(v.room.send).not.toHaveBeenCalledWith('areaReady', expect.anything());
  });

  it('keeps background failures diagnostic while exposing current critical failures to input gating', async () => {
    const v = await joined();
    v.streamer.backgroundProblem = 'Previous saved-area resource failed';
    expect(v.instance.areaProblem).toBe(v.streamer.backgroundProblem);
    expect(v.instance.criticalAreaProblem).toBeUndefined();

    v.streamer.problem = 'Current critical-area resource failed';
    expect(v.instance.criticalAreaProblem).toBe(v.streamer.problem);
    expect(v.instance.areaProblem).toBe(v.streamer.problem);

    // A successful fallback clears its critical failure, retaining diagnostic background evidence.
    v.streamer.problem = undefined;
    expect(v.instance.criticalAreaProblem).toBeUndefined();
    expect(v.instance.areaProblem).toBe(v.streamer.backgroundProblem);
  });

  it('replaces failed saved preparation, keeps the fallback notice across PLAN_REPLACED and ignores late results', async () => {
    const v = await joined();
    const saved = v.plan('saved', 'saved');
    const fallback = v.plan('fallback', 'default');
    await v.messages.get('prepareArea')!(saved);
    v.streamer.problem = 'Resource HTTP 503';
    v.frame();
    v.messages.get('areaResult')!({ ...saved, ok: false, code: 'PLAN_REPLACED' });
    await v.messages.get('prepareArea')!(fallback);
    expect(v.notice).toHaveBeenCalledExactlyOnceWith(
      'Не удалось вернуться на прежнее место. Появляемся на старте',
    );
    expect(v.streamer.setPreparationArea.mock.calls).toEqual([
      [saved.position],
      [fallback.position],
    ]);
    v.messages.get('areaResult')!({ ...saved, ok: true });
    v.streamer.problem = undefined;
    v.streamer.criticalReady = true;
    v.frame();
    expect(v.room.send).toHaveBeenCalledWith('areaReady', {
      prepareId: fallback.prepareId,
      layoutRevision: fallback.layoutRevision,
      worldEpoch: fallback.worldEpoch,
      mapVersion: fallback.mapVersion,
    });
    await v.messages.get('prepareArea')!(fallback);
    expect(v.notice).toHaveBeenCalledTimes(1);
    const trail = v.instance.diagnosticHistory.snapshot().transitions.records;
    expect(trail.filter((e) => e.name === 'area.plan').map((e) => e.fields.spawnSource)).toEqual([
      'saved',
      'default',
    ]);
    expect(
      trail.find((e) => e.name === 'area.result' && e.fields.prepareId === 'saved')?.fields.code,
    ).toBe('PLAN_REPLACED');
    expect(trail.find((e) => e.name === 'spawn.fallback')?.fields).toMatchObject({
      from: 'saved',
      to: 'default',
      prepareId: 'fallback',
    });
    expect(trail.find((e) => e.name === 'area.result-ignored')?.fields).toMatchObject({
      prepareId: 'saved',
      reason: 'stale-plan',
    });
  });

  it('continues the actual frame after an RTT diagnostic source throws', async () => {
    const v = await joined();
    Object.assign(v.room, {
      clock: {
        smoothedRtt: () => {
          throw new Error('diagnostic source failed');
        },
      },
    });
    expect(() => v.frame()).not.toThrow();
    expect(v.streamer.pumpFrame).toHaveBeenCalled();
    expect(v.instance.diagnosticHistory.snapshot().samples.failures['network.sample']).toBe(1);
  });

  function playing(v: Awaited<ReturnType<typeof joined>>) {
    const position = { x: 0, y: 1, z: 0 };
    Object.assign(v.room, {
      clock: {
        smoothedRtt: () => 0,
        lastServerTime: () => 0,
        serverNow: () => 0,
        renderNow: () => 0,
      },
    });
    Object.assign(v.room.state, { paused: false, dayOffsetMs: 0, dayFrozenHour: -1 });
    v.room.state.players.set('self', {
      ...position,
      entityId: 'player',
      kind: 'player',
      revision: 1,
    });
    const input = {
      tickRate: v.instance.definition.simulation.tickRate,
      pendingCount: 0,
      lastProcessed: 0,
      data: {},
      send: vi.fn(),
    };
    Object.assign(v.instance, {
      state: 'playing',
      lastPatchAt: performance.now(),
      preparationConfirmed: true,
      simulation: { dispose: vi.fn(), pose: () => position },
      physics: { ...physics(), getState: () => ({ position }), reconcile: vi.fn() },
      input,
      predictor: {
        sim: vi.fn(() => ({ reset: vi.fn(), dispose: vi.fn(), pose: () => position })),
        attach: vi.fn(),
        detach: vi.fn(),
        dispose: vi.fn(),
        tick: () => 0,
      },
    });

    return input;
  }

  it.each([false, true])('uses the selected gameplay gate with strict=%s', async (strict) => {
    const v = await joined(strict);
    playing(v);
    v.streamer.moveReady = true;
    v.streamer.backgroundProblem = 'near model failed with far cover';
    v.frame();
    expect(v.instance.state).toBe(strict ? 'waiting' : 'playing');
    expect(v.instance.waitReason).toBe(strict ? 'streaming' : undefined);
    expect(v.instance.criticalAreaProblem).toBeUndefined();
    const pauses = v.instance.diagnosticHistory
      .snapshot()
      .events.records.filter((e) => e.name === 'prediction.pause');
    expect(pauses).toHaveLength(Number(strict));
    expect(v.room.send.mock.calls.filter(([name]) => name === 'resync')).toHaveLength(
      Number(strict),
    );
    expect(v.room.send).not.toHaveBeenCalledWith('areaFailed', expect.anything());
  });

  it('uses strict readiness and reports covered near failures during a plan', async () => {
    const v = await joined();
    const plan = v.plan('spawn', 'default');
    v.streamer.moveReady = true;
    await v.messages.get('prepareArea')!(plan);
    v.frame();
    expect(v.instance.waitReason).toBe('area-plan');
    expect(v.room.send).not.toHaveBeenCalledWith('areaReady', expect.anything());
    v.streamer.nearProblem = 'covered near resource failed';
    v.frame();
    expect(v.room.send).toHaveBeenCalledWith(
      'areaFailed',
      expect.objectContaining({ prepareId: plan.prepareId }),
    );
    v.streamer.criticalReady = true;
    v.streamer.nearProblem = undefined;
    v.frame();
    expect(v.room.send).toHaveBeenCalledWith(
      'areaReady',
      expect.objectContaining({ prepareId: plan.prepareId }),
    );
  });

  it('prioritizes the layout plan over player readiness and reconnecting over the plan', async () => {
    const v = await joined();
    v.frame();
    expect(v.instance.waitReason).toBe('player');
    const started = v.instance.waitStartedAt;
    await v.messages.get('prepareArea')!({ ...v.plan('layout', 'default'), reason: 'layout' });
    v.frame();
    expect(v.instance.waitReason).toBe('layout');
    v.room.onDrop.mock.calls[0][0]();
    v.frame();
    expect(v.instance.waitReason).toBe('connection');
    expect(v.instance.waitStartedAt).toBe(started);
  });

  it.each([
    { trigger: 'pending-limit', pending: 32, history: 601, ack: 602, patch: 603 },
    { trigger: 'history-age', pending: 3, history: 601, ack: 602, patch: 603 },
    { trigger: 'ack-age', pending: 3, history: 0, ack: 602, patch: 603 },
    { trigger: 'patch-age', pending: 0, history: 0, ack: 602, patch: 603 },
  ])(
    'records the stall trigger $trigger and preserves resync',
    async ({ trigger, pending, history, ack, patch }) => {
      const v = await joined();
      const input = playing(v);
      v.streamer.criticalReady = true;
      const now = performance.now();
      const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
      try {
        input.pendingCount = pending;
        Object.assign(v.instance, { lastAckAt: now - ack, lastPatchAt: now - patch });
        if (history) v.instance['history'].record(1, [], false, now - history);
        v.frame();
        expect(v.room.send).toHaveBeenCalledWith('resync');
        expect(v.instance.waitReason).toBe('network');
        expect(v.instance.diagnosticHistory.snapshot().events.records).toContainEqual(
          expect.objectContaining({
            name: 'prediction.pause',
            fields: expect.objectContaining({
              reason: 'ack-or-patch-stall',
              trigger,
              pendingInputs: pending,
              inputLimit: 30,
              historyAgeMs: history,
              ackAgeMs: pending ? ack : 0,
              patchAgeMs: patch,
              frameDeltaMs: 16.667,
              rttMs: 0,
            }),
          }),
        );
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('attributes the area pause and separates the resync response from the server tick gate', async () => {
    const v = await joined();
    playing(v);
    let now = performance.now() + 10;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      v.frame();
      expect(v.room.send).toHaveBeenCalledWith('resync');
      expect(v.instance.waitReason).toBe('streaming');
      const started = v.instance.waitStartedAt;
      expect(v.instance.diagnosticHistory.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'prediction.pause',
          fields: expect.objectContaining({
            reason: 'area-not-ready',
            blockedBy: 'streaming',
            oldestBlockerStage: 'preparing',
          }),
        }),
      );
      now += 10;
      v.streamer.criticalReady = true;
      v.streamer.lastCriticalPreparationAt = now - 2;
      v.frame();
      expect(v.instance.waitReason).toBe('network');
      expect(v.instance.waitStartedAt).toBe(started);
      expect(v.instance.waitMs).toBe(10);
      now += 15;
      await v.messages.get('resync')!({ serverTick: 2 });
      v.room.state.serverTick = 1;
      v.frame();
      expect(
        v.instance.diagnosticHistory
          .snapshot()
          .events.records.some(({ fields }) => fields.to === 'resumed'),
      ).toBe(false);
      now += 5;
      v.room.state.serverTick = 2;
      v.frame();
      expect(v.instance.waitReason).toBeUndefined();
      expect(v.instance.waitStartedAt).toBeUndefined();
      expect(v.instance.diagnosticHistory.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'prediction.pause',
          fields: expect.objectContaining({
            to: 'resumed',
            waitReason: 'streaming',
            blockedBy: 'network',
            prepareToResumeMs: 22,
            criticalReadyToResumeMs: 20,
            resyncRoundTripMs: 25,
            resyncTickWaitMs: 5,
            resyncAfterReadyMs: 20,
          }),
        }),
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('does not announce a fallback for an initially missing position', async () => {
    const v = await joined();
    await v.messages.get('prepareArea')!(v.plan('default', 'default'));
    expect(v.notice).not.toHaveBeenCalled();
  });

  it('keeps failure deduplication and fallback feedback across a transport interruption', async () => {
    const v = await joined();
    const saved = v.plan('saved', 'saved');
    await v.messages.get('prepareArea')!(saved);
    v.streamer.problem = 'Resource HTTP 503';
    v.frame();
    v.room.onDrop.mock.calls[0][0]();
    await v.messages.get('prepareArea')!(saved);
    v.frame();
    expect(v.room.send.mock.calls.filter(([name]) => name === 'areaFailed')).toHaveLength(1);
    await v.messages.get('prepareArea')!(v.plan('default', 'default'));
    expect(v.notice).toHaveBeenCalledExactlyOnceWith(
      'Не удалось вернуться на прежнее место. Появляемся на старте',
    );
  });
});

describe('layout prediction gate', () => {
  function fixture() {
    const instance = session();
    instance.info = { ...info };
    instance.manifest = {
      ...manifest,
      bounds: { min: { x: 0, y: -10, z: 0 }, max: { x: 1000, y: 100, z: 1000 } },
      grid: { origin: { x: 0, z: 0 }, cellSize: 125, columns: 8, rows: 8 },
    };
    const state = {
      layoutRevision: 1,
      mapVersion: info.mapVersion,
      players: new Map([['self', { x: 850, y: 1, z: 850 }]]),
    };
    instance.room = { state, sessionId: 'self' } as unknown as NonNullable<GameSession['room']>;
    const context = instance as unknown as {
      updateLayoutPredictionGate(): void;
      layoutPredictionBlocked: boolean;
      livePublication: boolean;
      liveManifestVerified: boolean;
      liveChangedCells: Set<string>;
      layoutHistoryCells: Set<string>;
      publications: { readonly target?: string };
      history: PredictionHistory;
      simulation?: { dispose(): void };
    };
    const dispose = vi.fn();
    context.simulation = { dispose };
    return { instance, context, state, dispose };
  }
  it('allows an initial snapshot with the seeded city revision', () => {
    const { instance, context, state, dispose } = fixture();
    instance.info.layoutRevision = state.layoutRevision = 3707;
    context.updateLayoutPredictionGate();
    expect(context.layoutPredictionBlocked).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    instance.room = undefined;
  });
  it('keeps a history-only overlap blocked after pausing clears replay history', () => {
    const { instance, context, dispose } = fixture();
    context.livePublication = context.liveManifestVerified = true;
    vi.spyOn(context.publications, 'target', 'get').mockReturnValue(info.mapVersion);
    context.liveChangedCells.add('0_0');
    context.history.record(7, ['0_0'], false);
    context.updateLayoutPredictionGate();
    expect(context.layoutPredictionBlocked).toBe(true);
    expect(context.history.size).toBe(0);
    context.updateLayoutPredictionGate();
    expect(context.layoutPredictionBlocked).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    instance.room = undefined;
  });
  it.each([true, false])(
    'preserves snapshot-first history until the verified diff is known (overlap: %s)',
    (overlap) => {
      const { instance, context, state, dispose } = fixture();
      state.layoutRevision = 2;
      state.mapVersion = 'f'.repeat(64);
      context.history.record(7, [overlap ? '0_0' : '3_3'], false);
      context.updateLayoutPredictionGate();
      expect(context.layoutPredictionBlocked).toBe(true);
      expect(context.history.size).toBe(0);
      context.livePublication = true;
      vi.spyOn(context.publications, 'target', 'get').mockReturnValue(state.mapVersion);
      context.updateLayoutPredictionGate();
      expect(context.layoutPredictionBlocked).toBe(true);
      context.liveChangedCells.add('0_0');
      context.liveManifestVerified = true;
      context.updateLayoutPredictionGate();
      expect(context.layoutPredictionBlocked).toBe(overlap);
      context.updateLayoutPredictionGate();
      expect(context.layoutPredictionBlocked).toBe(overlap);
      expect(dispose).toHaveBeenCalledTimes(1);
      context.livePublication = false;
      instance.info.layoutRevision = state.layoutRevision;
      instance.info.mapVersion = state.mapVersion;
      context.updateLayoutPredictionGate();
      expect(context.layoutPredictionBlocked).toBe(false);
      expect(context.layoutHistoryCells.size).toBe(0);
      instance.room = undefined;
    },
  );
  it('blocks a near change and leaves a distant character with unrelated history running', () => {
    const { instance, context, state, dispose } = fixture();
    context.livePublication = context.liveManifestVerified = true;
    vi.spyOn(context.publications, 'target', 'get').mockReturnValue(info.mapVersion);
    context.liveChangedCells.add('0_0');
    context.history.record(7, ['3_3'], false);
    context.updateLayoutPredictionGate();
    expect(context.layoutPredictionBlocked).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    state.players.set('self', { x: 10, y: 1, z: 10 });
    context.updateLayoutPredictionGate();
    expect(context.layoutPredictionBlocked).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    instance.room = undefined;
  });
});

describe('event-driven preparation acknowledgements', () => {
  it('sends areaReady and layoutApplied from callbacks without waiting for a rendered frame', async () => {
    const handlers = new Map<string, (value: any) => void | Promise<void>>();
    const room = {
      sessionId: 'self',
      reconnectionToken: 'token',
      reconnection: {},
      state: { players: new Map(), items: new Map(), serverTick: 0 } as any,
      onStateChange: vi.fn(),
      onDrop: vi.fn(),
      onReconnect: vi.fn(),
      onLeave: vi.fn(),
      onError: vi.fn(),
      onMessage: (name: string, handler: (value: any) => void | Promise<void>) =>
        handlers.set(name, handler),
      send: vi.fn(),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    const instance = session();
    await instance.load();
    instance.connectGraphics({
      prepareCellAssets: async () => () => {},
      retainStatic: vi.fn(),
      releaseStatic: vi.fn(),
    });
    await instance.join();
    room.state.worldEpoch = info.worldEpoch;
    room.state.layoutRevision = info.layoutRevision;
    room.state.mapVersion = info.mapVersion;
    const position = instance.definition.spawnPoints[0];
    const context = instance as unknown as {
      streamer: { setArea(value: typeof position): void; pump(): void; criticalReady: boolean };
      pendingLayoutAck: WorldInfo;
    };
    context.streamer.setArea(position);
    await until(() => {
      context.streamer.pump();
      return context.streamer.criticalReady;
    });
    context.pendingLayoutAck = info;
    const plan = {
      prepareId: 'prepared-current',
      worldEpoch: info.worldEpoch,
      layoutRevision: info.layoutRevision,
      mapVersion: info.mapVersion,
      reason: 'layout',
      position,
      cellIds: cellNeighborhood(instance.manifest, position),
      expiresAt: Date.now() + 15000,
    };
    room.send.mockClear();
    await handlers.get('prepareArea')!(plan);
    expect(room.send).toHaveBeenCalledExactlyOnceWith('areaReady', {
      prepareId: plan.prepareId,
      worldEpoch: plan.worldEpoch,
      layoutRevision: plan.layoutRevision,
      mapVersion: plan.mapVersion,
    });
    await handlers.get('prepareArea')!(plan);
    await handlers.get('areaResult')!({ ...plan, prepareId: 'stale', ok: true });
    expect(room.send).toHaveBeenCalledTimes(1);
    await handlers.get('areaResult')!({ ...plan, ok: true });
    expect(room.send).toHaveBeenLastCalledWith('layoutApplied', {
      worldEpoch: info.worldEpoch,
      layoutRevision: info.layoutRevision,
      mapVersion: info.mapVersion,
    });
    expect(room.send).toHaveBeenCalledTimes(2);
    await handlers.get('areaResult')!({ ...plan, ok: true });
    await handlers.get('prepareArea')!({ ...plan, prepareId: 'old', layoutRevision: 0 });
    expect(room.send).toHaveBeenCalledTimes(2);
  });
});

describe('live publication reconciliation', () => {
  async function fixture(snapshotFirst: boolean) {
    const instance = session();
    await instance.load();
    instance.connectGraphics({
      prepareCellAssets: async () => () => {},
      retainStatic: vi.fn(),
      releaseStatic: vi.fn(),
    });
    instance.updateVisualArea({ x: 0, y: 0, z: 0 }, 500);
    await until(() => {
      instance.frame(performance.now(), 1 / 60, { moveX: 0, moveZ: 0 });
      return !!instance.diagnostics().streaming?.backgroundReady;
    });
    await instance.join(); // Initializes the single physics world; reservation deliberately ends in this fixture.
    const publication = {
      ...info,
      layoutRevision: 2,
      mapVersion: livePublication.manifest.mapVersion,
      simulationConfigHash: livePublication.manifest.simulationConfigHash,
      manifestUrl: '/worlds/live/manifest.json',
    };
    const oldFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url), location.href).pathname;
      if (path.startsWith('/worlds/live/')) {
        const file = path.slice('/worlds/live/'.length);
        return file === 'manifest.json'
          ? new Response(Uint8Array.from(livePublication.payloads.get('manifest.json')!))
          : new Response(Uint8Array.from(livePublication.payloads.get(file)!));
      }
      return oldFetch(url, init);
    });
    const state = {
      players: new Map(),
      layoutRevision: snapshotFirst ? 2 : 1,
      mapVersion: snapshotFirst ? publication.mapVersion : info.mapVersion,
    };
    instance.room = {
      state,
      sessionId: 'self',
      send: vi.fn(),
      clock: { smoothedRtt: () => 0 },
    } as unknown as NonNullable<GameSession['room']>;
    const context = instance as unknown as {
      changePublication: (info: WorldInfo, change: LayoutChanged) => Promise<void>;
      updateLayoutPredictionGate: () => void;
      layoutPredictionBlocked: boolean;
      liveManifestVerified: boolean;
      publications: { receiveSnapshot(revision: number): void };
      streamer: { pump: () => void };
    };
    const change: LayoutChanged = {
      operationId: 'operation',
      previousLayoutRevision: 1,
      previousMapVersion: info.mapVersion,
      publication,
      changedCellIds: [],
    };
    return { instance, state, context, change, publication };
  }
  it('cancels live preparation on leave and preserves the previous preview context', async () => {
    const { instance, context, change, publication } = await fixture(true);
    Object.assign(instance.room!, { leave: vi.fn(async () => {}) });
    const previous = instance.manifest;
    const stream = context.streamer as unknown as {
      transitioning: boolean;
      manifest: WorldManifest;
      pump(): void;
    };
    const switching = context.changePublication(publication, change);
    await until(() => stream.transitioning);
    await instance.leave();
    await switching;
    stream.pump();
    expect(instance.manifest).toBe(previous);
    expect(stream.manifest).toBe(previous);
    expect(stream.transitioning).toBe(false);
    expect(instance.state).toBe('ready');
  });
  it.each([false, true])(
    'keeps Havok and ignores duplicate/old transitions (snapshot first: %s)',
    async (snapshotFirst) => {
      const { instance, state, context, change, publication } = await fixture(snapshotFirst);
      if (snapshotFirst) {
        context.updateLayoutPredictionGate();
        expect(context.layoutPredictionBlocked).toBe(true);
      }
      const switching = context.changePublication(publication, change);
      if (!snapshotFirst) {
        await until(() => context.liveManifestVerified);
        expect(instance.info.layoutRevision).toBe(1);
        state.layoutRevision = 2;
        state.mapVersion = publication.mapVersion;
        context.publications.receiveSnapshot(state.layoutRevision);
      }
      let done = false;
      void switching.then(() => {
        done = true;
      });
      await until(() => {
        context.streamer.pump();
        return done;
      });
      expect(instance.info.layoutRevision).toBe(2);
      expect(instance.diagnostics().predictionWorlds).toBe(1);
      expect(mocks.createPhysics).toHaveBeenCalledTimes(1);
      expect(instance.diagnostics().layoutTransitions).toEqual([
        expect.objectContaining({ revision: 2, full: false }),
      ]);
      const count = requests.length;
      await context.changePublication(publication, change);
      await context.changePublication(info, { ...change, publication: info });
      expect(instance.info.layoutRevision).toBe(2);
      expect(requests).toHaveLength(count);
      instance.room = undefined;
    },
  );
});

describe('lazy gameplay physics', () => {
  it.each(['protocol', 'manifest'] as const)(
    'still requires a reload for a global %s incompatibility',
    async (kind) => {
      const previousFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url), 'http://localhost/').pathname;
        if (kind === 'protocol' && path === '/api/world')
          return Response.json({ ...info, protocolVersion: PROTOCOL_VERSION - 1 });
        if (kind === 'manifest' && path.endsWith('/manifest.json'))
          return Response.json({ ...manifest, formatVersion: -1 });
        return previousFetch(url, init);
      });
      const instance = session();
      await expect(instance.load()).rejects.toThrow('VERSION_MISMATCH');
      expect(instance.reloadRequired).toBe(true);
      expect(mocks.reserve).not.toHaveBeenCalled();
    },
  );

  it('ignores initial metadata arriving after disposal', async () => {
    const instance = session();
    const delayed = deferred<Response>();
    const previousFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) =>
      String(url) === '/api/world' ? delayed.promise : previousFetch(url, init),
    );
    const loading = instance.load();
    instance.dispose();
    delayed.resolve(Response.json(info));
    await loading;
    expect(instance.info).toBeUndefined();
    expect(instance.definition).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('keeps the newer load when an earlier metadata request finishes last', async () => {
    const instance = session();
    const delayed = deferred<Response>();
    const previousFetch = globalThis.fetch;
    let first = true;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === '/api/world' && first) {
        first = false;
        return delayed.promise;
      }
      return previousFetch(url, init);
    });
    const old = instance.load();
    await instance.load();
    instance.markPrepared();
    delayed.resolve(Response.json({ ...info, worldEpoch: 'obsolete' }));
    await old;
    expect(instance.info.worldEpoch).toBe(info.worldEpoch);
    expect(instance.state).toBe('ready');
  });

  it('can report diagnostics before metadata arrives', () => {
    expect(session().diagnostics()).toMatchObject({
      connection: 'loading',
      publication: { mapVersion: undefined },
    });
  });

  it('ignores a preview refresh after a newer load owns the world context', async () => {
    const instance = session();
    await instance.load();
    instance.markPrepared();
    const delayed = deferred<Response>();
    const previousFetch = globalThis.fetch;
    let first = true;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === '/api/world' && first) {
        first = false;
        return delayed.promise;
      }
      return previousFetch(url, init);
    });
    const refresh = instance.refreshPublication();
    await instance.load();
    instance.markPrepared();
    delayed.resolve(Response.json({ ...info, worldEpoch: 'obsolete' }));
    await refresh;
    expect(instance.info.worldEpoch).toBe(info.worldEpoch);
    expect(instance.state).toBe('ready');
  });

  it('ignores an old manifest response after a newer publication has replaced the context', async () => {
    const instance = session();
    await instance.load();
    instance.markPrepared();
    const delayed = deferred<Response>();
    const previousFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url), 'http://localhost/').pathname;
      if (path === '/worlds/layout-a/manifest.json') return delayed.promise;
      if (path.startsWith('/worlds/layout-b/')) {
        const file = path.slice('/worlds/layout-b/'.length);
        return file === 'manifest.json'
          ? new Response(Uint8Array.from(publicationB.payloads.get('manifest.json')!))
          : new Response(Uint8Array.from(publicationB.payloads.get(file)!));
      }
      return previousFetch(url, init);
    });
    const context = instance as unknown as {
      changePublication: (info: WorldInfo) => Promise<void>;
    };
    const old = context.changePublication({
      ...info,
      mapVersion: publicationA.manifest.mapVersion,
      simulationConfigHash: publicationA.manifest.simulationConfigHash,
      manifestUrl: '/worlds/layout-a/manifest.json',
      layoutRevision: 2,
    });
    await context.changePublication({
      ...info,
      mapVersion: publicationB.manifest.mapVersion,
      simulationConfigHash: publicationB.manifest.simulationConfigHash,
      manifestUrl: '/worlds/layout-b/manifest.json',
      layoutRevision: 3,
    });
    delayed.resolve(new Response(Uint8Array.from(publicationA.payloads.get('manifest.json')!)));
    await old;
    expect(instance.info.mapVersion).toBe(publicationB.manifest.mapVersion);
    expect(instance.info.layoutRevision).toBe(3);
    expect(instance.definition.routes).toHaveProperty('context-b');
    expect(instance.state).toBe('ready');
  });

  it.each([false, true])(
    'keeps a cancelled join closed when a new map download finishes (version retry: %s)',
    async (retry) => {
      const instance = session();
      await instance.load();
      instance.markPrepared();
      const next = {
        ...info,
        mapVersion: publicationB.manifest.mapVersion,
        simulationConfigHash: publicationB.manifest.simulationConfigHash,
        manifestUrl: '/worlds/layout-b/manifest.json',
        layoutRevision: 2,
      };
      const delayed = deferred<Response>();
      const requestedManifest = vi.fn();
      const previousFetch = globalThis.fetch;
      let discoveries = 0;
      vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url), 'http://localhost/').pathname;
        if (path === '/api/world') return Response.json(retry && discoveries++ === 0 ? info : next);
        if (path === next.manifestUrl) {
          requestedManifest(init?.signal);
          return delayed.promise;
        }
        if (path.startsWith('/worlds/layout-b/')) {
          const file = path.slice('/worlds/layout-b/'.length);
          return new Response(Uint8Array.from(publicationB.payloads.get(file)!));
        }
        return previousFetch(url, init);
      });
      if (retry) mocks.reserve.mockRejectedValueOnce(new Error('VERSION_MISMATCH'));
      const joining = instance.join();
      await until(() => requestedManifest.mock.calls.length === 1);
      await instance.leave();
      expect(requestedManifest.mock.calls[0][0]?.aborted).toBe(true);
      delayed.resolve(new Response(Uint8Array.from(publicationB.payloads.get('manifest.json')!)));
      await joining;
      expect(instance.info.mapVersion).toBe(info.mapVersion);
      const previewHeader = await instance.readStaticAsset(instance.manifest.worldFile);
      expect(previewHeader.byteLength).toBeGreaterThan(0);
      expect(mocks.reserve).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(instance.state).toBe('ready');
    },
  );

  it('can retry the same publication after leaving during an earlier download', async () => {
    const instance = session();
    await instance.load();
    instance.markPrepared();
    const delayed = deferred<Response>();
    const previousFetch = globalThis.fetch;
    let manifests = 0;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url), 'http://localhost/').pathname;
      if (path.startsWith('/worlds/layout-b/')) {
        const file = path.slice('/worlds/layout-b/'.length);
        if (file === 'manifest.json') {
          manifests++;
          return manifests === 1
            ? delayed.promise
            : Promise.resolve(
                new Response(Uint8Array.from(publicationB.payloads.get('manifest.json')!)),
              );
        }
        return Promise.resolve(new Response(Uint8Array.from(publicationB.payloads.get(file)!)));
      }
      return previousFetch(url, init);
    });
    const context = instance as unknown as {
      changePublication: (info: WorldInfo) => Promise<void>;
    };
    const next = {
      ...info,
      mapVersion: publicationB.manifest.mapVersion,
      simulationConfigHash: publicationB.manifest.simulationConfigHash,
      manifestUrl: '/worlds/layout-b/manifest.json',
      layoutRevision: 2,
    };
    const cancelled = context.changePublication(next);
    await until(() => manifests === 1);
    await instance.leave();
    const current = context.changePublication(next);
    await until(() => manifests === 2);
    await current;
    delayed.resolve(new Response(Uint8Array.from(publicationB.payloads.get('manifest.json')!)));
    await cancelled;
    expect(instance.definition.routes).toHaveProperty('context-b');
    expect(instance.state).toBe('ready');
  });

  it('recovers a restarted world with a new layout through preflight without requiring an application reload', async () => {
    const instance = session();
    await instance.load();
    instance.markPrepared();
    const next = {
      ...info,
      worldEpoch: 'new-epoch',
      mapVersion: publicationB.manifest.mapVersion,
      simulationConfigHash: publicationB.manifest.simulationConfigHash,
      manifestUrl: '/worlds/layout-b/manifest.json',
      layoutRevision: 3,
    };
    const previousFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url), 'http://localhost/').pathname;
      if (path === '/api/world') return Response.json(next);
      if (path.startsWith('/worlds/layout-b/')) {
        const file = path.slice('/worlds/layout-b/'.length);
        return file === 'manifest.json'
          ? new Response(Uint8Array.from(publicationB.payloads.get('manifest.json')!))
          : new Response(Uint8Array.from(publicationB.payloads.get(file)!));
      }
      return previousFetch(url, init);
    });
    sessionStorage.setItem('su:static-operation:account', 'pending-request');
    instance.state = 'reconnecting';
    (instance as unknown as { connection: { beginRecovery(): void } }).connection.beginRecovery();
    await until(() => instance.state === 'ready');
    expect(instance.reloadRequired).toBe(false);
    await instance.join();
    expect(instance.info.mapVersion).toBe(next.mapVersion);
    expect(instance.definition.routes).toHaveProperty('context-b');
    expect(sessionStorage.getItem('su:static-operation:account')).toBe('pending-request');
  });

  it('sounds a fresh denied item action once but keeps its replay silent after SDK reconnect', async () => {
    const messages = new Map<string, (value: unknown) => void>();
    let drop: (() => void) | undefined;
    let reconnect: (() => void) | undefined;
    const room = {
      sessionId: 'self',
      reconnectionToken: 'token',
      reconnection: {},
      state: { players: new Map(), items: new Map(), serverTick: 0 },
      onStateChange: vi.fn(),
      onDrop: (callback: () => void) => {
        drop = callback;
      },
      onReconnect: (callback: () => void) => {
        reconnect = callback;
      },
      onLeave: vi.fn(),
      onError: vi.fn(),
      onMessage: (name: string, callback: (value: unknown) => void) => messages.set(name, callback),
      send: vi.fn(),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    mocks.createPhysics.mockResolvedValueOnce({ ...physics(), syncRemote: vi.fn() });
    const instance = session();
    instance.accountId = 'account';
    const feedback = vi.fn();
    instance.onActionFeedback = feedback;
    await instance.load();
    instance.markPrepared();
    await instance.join();
    expect(instance.room).toBe(room);
    const itemResult = messages.get('itemResult')!;
    const pendingId = () =>
      JSON.parse(sessionStorage.getItem('su:item-operation:account')!).operationId as string;

    // Rendering/area preparation is independent of this message lifecycle regression.
    instance.state = 'playing';
    instance.itemAction({ kind: 'pickup', itemId: 'crate-01' });
    const first = { operationId: pendingId(), ok: false, code: 'OUT_OF_REACH' };
    itemResult(first);
    itemResult(first);
    expect(feedback).toHaveBeenCalledExactlyOnceWith('error');

    instance.itemAction({ kind: 'pickup', itemId: 'crate-01' });
    const replay = { operationId: pendingId(), ok: false, code: 'OUT_OF_REACH' };
    drop!();
    expect(instance.state).toBe('reconnecting');
    expect(instance.itemPending).toBe(true);
    reconnect!();
    await Promise.resolve();
    expect(instance.room).toBe(room); // SDK reconnect did not run cleanup or reserve a new room.
    expect(mocks.reserve).toHaveBeenCalledTimes(1);
    instance.state = 'playing';
    itemResult(replay);
    expect(instance.itemPending).toBe(false);
    expect(feedback).toHaveBeenCalledExactlyOnceWith('error');
  });

  it('ignores a cancelled old publication failure after a newer transition owns the session', async () => {
    const handlers = new Map<string, (value: unknown) => void>();
    const room = {
      sessionId: 'self',
      reconnectionToken: 'token',
      reconnection: {},
      state: { players: new Map(), items: new Map(), serverTick: 0 },
      onStateChange: vi.fn(),
      onDrop: vi.fn(),
      onReconnect: vi.fn(),
      onLeave: vi.fn(),
      onError: vi.fn(),
      onMessage: (name: string, handler: (value: unknown) => void) => handlers.set(name, handler),
      send: vi.fn(),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    const instance = session();
    await instance.load();
    await instance.join();
    const context = instance as unknown as {
      changePublication(info: WorldInfo, change: LayoutChanged): Promise<void>;
      publicationTarget?: string;
    };
    let reject!: (error: Error) => void;
    const changing = vi.spyOn(context, 'changePublication').mockImplementationOnce(
      () =>
        new Promise<void>((_yes, no) => {
          reject = no;
        }),
    );
    const leave = vi.spyOn(instance, 'leave').mockResolvedValue(undefined);
    const publication = { ...info, layoutRevision: 2, mapVersion: 'c'.repeat(64) };
    const changed = handlers.get('layoutChanged')!;
    changed({
      operationId: 'old',
      previousLayoutRevision: 1,
      previousMapVersion: info.mapVersion,
      changedCellIds: [],
      publication,
    });
    instance.info.layoutRevision = 3;
    context.publicationTarget = 'd'.repeat(64);
    reject(new Error('cancelled obsolete publication'));
    await Promise.resolve();
    await Promise.resolve();
    expect(leave).not.toHaveBeenCalled();
    changing.mockRejectedValueOnce(new Error('current publication failed'));
    changed({
      operationId: 'new',
      previousLayoutRevision: 2,
      previousMapVersion: publication.mapVersion,
      changedCellIds: [],
      publication: { ...publication, layoutRevision: 3, mapVersion: context.publicationTarget },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(leave).toHaveBeenCalledTimes(1);
    instance.room = undefined;
  });

  it('loads and streams a graphical preview without requesting WASM or creating physics', async () => {
    const instance = session();
    await instance.load();
    const retain = vi.fn();
    instance.connectGraphics({
      prepareCellAssets: async () => () => {},
      retainStatic: retain,
      releaseStatic: vi.fn(),
    });
    instance.updateVisualArea({ x: 0, y: 0, z: 0 }, 500);
    await until(() => {
      instance.frame(performance.now(), 1 / 60, { moveX: 0, moveZ: 0, sprint: false });
      return instance.diagnostics().streaming?.backgroundReady === true;
    });
    expect(retain).toHaveBeenCalled();
    expect(requests.some((path) => path.endsWith('.wasm'))).toBe(false);
    expect(mocks.createPhysics).not.toHaveBeenCalled();
    expect(instance.diagnostics().predictionWorlds).toBe(0);
    expect(instance.diagnostics().physics.bodies).toBe(0);
  });

  it('prepares physics before reservation and reuses the initialized world on another entry', async () => {
    const instance = session();
    await instance.load();
    instance.markPrepared();
    await instance.join();
    expect(events).toEqual(['wasm', 'physics', 'reserve']);
    await instance.join();
    expect(mocks.reserve).toHaveBeenCalledTimes(2);
    expect(mocks.createPhysics).toHaveBeenCalledTimes(1);
    expect(requests.filter((path) => path.endsWith('.wasm'))).toHaveLength(1);
    expect(instance.diagnostics().predictionWorlds).toBe(1);
  });

  it('does not initialize or reserve after leaving during a late WASM response', async () => {
    const response = deferred<Response>();
    wasmResponse = () => response.promise; // Deliberately ignores abort, like a late response.
    const instance = session();
    await instance.load();
    const joining = instance.join();
    await until(() => events.includes('wasm'));
    await instance.leave();
    response.resolve(new Response(new Uint8Array([0, 97, 115, 109])));
    await joining;
    expect(mocks.createPhysics).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(instance.state).toBe('ready');
    expect(instance.diagnostics().predictionWorlds).toBe(0);
  });

  it('also initializes physics before restoring an existing browser session', async () => {
    const instance = session();
    await instance.load();
    sessionStorage.setItem(
      'su:session:v1',
      JSON.stringify({ token: 'saved-token', epoch: info.worldEpoch, actionId: 7 }),
    );
    await instance.restore();
    expect(events).toEqual(['wasm', 'physics', 'reconnect']);
    expect(mocks.reconnect).toHaveBeenCalledWith('saved-token', expect.anything());
    expect(mocks.reserve).not.toHaveBeenCalled();
  });

  it('disposes a late physics world after the session is disposed', async () => {
    const pending = deferred<PredictionWorld>();
    const world = physics();
    mocks.createPhysics.mockReturnValueOnce(pending.promise);
    const instance = session();
    await instance.load();
    const joining = instance.join();
    await until(() => mocks.createPhysics.mock.calls.length === 1);
    instance.dispose();
    pending.resolve(world as unknown as PredictionWorld);
    await joining;
    expect(world.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(instance.diagnostics().predictionWorlds).toBe(0);
  });

  it('can retry a failed WASM request without breaking the available preview', async () => {
    const instance = session();
    await instance.load();
    wasmResponse = async () => new Response(null, { status: 503 });
    await instance.join();
    expect(instance.state).toBe('ready');
    expect(mocks.reserve).not.toHaveBeenCalled();
    wasmResponse = async () => new Response(new Uint8Array([0, 97, 115, 109]));
    await instance.join();
    expect(mocks.createPhysics).toHaveBeenCalledTimes(1);
    expect(mocks.reserve).toHaveBeenCalledTimes(1);
  });

  it('never lets a cancelled initialization replace a newer gameplay world', async () => {
    const old = physics();
    const current = physics();
    const pending = deferred<PredictionWorld>();
    mocks.createPhysics.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(current);
    const instance = session();
    await instance.load();
    const joining = instance.join();
    await until(() => mocks.createPhysics.mock.calls.length === 1);
    await instance.leave();
    await instance.join();
    pending.resolve(old as unknown as PredictionWorld);
    await joining;
    expect(old.dispose).toHaveBeenCalledTimes(1);
    expect(current.dispose).not.toHaveBeenCalled();
    expect(mocks.reserve).toHaveBeenCalledTimes(1);
    expect(instance.diagnostics().predictionWorlds).toBe(1);
  });

  it('releases a room that finishes the SDK handshake after the player left', async () => {
    const pending = deferred<NonNullable<GameSession['room']>>();
    const leave = vi.fn(async () => {});
    mocks.reserve.mockReturnValueOnce(pending.promise);
    const instance = session();
    await instance.load();
    const joining = instance.join();
    await until(() => mocks.reserve.mock.calls.length > 0);
    await instance.leave();
    pending.resolve({ leave } as unknown as NonNullable<GameSession['room']>);
    await joining;
    expect(leave).toHaveBeenCalledOnce();
    expect(instance.room).toBeUndefined();
    expect(instance.state).toBe('ready');
  });
});

describe('catalog discovery recovery', () => {
  function catalogFixture() {
    const catalog: PlacementCatalog = {
      formatVersion: 1,
      worldId: manifest.worldId,
      assetReleaseVersion: info.assetReleaseVersion,
      modelCatalogVersion: 'c'.repeat(64),
      placementCatalogVersion: '',
      groundY: 0,
      yawSteps: 24,
      categories: { buildings: { name: 'Здания' } },
      models: [
        {
          assetId: Object.keys(manifest.assets)[0],
          metadata: {
            name: 'Тестовая модель',
            description: 'Модель для проверки загрузки.',
            category: 'buildings',
            tags: ['test'],
          },
        },
      ],
    };
    catalog.placementCatalogVersion = createHash('sha256')
      .update(canonicalJson(placementCatalogIdentity(catalog)))
      .digest('hex');
    const reference: PlacementCatalogReference = {
      assetReleaseVersion: catalog.assetReleaseVersion,
      modelCatalogVersion: catalog.modelCatalogVersion,
      placementCatalogVersion: catalog.placementCatalogVersion,
      url: `/worlds/${manifest.worldId}/placement-catalogs/${catalog.placementCatalogVersion}.json`,
    };
    return { catalog, reference };
  }
  it('refreshes discovery once after 404 and uses the new reference', async () => {
    const instance = session();
    await instance.load();
    const { catalog, reference } = catalogFixture();
    const stale = {
      ...reference,
      placementCatalogVersion: 'd'.repeat(64),
      url: `/worlds/${manifest.worldId}/placement-catalogs/${'d'.repeat(64)}.json`,
    };
    const download = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url), location.href).pathname;
      if (path === '/api/world') return Response.json({ ...info, placementCatalog: reference });
      if (path === stale.url) return new Response(null, { status: 404 });
      if (path === reference.url) return Response.json(catalog);
      throw new Error(`Unexpected download: ${path}`);
    });
    vi.stubGlobal('fetch', download);
    const refresh = vi.spyOn(instance, 'refreshPublication');
    expect(await instance.loadPlacementCatalog(stale)).toEqual(catalog);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(
      download.mock.calls.map(([url]) => new URL(String(url), location.href).pathname),
    ).toEqual([stale.url, '/api/world', reference.url]);
  });
  it('stops after one discovery refresh when the catalog is still unavailable', async () => {
    const instance = session();
    await instance.load();
    const { reference } = catalogFixture();
    const download = vi.fn(async (url: string | URL | Request) =>
      new URL(String(url), location.href).pathname === '/api/world'
        ? Response.json({ ...info, placementCatalog: reference })
        : new Response(null, { status: 404 }),
    );
    vi.stubGlobal('fetch', download);
    const refresh = vi.spyOn(instance, 'refreshPublication');
    await expect(instance.loadPlacementCatalog(reference)).rejects.toThrow('Каталог обновлён');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(3);
  });
  it('shows a corrupt catalog error without refreshing discovery automatically', async () => {
    const instance = session();
    await instance.load();
    const { catalog, reference } = catalogFixture();
    catalog.models[0].metadata.name = 'Повреждённые данные';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(catalog)),
    );
    const refresh = vi.spyOn(instance, 'refreshPublication');
    await expect(instance.loadPlacementCatalog(reference)).rejects.toThrow('содержимое');
    expect(refresh).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('requests, caches, rate-limits, and invalidates the command catalog', async () => {
    const messages = new Map<string, (value: unknown) => void>();
    let reconnect: (() => void) | undefined;
    const room = {
      sessionId: 'self',
      reconnectionToken: 'token',
      reconnection: {},
      state: { players: new Map(), items: new Map(), serverTick: 0 },
      onStateChange: vi.fn(),
      onDrop: vi.fn(),
      onReconnect: (callback: () => void) => {
        reconnect = callback;
      },
      onLeave: vi.fn(),
      onError: vi.fn(),
      onMessage: (name: string, callback: (value: unknown) => void) => messages.set(name, callback),
      send: vi.fn(),
      leave: vi.fn(async () => undefined),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    mocks.createPhysics.mockResolvedValueOnce({ ...physics(), syncRemote: vi.fn() });
    let now = 2_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const instance = session();
    const onCatalog = vi.fn();
    instance.onCommandCatalog = onCatalog;
    await instance.load();
    instance.markPrepared();
    await instance.join();

    // Outside active play state no catalog request is sent.
    expect(instance.commands()).toBeUndefined();
    expect(room.send).not.toHaveBeenCalledWith('requestCommands');

    instance.state = 'playing';
    expect(instance.commands()).toBeUndefined();
    expect(room.send).toHaveBeenCalledWith('requestCommands');

    // Immediate repeat call is rate-limited to 1/s.
    now += 500;
    expect(instance.commands()).toBeUndefined();
    expect(room.send.mock.calls.filter(([type]) => type === 'requestCommands')).toHaveLength(1);

    // After 1s another request may go out.
    now += 500;
    expect(instance.commands()).toBeUndefined();
    expect(room.send.mock.calls.filter(([type]) => type === 'requestCommands')).toHaveLength(2);

    // Invalid payload is ignored; valid payload populates cache and notifies UI.
    const receiveCommands = messages.get('commands')!;
    receiveCommands({ kind: 'invalid' });
    expect(onCatalog).not.toHaveBeenCalled();

    const helpEntry = {
      name: 'help',
      aliases: [],
      category: 'Справка',
      summary: 'Показать команды',
      usage: '/help [команда]',
      args: [{ name: 'команда', optional: true, help: 'Имя команды' }],
      flags: [],
      conflicts: [],
      examples: ['/help'],
    };
    receiveCommands({ kind: 'commandHelp', commands: [helpEntry] });
    expect(onCatalog).toHaveBeenCalledTimes(1);
    expect(instance.commands()).toEqual([helpEntry]);
    now += 2_000;
    expect(instance.commands()).toEqual([helpEntry]);
    expect(room.send.mock.calls.filter(([type]) => type === 'requestCommands')).toHaveLength(2);

    // SDK reconnect clears the cached catalog so privileges can refresh.
    reconnect!();
    await Promise.resolve();
    expect(onCatalog).toHaveBeenCalledTimes(2);
    instance.state = 'playing';
    expect(instance.commands()).toBeUndefined();
    expect(room.send.mock.calls.filter(([type]) => type === 'requestCommands')).toHaveLength(3);

    instance.setInputEnabled(true);
    const actionResult = messages.get('actionResult')!;
    for (const [index, code] of ['ADMIN_REQUIRED', 'AUTH_REQUIRED', 'UNKNOWN_COMMAND'].entries()) {
      receiveCommands({ kind: 'commandHelp', commands: [helpEntry] });
      expect(instance.commands()).toEqual([helpEntry]);
      const requestId = instance.sendChat('/time 12:00')!;
      expect(requestId).toBeTypeOf('number');
      actionResult({ requestId, ok: false, code });
      now += 2_000;
      expect(instance.commands()).toBeUndefined();
      expect(room.send.mock.calls.filter(([type]) => type === 'requestCommands')).toHaveLength(
        4 + index,
      );
    }

    // Re-populate and verify leave/cleanup forgets the catalog.
    receiveCommands({ kind: 'commandHelp', commands: [helpEntry] });
    expect(instance.commands()).toEqual([helpEntry]);
    await instance.leave();
    expect(instance.commands()).toBeUndefined();
  });
  it('keeps discovery sample age through a slow publication load', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const originalFetch = fetch;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url), location.href).pathname === '/api/world')
        return Promise.resolve(
          Response.json({ ...info, dayStartPhaseMs: 400_000, serverElapsedMs: 20_000 }),
        );
      now = 6000;
      return originalFetch(url, init);
    });
    const instance = session();
    await instance.load();
    expect(instance.worldTimeMs()).toBe(425_000);
  });

  it.each(['epoch', 'previous-process'])(
    'ignores a late discovery response from %s',
    async (oldEpoch) => {
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      const instance = session();
      await instance.load();
      instance.markPrepared();
      const delayed = deferred<Response>();
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockReturnValueOnce(delayed.promise)
          .mockResolvedValueOnce(
            Response.json({
              ...info,
              dayStartPhaseMs: 400_000,
              serverElapsedMs: 20_000,
              dayClock: { offsetMs: 0, frozenHour: 17 },
            }),
          ),
      );
      const first = instance.refreshPublication();
      await instance.refreshPublication();
      delayed.resolve(
        Response.json({
          ...info,
          worldEpoch: oldEpoch,
          dayStartPhaseMs: 400_000,
          serverElapsedMs: 10_000,
          dayClock: { offsetMs: 0, frozenHour: 5 },
        }),
      );
      await first;
      expect(instance.worldTimeMs()).toBe(420_000);
      expect(instance.currentHour()).toBe(17);
      expect(instance.info.worldEpoch).toBe(info.worldEpoch);
    },
  );

  it('keeps discovery time until a full room snapshot supplies its phase', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const originalFetch = fetch;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) =>
      new URL(String(url), location.href).pathname === '/api/world'
        ? Promise.resolve(
            Response.json({ ...info, dayStartPhaseMs: 400_000, serverElapsedMs: 20_000 }),
          )
        : originalFetch(url, init),
    );
    const instance = session();
    await instance.load();
    const beforeJoin = instance.worldTimeMs();
    instance.room = {
      state: { dayStartPhaseMs: 0 },
      clock: { lastServerTime: () => 100, renderNow: () => 100 },
    } as unknown as NonNullable<GameSession['room']>;
    expect(beforeJoin).toBe(420_000);
    expect(instance.worldTimeMs()).toBe(beforeJoin);
    instance.room = undefined;
  });

  it('uses the replicated room clock instead of client Date.now() for world time and hour', async () => {
    let stateChange: (() => void) | undefined;
    const dayStartPhaseMs = 450_000;
    const serverElapsedMs = 30_000;
    const serverClock = applyDayClockAction(
      DEFAULT_DAY_CLOCK,
      { kind: 'set', hour: 17 },
      dayStartPhaseMs + serverElapsedMs,
    );
    const room = {
      sessionId: 'self',
      reconnectionToken: 'token',
      reconnection: {},
      clock: {
        renderNow: () => serverElapsedMs,
        serverNow: () => serverElapsedMs,
        lastServerTime: () => serverElapsedMs,
      },
      state: {
        worldEpoch: info.worldEpoch,
        layoutRevision: info.layoutRevision,
        players: new Map(),
        items: new Map(),
        serverTick: 1,
        dayStartPhaseMs,
        dayOffsetMs: serverClock.offsetMs,
        dayFrozenHour: serverClock.frozenHour,
        weatherClouds: DEFAULT_WEATHER.clouds,
        weatherPrecipitation: precipitationCode(DEFAULT_WEATHER.precipitation),
        weatherFog: DEFAULT_WEATHER.fog,
      },
      leave: vi.fn(),
      onStateChange: (callback: () => void) => {
        stateChange = callback;
      },
      onDrop: vi.fn(),
      onReconnect: vi.fn(),
      onLeave: vi.fn(),
      onError: vi.fn(),
      onMessage: vi.fn(),
      send: vi.fn(),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    mocks.createPhysics.mockResolvedValueOnce({ ...physics(), syncRemote: vi.fn() });
    const instance = session();

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Shift client Date.now() by +3 hours (180 real minutes -> +12 game hours mod 24).
      vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
      const previousFetch = fetch;
      vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url), location.href).pathname;
        if (path === '/api/world') {
          return Promise.resolve(
            Response.json({
              ...info,
              dayStartPhaseMs,
              serverElapsedMs,
              dayClock: serverClock,
            }),
          );
        }
        return previousFetch(url, init);
      });
      await instance.load();
      expect(instance.currentHour()).toBeCloseTo(17, 2);

      instance.markPrepared();
      await instance.join();
      stateChange!();
      expect(instance.worldTimeMs()).toBe(dayStartPhaseMs + serverElapsedMs);
      expect(instance.currentHour()).toBeCloseTo(17, 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('snaps weather on initial room join and reconnect while smoothing live updates', async () => {
    let stateChange: (() => void) | undefined;
    let drop: (() => void) | undefined;
    let reconnect: (() => void) | undefined;
    let leave: ((code: number) => void) | undefined;
    const state = {
      worldEpoch: info.worldEpoch,
      layoutRevision: info.layoutRevision,
      players: new Map(),
      items: new Map(),
      serverTick: 1,
      dayStartPhaseMs: 120_000,
      dayOffsetMs: 360_000,
      dayFrozenHour: 22,
      weatherClouds: true,
      weatherPrecipitation: precipitationCode('rain'),
      weatherFog: false,
    };
    const room = {
      sessionId: 'self',
      reconnectionToken: 'token',
      reconnection: {},
      clock: {
        renderNow: () => 5000,
        serverNow: () => 5000,
        lastServerTime: () => 5000,
      },
      state,
      leave: vi.fn(),
      onStateChange: (callback: () => void) => {
        stateChange = callback;
      },
      onDrop: (callback: () => void) => {
        drop = callback;
      },
      onReconnect: (callback: () => void) => {
        reconnect = callback;
      },
      onLeave: (callback: (code: number) => void) => {
        leave = callback;
      },
      onError: vi.fn(),
      onMessage: vi.fn(),
      send: vi.fn(),
    };
    mocks.reserve.mockResolvedValueOnce(room);
    mocks.createPhysics.mockResolvedValueOnce({ ...physics(), syncRemote: vi.fn() });
    const instance = session();
    const weatherEvents: Array<{ weather: typeof DEFAULT_WEATHER; snap: boolean }> = [];
    instance.onWeather = (weather, snap) => weatherEvents.push({ weather, snap });

    await instance.load();
    instance.markPrepared();
    await instance.join();

    // First authoritative state snaps immediately to active room weather.
    stateChange!();
    expect(weatherEvents).toEqual([
      { weather: { clouds: true, precipitation: 'rain', fog: false }, snap: true },
    ]);

    // Subsequent in-world weather command transitions smoothly (snap = false).
    state.weatherPrecipitation = precipitationCode('snow');
    state.weatherFog = true;
    stateChange!();
    expect(weatherEvents.at(-1)).toEqual({
      weather: { clouds: true, precipitation: 'snow', fog: true },
      snap: false,
    });

    // Transient drop + SDK reconnect preserves state and snaps fresh room weather on arrival.
    drop!();
    reconnect!();
    state.weatherClouds = false;
    state.weatherPrecipitation = precipitationCode('none');
    stateChange!();
    expect(weatherEvents.at(-1)).toEqual({
      weather: { clouds: false, precipitation: 'none', fog: true },
      snap: true,
    });

    // Unplanned leave while recovering keeps last dayClock/weather rather than clearing to lobby.
    const countBeforeRecoveryLeave = weatherEvents.length;
    drop!();
    leave!(1006);
    expect(instance.state).toBe('reconnecting');
    expect(instance.weather).toEqual({ clouds: false, precipitation: 'none', fog: true });
    expect(instance.dayClock).toEqual({ offsetMs: 360_000, frozenHour: 22 });
    expect(weatherEvents).toHaveLength(countBeforeRecoveryLeave);
    const beforeFallback = instance.worldTimeMs();
    expect(beforeFallback).toBeGreaterThanOrEqual(125_000);
    await instance.leave();
    expect(instance.currentHour()).toBe(22);
    expect(instance.worldTimeMs()).toBeGreaterThanOrEqual(beforeFallback);
  });
});
