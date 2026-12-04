import { describe, it, expect, vi } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import '@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent';
import { cityLodFixture } from '../../../../tests/fixtures/city-lod.js';
import { SessionHistory } from '../diagnostics/session-history';
import { BuildingViews } from '../rendering/buildings';
import { CellStreamer, STREAMING_LIMITS, cellNeighborhood, type CellGraphics } from './cells';
import { GroupGraphics } from './groups';
import { VerifiedResources } from './resources';
import { graphicsLevel, rayBoundsDistance } from './graphics-plan';
import * as contracts from '@su/contracts';
import type { Bounds } from '@su/contracts';
type CameraArea = { minX: number; maxX: number; minZ: number; maxZ: number };
const cameraArea = (x: number, z: number): CameraArea => ({
  minX: x - 2,
  maxX: x + 2,
  minZ: z - 2,
  maxZ: z + 2,
});
const inCameraArea = (
  area: CameraArea,
  bounds: { min: { x: number; z: number }; max: { x: number; z: number } },
  margin = 0,
) =>
  bounds.max.x + margin >= area.minX &&
  bounds.min.x - margin <= area.maxX &&
  bounds.max.z + margin >= area.minZ &&
  bounds.min.z - margin <= area.maxZ;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
it('orders editor candidates by forward ray entry, including parallel, inside and clipped rays', () => {
  const bounds = { min: { x: 10, y: -1, z: -1 }, max: { x: 20, y: 1, z: 1 } },
    origin = { x: 0, y: 0, z: 0 };
  expect(rayBoundsDistance(origin, { x: 1, y: 0, z: 0 }, bounds, 100)).toBe(10);
  expect(rayBoundsDistance({ x: 15, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, bounds, 100)).toBe(0);
  expect(rayBoundsDistance(origin, { x: -1, y: 0, z: 0 }, bounds, 100)).toBeUndefined();
  expect(rayBoundsDistance(origin, { x: 0, y: 1, z: 0 }, bounds, 100)).toBeUndefined();
  expect(rayBoundsDistance(origin, { x: 1, y: 0, z: 0 }, bounds, 9)).toBeUndefined();
});
async function ready(s: CellStreamer) {
  for (let i = 0; i < 1000; i++) {
    s.pump(100);
    await tick();
    if (s.backgroundReady && !s.transitioning) return;
  }
  throw new Error(JSON.stringify(s.diagnostics()));
}
const slotPositions = {
  a: { x: -132, y: 0, z: 10 },
  b: { x: 12, y: 0, z: 10 },
  c: { x: 136, y: 0, z: 10 },
  d: { x: -132, y: 0, z: 145 },
  e: { x: 12, y: 0, z: 145 },
  f: { x: 136, y: 0, z: 145 },
  g: { x: 136, y: 0, z: -100 },
};
type SlotGroup = keyof typeof slotPositions;
type SlotJob = {
  id: string;
  kind: 'near' | 'far' | 'cell';
  signal: AbortSignal;
  done: Promise<void>;
  finish: () => void;
};

async function slotFixture() {
  const { world, publish } = cityLodFixture();
  world.buildings = Object.entries(slotPositions).map(([entityId, position]) => ({
    ...world.buildings[1],
    entityId,
    position: { ...position },
  }));
  const publication = publish();
  const groups = publication.manifest.graphics!.groups;
  const groupId = (name: SlotGroup) =>
    groups.find((group) => group.memberIds.includes(name))!.groupId;
  const visible = new Set<string>();
  const perimeter = new Set<string>();
  const farOnly = new Set<string>();
  const required = new Set<string>();
  const jobs: SlotJob[] = [];
  const latest = new Map<string, SlotJob>();
  const slotsObserved: number[] = [];
  const heldCells = new Set<string>();
  const slowFar = new Set<string>();
  const modelPath = publication.manifest.assets.house.modelFile;
  const modelSignals: AbortSignal[] = [];
  let model: { done: Promise<void>; finish: () => void } | undefined;
  let now = 0;
  const clock = () => now;
  const history = new SessionHistory({ clock });
  const resourcesFor = (source = publication) =>
    new VerifiedResources(source.manifest, 'http://world/', {
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname.slice(1);
        if (model && path === modelPath) {
          modelSignals.push(init!.signal!);
          await model.done;
        }
        return new Response(source.payloads.get(path)!.slice().buffer);
      },
    });
  const resources = resourcesFor();
  const graphics: CellGraphics = {
    isGraphicsVisible(bounds, margin = 0) {
      const id = groups.find((group) => group.bounds === bounds)?.groupId;
      return !!id && (visible.has(id) || (margin > 0 && perimeter.has(id)));
    },
    graphicsEditorPins: () => new Set(required),
    projectGraphicsGroup: (_bounds, id) => ({
      visible: visible.has(id!),
      pixels: farOnly.has(id!) ? 100 : 400,
      nearPlane: false,
    }),
    async prepareFarGroup(group) {
      await jobFor(group.groupId).done;
      return { activate() {}, dispose() {} };
    },
    prepareCellAssets: async () => () => {},
    retainStatic() {},
    releaseStatic() {},
  };
  const stream = new CellStreamer(
    publication.manifest,
    resources,
    { retainStatic() {}, releaseStatic() {} },
    graphics,
    clock,
    history,
  );
  const occupied = () => stream['preparing'] + stream['groups'].preparing;
  const start = (id: string, kind: SlotJob['kind'], signal: AbortSignal) => {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const job = { id, kind, signal, done, finish };
    slotsObserved.push(occupied());
    signal.addEventListener('abort', () => slotsObserved.push(occupied()), { once: true });
    jobs.push(job);
    latest.set(id, job);
    return job;
  };
  const jobFor = (id: string) => latest.get(id)!;
  const idle = { x: 0, y: 0, z: -200 };
  stream.setArea(idle);
  await ready(stream);
  const read = resources.read.bind(resources);
  const nearFiles = new Map(
    groups.map((group) => [
      contracts.findManifestCell(publication.manifest, group.ownerCellId)!.file,
      group.groupId,
    ]),
  );
  resources.read = (path, signal, priority, observation) => {
    const group = nearFiles.get(path);
    if (group)
      return start(group, 'near', signal!).done.then(() =>
        read(path, signal, priority, observation),
      );
    return read(path, signal, priority, observation);
  };
  resources.prefetchGroup = async (id, _level, signal) => {
    const job = start(id, 'far', signal!);
    if (slowFar.has(id)) {
      await job.done;
      signal!.throwIfAborted();
    }
  };
  const prefetchPhysics = resources.prefetchPhysics.bind(resources);
  resources.prefetchPhysics = async (id, signal, priority, observation) => {
    if (heldCells.has(id)) await start(id, 'cell', signal!).done;
    return prefetchPhysics(id, signal, priority, observation);
  };
  const assertSlots = (expected?: number) => {
    expect(occupied()).toBeLessThanOrEqual(STREAMING_LIMITS.preparations);
    expect(slotsObserved.every((count) => count <= STREAMING_LIMITS.preparations)).toBe(true);
    if (expected !== undefined) expect(occupied()).toBe(expected);
  };
  return {
    world,
    publish,
    graphics,
    stream,
    history,
    resourcesFor,
    jobs,
    groupId,
    job: (name: SlotGroup) => jobFor(groupId(name)),
    cellJob: jobFor,
    assertSlots,
    advance: (ms: number) => (now += ms),
    holdFarCancellation: (...names: SlotGroup[]) => {
      for (const name of names) slowFar.add(groupId(name));
    },
    holdModel() {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => (finish = resolve));
      model = { done, finish };
      return { finish, signals: modelSignals };
    },
    queuePhysics(becomesCriticalAt?: SlotGroup) {
      const future = cellNeighborhood(
        publication.manifest,
        slotPositions[becomesCriticalAt ?? 'e'],
      );
      // Re-create an unloaded, empty physics channel after the initial area has settled.
      const cell = [...stream['cells'].values()].find(
        (c) =>
          c.set &&
          c.physicsLoaded &&
          !c.releaseModels &&
          c.physics.size === 0 &&
          c.graphics.size === 0 &&
          (becomesCriticalAt ? future.includes(c.id) : !future.includes(c.id)),
      )!;
      expect(cell).toBeDefined();
      cell.physicsLoaded = false;
      heldCells.add(cell.id);
      return cell.id;
    },
    plan(
      selected: Partial<Record<SlotGroup, 'visible' | 'cover' | 'periphery' | 'required'>>,
      center = slotPositions.b,
    ) {
      visible.clear();
      perimeter.clear();
      farOnly.clear();
      required.clear();
      for (const [name, tier] of Object.entries(selected)) {
        const id = groupId(name as SlotGroup);
        if (tier === 'visible' || tier === 'cover') visible.add(id);
        if (tier === 'cover') farOnly.add(id);
        if (tier === 'periphery') perimeter.add(id);
        if (tier === 'required') required.add(id);
      }
      stream.setVisualArea(center, 500);
      assertSlots();
    },
    move(a?: SlotGroup, b?: SlotGroup) {
      const position = a ? slotPositions[a] : idle;
      stream.setArea(position, b ? slotPositions[b] : position);
      assertSlots();
    },
    pump() {
      stream.pump(100);
      assertSlots();
    },
    async settle() {
      await tick();
      assertSlots();
    },
    async dispose() {
      stream.dispose();
      for (const job of jobs) job.finish();
      model?.finish();
      await tick();
    },
  };
}

describe('shared preparation slots', () => {
  it('T1 starts a player group before a closer visible near group', async () => {
    const f = await slotFixture();
    try {
      f.plan({ a: 'visible', c: 'visible', d: 'visible' });
      f.pump();
      f.assertSlots(3);
      f.plan({ a: 'visible', b: 'visible', c: 'visible', d: 'visible' });
      f.move('e');
      f.assertSlots(4);
      expect(f.jobs.slice(3).map((job) => job.id)).toEqual([f.groupId('e')]);
    } finally {
      await f.dispose();
    }
  });

  it('T2 hands a released visible slot to the gate without a frame or a background start', async () => {
    const f = await slotFixture();
    try {
      f.plan({ a: 'visible', b: 'visible', c: 'visible', d: 'visible' });
      f.pump();
      f.assertSlots(4);
      const background = f.queuePhysics();
      f.move('e');
      expect(f.jobs).toHaveLength(4);
      expect(f.jobs.every((job) => !job.signal.aborted)).toBe(true);
      f.job('a').finish();
      await f.settle();
      f.assertSlots(4);
      expect(f.jobs.slice(4).map((job) => job.id)).toEqual([f.groupId('e')]);
      expect(f.cellJob(background)).toBeUndefined();
    } finally {
      await f.dispose();
    }
  });

  it('T3 preempts offscreen far and hands its slot to the gate in the same turn', async () => {
    const f = await slotFixture();
    try {
      f.plan({ a: 'visible', b: 'visible', c: 'visible', d: 'periphery' });
      f.pump();
      await f.settle();
      f.advance(25);
      f.move('e');
      expect(f.jobs.filter((job) => job.signal.aborted)).toEqual([f.job('d')]);
      expect(f.job('e')).toBeUndefined();
      f.assertSlots(4);
      await f.settle();
      expect(f.job('e').kind).toBe('near');
      f.assertSlots(4);
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.prepare',
          fields: expect.objectContaining({
            groupId: f.groupId('d'),
            abortReason: 'slot-preempted',
            wastedMs: 25,
          }),
        }),
      );
    } finally {
      await f.dispose();
    }
  });

  it('T4 preempts a peripheral cell through its owner and recreates it in the queue', async () => {
    const f = await slotFixture();
    try {
      f.plan({ a: 'visible', b: 'visible', c: 'visible' });
      f.pump();
      const id = f.queuePhysics();
      f.move();
      const victim = f.stream['cells'].get(id)!;
      const job = f.cellJob(id);
      f.assertSlots(4);
      f.move('e');
      expect(victim.controller.signal.aborted).toBe(true);
      expect(job.signal.aborted).toBe(true);
      expect(f.job('e')).toBeUndefined();
      f.assertSlots(4);
      job.finish();
      await f.settle();
      expect(f.job('e').kind).toBe('near');
      expect(victim.error).toBeUndefined();
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'cell.prepare',
          fields: expect.objectContaining({ cellId: id, abortReason: 'slot-preempted' }),
        }),
      );
      f.pump();
      const queued = f.stream['cells'].get(id)!;
      expect(queued).not.toBe(victim);
      expect(f.stream['isQueued'](queued)).toBe(true);
      f.assertSlots(4);
    } finally {
      await f.dispose();
    }
  });

  it('T5 protects the jobs holding gate, required, visible and cover slots', async () => {
    const f = await slotFixture();
    try {
      f.move('a');
      await vi.waitFor(() => expect(f.stream['preparing']).toBe(0));
      f.plan({ b: 'required', c: 'visible', d: 'cover' });
      f.pump();
      f.assertSlots(4);
      expect(f.jobs.map(({ id, kind }) => ({ id, kind }))).toContainEqual({
        id: f.groupId('d'),
        kind: 'far',
      });
      f.move('a', 'e');
      f.pump();
      expect(f.jobs.every((job) => !job.signal.aborted)).toBe(true);
      expect(f.job('e')).toBeUndefined();
      f.job('c').finish();
      await f.settle();
      expect(f.job('e').kind).toBe('near');
      f.assertSlots(4);
    } finally {
      await f.dispose();
    }
  });

  it('T6 waits for each eviction to settle and admits the critical cell before the group', async () => {
    const f = await slotFixture();
    try {
      f.holdFarCancellation('a', 'b', 'c', 'd');
      const selected: Partial<Record<SlotGroup, 'periphery'>> = {};
      for (const id of ['a', 'b', 'c', 'd'] as const) {
        f.advance(10);
        selected[id] = 'periphery';
        f.plan(selected);
        f.pump();
      }
      const critical = f.queuePhysics('e');
      f.move('e');
      const aborted = () => f.jobs.filter((job) => job.signal.aborted);
      expect(aborted()).toEqual([f.job('d')]);
      f.pump();
      await f.settle();
      expect(aborted()).toEqual([f.job('d')]);
      f.assertSlots(4);
      f.job('d').finish();
      await f.settle();
      expect(f.cellJob(critical).kind).toBe('cell');
      expect(f.job('e')).toBeUndefined();
      expect(aborted()).toEqual([f.job('c'), f.job('d')]);
      f.assertSlots(4);
      f.job('c').finish();
      await f.settle();
      expect(f.job('e').kind).toBe('near');
      expect(aborted()).toEqual([f.job('c'), f.job('d')]);
      f.assertSlots(4);
    } finally {
      await f.dispose();
    }
  });

  it('T7 returns to ordinary scheduling when the player pin leaves during an eviction', async () => {
    const f = await slotFixture();
    try {
      f.holdFarCancellation('a', 'b', 'c', 'd');
      f.plan({ a: 'periphery', b: 'periphery', c: 'periphery' });
      f.pump();
      f.advance(10);
      f.plan({ a: 'periphery', b: 'periphery', c: 'periphery', d: 'periphery' });
      f.pump();
      f.move('e');
      const victim = f.job('d');
      expect(victim.signal.aborted).toBe(true);
      f.move();
      victim.finish();
      await f.settle();
      expect(f.job('e')).toBeUndefined();
      expect(f.jobs.filter((job) => job.signal.aborted)).toEqual([victim]);
      f.assertSlots(3);
      f.pump();
      expect(f.job('d').signal.aborted).toBe(false);
      expect(f.job('d')).not.toBe(victim);
      f.assertSlots(4);
    } finally {
      await f.dispose();
    }
  });

  it('T8 keeps a shared asset and HTTP download alive for the surviving preparation', async () => {
    const f = await slotFixture();
    const load = f.holdModel();
    const engine = new NullEngine();
    const scene = new Scene(engine);
    scene.useRightHandedSystem = true;
    const shadow = new ShadowGenerator(128, new DirectionalLight('sun', Vector3.Down(), scene));
    const buildings = new BuildingViews(scene, shadow, f.world);
    const shared: Promise<() => void>[] = [];
    const activate = vi.fn();
    f.graphics.prepareFarGroup = async (group, read, signal, trace) => {
      const pending = buildings.prepareAssets(f.stream.manifest, ['house'], read, signal, trace);
      shared.push(pending);
      const release = await pending;
      return { activate: () => activate(group.groupId), dispose: release };
    };
    try {
      f.plan({ d: 'periphery' });
      f.pump();
      await vi.waitFor(() => expect(load.signals).toHaveLength(1));
      f.plan({ a: 'cover', b: 'visible', c: 'visible', d: 'periphery' });
      f.pump();
      await vi.waitFor(() => expect(shared).toHaveLength(2));
      f.move('e');
      expect(f.job('d').signal.aborted).toBe(true);
      expect(f.job('a').signal.aborted).toBe(false);
      expect(load.signals[0].aborted).toBe(false);
      f.assertSlots(4);
      await f.settle();
      expect(f.job('e').kind).toBe('near');
      f.advance(30);
      load.finish();
      await vi.waitFor(() => {
        f.pump();
        expect(activate).toHaveBeenCalledExactlyOnceWith(f.groupId('a'));
      });
      expect(load.signals).toHaveLength(1);
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.prepare',
          fields: expect.objectContaining({
            groupId: f.groupId('a'),
            ok: true,
            sharedWaitMs: 30,
          }),
        }),
      );
    } finally {
      await f.dispose();
      await Promise.allSettled(shared);
      buildings.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it('T9 keeps pending and staged publication on its existing preparation path', async () => {
    const f = await slotFixture();
    let unblock!: () => void;
    const wait = new Promise<void>((resolve) => (unblock = resolve));
    try {
      f.plan({ a: 'periphery', b: 'periphery', c: 'periphery', d: 'periphery' });
      f.pump();
      f.world.buildings[0].position.x += 1;
      const next = f.publish();
      const resources = f.resourcesFor(next);
      const read = resources.read.bind(resources);
      resources.read = async (...args) => {
        await wait;
        return read(...args);
      };
      const transition = f.stream.transition(next.manifest, resources);
      void transition.catch(() => {});
      expect(f.stream.transitioning).toBe(true);
      expect(f.stream['groups']['staged']).toBeUndefined();
      f.move('e');
      f.pump();
      expect(f.jobs.every((job) => !job.signal.aborted)).toBe(true);
      f.assertSlots(4);
      unblock();
      await vi.waitFor(() => expect(f.stream['groups']['staged']).toBeDefined());
      f.move('f');
      for (const job of f.jobs) job.finish();
      await vi.waitFor(() => {
        f.pump();
        expect(f.stream.transitioning).toBe(false);
      });
      await ready(f.stream);
      await transition;
      expect(f.stream.manifest).toBe(next.manifest);
      expect(f.stream.criticalReady).toBe(true);
      expect(
        f.history
          .snapshot()
          .events.records.filter(({ fields }) => fields.abortReason === 'slot-preempted'),
      ).toEqual([]);
      f.assertSlots();
    } finally {
      unblock();
      await f.dispose();
    }
  });

  it('T10 measures from the latest gate pin and attributes the evicted job at cancellation', async () => {
    const f = await slotFixture();
    try {
      f.holdFarCancellation('d');
      f.plan({ a: 'visible', b: 'visible', c: 'visible', d: 'cover' });
      f.pump();
      f.advance(10);
      f.plan({ a: 'visible', b: 'visible', c: 'visible', d: 'periphery', e: 'visible' });
      f.advance(40);
      f.move('e');
      expect(f.job('d').signal.aborted).toBe(true);
      f.advance(10);
      f.move();
      f.advance(5);
      f.move('e');
      f.advance(15);
      f.job('d').finish();
      await f.settle();
      f.assertSlots(4);
      f.job('e').finish();
      await vi.waitFor(() => {
        const preparations = f.history
          .snapshot()
          .events.records.filter((event) => event.name === 'group.prepare');
        expect(
          preparations.filter((event) => event.fields.abortReason === 'slot-preempted'),
        ).toMatchObject([{ fields: { groupId: f.groupId('d'), tier: 'periphery', wastedMs: 50 } }]);
        expect(
          preparations.find((event) => event.fields.groupId === f.groupId('e'))?.fields,
        ).toMatchObject({
          tier: 'gate',
          slotWaitMs: 70,
          gateWaitMs: 15,
        });
      });
      f.assertSlots();
    } finally {
      await f.dispose();
    }
  });
});
function fixture(radius = 1000, eastX?: number, backgroundBodies = 0, camera?: CameraArea) {
  const f = cityLodFixture();
  if (backgroundBodies) {
    f.world.buildings[0].position.x = -200;
    for (let i = 0; i < backgroundBodies; i++)
      f.world.buildings.push({ ...f.world.buildings[0], entityId: 'background-' + i });
    f.world.entities = [
      {
        entityId: 'edge',
        kind: 'obstacle',
        position: { x: 260, y: 0, z: 260 },
        size: { x: 1, y: 1, z: 1 },
        mass: 0,
        friction: 0.6,
        restitution: 0,
        color: '#ffffff',
      },
    ];
  }
  if (eastX !== undefined) {
    f.world.buildings[1].position.x = eastX;
  }
  if (eastX !== undefined || backgroundBodies) f.publication = f.publish();
  const reads: string[] = [],
    live = new Set<string>(),
    far = new Set<string>(),
    physical = new Set<string>(),
    editorPins = new Set<string>();
  let farWait: (() => Promise<void>) | undefined,
    corrupt = false,
    lateDisposals = 0;
  let pins = 0,
    pixels = 0,
    clock = 0,
    clockStep = 0;
  const resources = new VerifiedResources(f.publication.manifest, 'http://world/', {
    fetch: async (url) => {
      const path = new URL(String(url)).pathname.slice(1);
      reads.push(path);
      const bytes = Uint8Array.from(f.publication.payloads.get(path)!);
      if (corrupt && path.startsWith('hlod/') && path.endsWith('.glb')) bytes[0] ^= 1;
      return new Response(bytes.buffer);
    },
  });
  const graphics: CellGraphics = {
    prepareCellAssets: async (m, ids, read) => {
      for (const id of ids) {
        await read(m.assets[id].partsFile);
        await read(m.assets[id].modelFile!);
      }
      pins++;
      let released = false;
      return () => {
        if (released) throw new Error('double model release');
        released = true;
        pins--;
      };
    },
    retainStatic: (i) => {
      if (live.has(i.entityId)) throw new Error('duplicate instance');
      live.add(i.entityId);
    },
    releaseStatic: (id) => {
      if (!live.delete(id)) throw new Error('double instance release');
    },
    ...(camera
      ? { isGraphicsVisible: (bounds: Bounds, margin = 0) => inCameraArea(camera, bounds, margin) }
      : {}),
    projectGraphicsGroup: (bounds, id) => ({
      pixels,
      visible: camera ? inCameraArea(camera, bounds) : true,
      nearPlane: false,
      pinned: editorPins.has(id ?? ''),
    }),
    prepareFarGroup: async (g, read, signal) => {
      for (const r of g.far.resources) {
        await read(r.partsFile);
        await read(r.modelFile);
      }
      signal.throwIfAborted();
      if (farWait) await farWait();
      return {
        activate: () => {
          if (far.has(g.version)) throw new Error('duplicate far group');
          far.add(g.version);
        },
        dispose: () => {
          if (!far.delete(g.version)) lateDisposals++;
        },
      };
    },
  };
  const stream = new CellStreamer(
    f.publication.manifest,
    resources,
    {
      retainStatic: (item) => {
        physical.add(item.entityId);
      },
      releaseStatic: (id) => {
        physical.delete(id);
      },
    },
    graphics,
    () => (clock += clockStep),
  );
  stream.setPreview({ x: 0, y: 0, z: 0 }, radius);
  return {
    ...f,
    stream,
    reads,
    live,
    far,
    physical,
    graphics,
    editorPins,
    holdFar: (wait?: () => Promise<void>) => (farWait = wait),
    corrupt: (value: boolean) => (corrupt = value),
    get lateDisposals() {
      return lateDisposals;
    },
    get pins() {
      return pins;
    },
    zoom: (n: number) => (pixels = n),
    advance: (ms = 6000) => (clock += ms),
    replan: () => stream.setVisualArea({ x: 0, y: 0, z: 0 }, radius),
    clockTax: (step: number) => (clockStep = step),
  };
}

function sharedModelFixture() {
  const { world, publication, publish } = cityLodFixture();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  scene.useRightHandedSystem = true;
  const light = new DirectionalLight('sun', new Vector3(0, -1, 0), scene);
  const buildings = new BuildingViews(scene, new ShadowGenerator(128, light), world);
  const model = publication.manifest.assets.house.modelFile;
  const modelRequests: AbortSignal[] = [];
  let finishModel!: () => void;
  const gate = new Promise<void>((resolve) => (finishModel = resolve));
  const contexts: VerifiedResources[] = [];
  const resourcesFor = (source = publication) => {
    const resources = new VerifiedResources(source.manifest, 'http://world/', {
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname.slice(1);
        if (path === model) {
          modelRequests.push(init!.signal!);
          await gate;
        }
        return new Response(Uint8Array.from(source.payloads.get(path)!).buffer);
      },
    });
    contexts.push(resources);
    return resources;
  };
  const preparations: { signal?: AbortSignal; pending: Promise<() => void> }[] = [];
  const graphics: CellGraphics = {
    prepareCellAssets(manifest, ids, read, signal, trace) {
      const pending = buildings.prepareAssets(manifest, ids, read, signal, trace);
      preparations.push({ signal, pending });
      return pending;
    },
    prepareFarGroup: async () => ({ activate() {}, dispose() {} }),
    retainStatic(item, version) {
      if ('assetId' in item) buildings.add(item, version);
    },
    releaseStatic: (id) => buildings.remove(id),
  };
  const oldResources = resourcesFor();
  const history = new SessionHistory();
  const groups = new GroupGraphics(
    { manifest: publication.manifest, resources: oldResources },
    graphics,
    () => performance.now(),
    history,
  );
  return {
    world,
    publication,
    publish,
    buildings,
    graphics,
    groups,
    history,
    modelRequests,
    preparations,
    oldResources,
    resourcesFor,
    finishModel,
    async dispose() {
      groups.dispose();
      contexts.forEach((resources) => resources.dispose());
      finishModel();
      await Promise.allSettled(preparations.map(({ pending }) => pending));
      buildings.dispose();
      scene.dispose();
      engine.dispose();
    },
  };
}

function nearFixture() {
  const f = cityLodFixture();
  const [west, east] = f.world.buildings;
  f.world.buildings.push(
    { ...east, entityId: 'east-extra', position: { x: 25, y: 0, z: 10 } },
    { ...east, entityId: 'remote', position: { x: 220, y: 0, z: 220 } },
  );
  const original = f.publish();
  const groupOf = (id: string, publication = original) =>
    publication.manifest.graphics!.groups.find((g) => g.memberIds.includes(id))!;
  const contexts: VerifiedResources[] = [];
  const context = (publication: typeof original) => {
    const resources = new VerifiedResources(publication.manifest, 'http://world/', {
      fetch: async (url) =>
        new Response(
          publication.payloads.get(new URL(String(url)).pathname.slice(1))!.slice().buffer,
        ),
    });
    contexts.push(resources);
    return { manifest: publication.manifest, resources };
  };
  const live = new Map<string, { item: contracts.BuildingInstance; version: string }>();
  const far = new Set<string>();
  const hidden = new Set<string>();
  const pins = new Set<symbol>();
  const operations: string[] = [];
  const pixels = new Map<string, number>();
  const graphics: CellGraphics = {
    prepareCellAssets: async () => {
      const pin = Symbol();
      pins.add(pin);
      return () => {
        if (!pins.delete(pin)) throw new Error('double model release');
      };
    },
    projectGraphicsGroup: (_bounds, id) => ({
      pixels: pixels.get(id!) ?? 400,
      visible: true,
      nearPlane: false,
    }),
    prepareFarGroup: async (group) => ({
      activate() {
        operations.push('far-activate:' + group.groupId);
        far.add(group.version);
      },
      dispose() {
        operations.push('far-dispose:' + group.groupId);
        far.delete(group.version);
      },
    }),
    retainStatic(item, version, options) {
      if (!('assetId' in item) || live.has(item.entityId)) throw new Error('conflicting instance');
      operations.push('retain:' + item.entityId);
      live.set(item.entityId, { item, version });
      if (options?.hidden) hidden.add(item.entityId);
    },
    revealStatics(ids) {
      for (const id of ids) {
        if (!hidden.delete(id)) throw new Error('revealing an instance that is not staged');
      }
    },
    isStaticVisible(id) {
      return live.has(id) && !hidden.has(id);
    },
    releaseStatic(id) {
      if (!live.delete(id)) throw new Error('unowned instance');
      operations.push('release:' + id);
      hidden.delete(id);
    },
  };
  let now = 0;
  const history = new SessionHistory({ clock: () => now });
  const groups = new GroupGraphics(context(original), graphics, () => now, history);
  const plan = () => groups.plan(east.position, 1000);
  const prepare = async () => {
    plan();
    groups.schedule(10);
    await vi.waitFor(() => expect(groups.preparing).toBe(0));
  };
  return {
    west,
    east,
    world: f.world,
    publish: f.publish,
    groupOf,
    live,
    far,
    hidden,
    pins,
    operations,
    pixels,
    graphics,
    groups,
    history,
    frame(budget = 3, paused = false) {
      history.beginFrame(now, 16, true);
      try {
        groups.pump(now + budget, paused);
      } finally {
        history.endFrame('rendered', 0);
      }
    },
    prepare,
    advance: (ms: number) => (now += ms),
    stage: (publication: typeof original) =>
      groups.stage(context(publication), new AbortController().signal),
    dispose() {
      groups.dispose();
      for (const resources of contexts) resources.dispose();
    },
  };
}

describe('frame-budgeted near activation', () => {
  it('distinguishes uncovered pins from covered near work and measures far cover until the commit', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    f.pixels.set(east.groupId, 0);
    try {
      f.groups.setPlayers([f.east.position]);
      expect(f.groups.playerUsable).toBe(false);
      expect([...f.groups.playerBlockers(false)]).toContainEqual(
        expect.objectContaining({ id: east.groupId, usable: false }),
      );
      f.groups.setPlayers([]);
      await f.prepare();
      f.groups.pump(Infinity);
      f.groups.setPlayers([f.east.position]);
      await f.prepare();
      expect(f.groups.playerReady).toBe(false);
      expect(f.groups.playerUsable).toBe(true);
      expect([...f.groups.playerBlockers(false)]).toEqual([]);
      expect([...f.groups.playerNearPending()]).toEqual([east.groupId]);
      f.groups.trackNearCover(true);
      f.advance(18);
      f.frame();
      f.groups.trackNearCover(true);
      expect(f.groups.playerReady).toBe(true);
      expect(f.history.snapshot().transitions.records).toContainEqual(
        expect.objectContaining({
          name: 'area.near-cover',
          durationMs: 18,
          fields: expect.objectContaining({
            groupId: east.groupId,
            ended: 'near',
            requestedAgeMs: 0,
          }),
        }),
      );
    } finally {
      f.dispose();
    }
  });

  it('prioritizes the player gate and records the one operation that crosses the deadline', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    const retain = f.graphics.retainStatic;
    f.graphics.retainStatic = (item, version, options) => {
      retain(item, version, options);
      f.advance(10);
    };
    const residency = vi.fn();
    Object.assign(f.graphics, { recordGraphicsResidency: residency, residencyBytes: residency });
    try {
      await f.prepare();
      expect(residency).not.toHaveBeenCalled();
      f.frame();
      expect(f.operations).toEqual(['retain:west']);
      f.groups.setPlayers([f.east.position]);
      f.operations.length = 0;
      f.frame();
      expect(f.operations).toEqual(['retain:east']);
      expect(f.groups.playerReady).toBe(false);
      expect([...f.groups.playerBlockers()]).toContainEqual(
        expect.objectContaining({ id: east.groupId, stage: 'attaching' }),
      );
      expect(f.groups.diagnostics().find((g) => g.id === east.groupId)).toMatchObject({
        activating: { attached: 1, total: 2, cover: 'none', displayed: 1, gating: true },
      });
      const { frames, events } = f.history.snapshot();
      expect(frames.samples[1][frames.columns.indexOf('reconcileElapsedMs')]).toBe(10);
      expect(frames.samples[1][frames.columns.indexOf('reconcileGateElapsedMs')]).toBe(10);
      expect(events.records.at(-1)).toMatchObject({
        name: 'group.handoff',
        frameId: 2,
        fields: {
          groupId: east.groupId,
          stage: 'attach',
          gating: true,
          cover: 'none',
          pauseSync: false,
          reconcileMs: 10,
          retainOpMaxMs: 10,
          retainAsset1: 'house',
          budgetOverrunMs: 4,
          operationMaxMs: 10,
          remaining: 1,
        },
      });
      expect(residency).not.toHaveBeenCalled();
      f.frame();
      expect(f.operations).toEqual(['retain:east', 'retain:east-extra']);
      expect(f.groups.playerReady).toBe(false);
      f.frame();
      expect(f.groups.playerReady).toBe(true);
      expect(residency).not.toHaveBeenCalled();
      expect(f.groups.lastPlayerPreparationAt).toBe(0);
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.handoff',
          fields: expect.objectContaining({
            groupId: east.groupId,
            stage: 'commit',
            preparedToAttachMs: 10,
            attachMs: 20,
            slices: 2,
            handoffComplete: true,
          }),
        }),
      );
    } finally {
      f.dispose();
    }
  });

  it('uses the pause window for a player gate and keeps the ordinary budget for other groups', async () => {
    const f = nearFixture();
    const retain = f.graphics.retainStatic;
    f.graphics.retainStatic = (item, version, options) => {
      retain(item, version, options);
      f.advance(5);
    };
    try {
      f.groups.setPlayers([f.east.position]);
      await f.prepare();
      f.frame(3, true);
      expect(f.groups.playerReady).toBe(true);
      expect(f.operations).toEqual(['retain:east', 'retain:east-extra']);
      const { frames, events } = f.history.snapshot();
      expect(frames.samples[0][frames.columns.indexOf('reconcileElapsedMs')]).toBe(10);
      expect(frames.samples[0][frames.columns.indexOf('reconcilePauseSync')]).toBe(1);
      expect(events.records.at(-1)?.fields).toMatchObject({
        stage: 'commit',
        gating: true,
        pauseSync: true,
        retainOpMaxMs: 5,
        budgetOverrunMs: 0,
        remaining: 0,
      });
      f.frame(3, true);
      expect(f.operations).toHaveLength(3);
      expect(f.history.snapshot().events.records.at(-1)?.fields).toMatchObject({
        stage: 'attach',
        gating: false,
        pauseSync: false,
        budgetOverrunMs: 2,
      });
    } finally {
      f.dispose();
    }
    expect(f.live.size).toBe(0);
    expect(f.pins.size).toBe(0);
  });

  it.each([
    { paused: false, attached: 2, totalMs: 10, overrunMs: 4 },
    { paused: true, attached: 3, totalMs: 15, overrunMs: 3 },
  ])(
    'shares one gate deadline across groups with paused=$paused',
    async ({ paused, attached, totalMs, overrunMs }) => {
      const f = nearFixture();
      const retain = f.graphics.retainStatic;
      f.graphics.retainStatic = (item, version, options) => {
        retain(item, version, options);
        f.advance(5);
      };
      try {
        f.groups.setPlayers(f.world.buildings.map((item) => item.position));
        await f.prepare();
        f.frame(3, paused);
        expect(f.operations).toHaveLength(attached);
        expect(f.groups.playerReady).toBe(false);
        const { frames, events } = f.history.snapshot();
        expect(frames.samples[0][frames.columns.indexOf('reconcileGateElapsedMs')]).toBe(totalMs);
        const gateSlices = events.records.filter(
          (event) => event.name === 'group.handoff' && event.fields.gating,
        );
        expect(new Set(gateSlices.map((event) => event.fields.groupId)).size).toBeGreaterThan(1);
        expect(gateSlices.filter((event) => Number(event.fields.budgetOverrunMs) > 0)).toEqual([
          expect.objectContaining({
            fields: expect.objectContaining({
              pauseSync: paused,
              operationMaxMs: 5,
              budgetOverrunMs: overrunMs,
            }),
          }),
        ]);
        f.frame(3, paused);
        expect(f.operations).toHaveLength(4);
        f.frame(3, paused);
        expect(f.groups.playerReady).toBe(true);
      } finally {
        f.dispose();
      }
    },
  );

  it('cancels a partially attached near group without exposing it or dropping far', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    const retain = f.graphics.retainStatic;
    f.pixels.set(east.groupId, 0);
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      const committed = new Map(f.live);
      const pins = new Set(f.pins);
      f.graphics.retainStatic = (item, version, options) => {
        retain(item, version, options);
        f.advance(3);
      };
      f.pixels.set(east.groupId, 400);
      await f.prepare();
      f.frame();
      expect(f.hidden).toEqual(new Set(['east']));
      expect(f.far).toEqual(new Set([east.version]));
      expect(f.groups.diagnostics().find((g) => g.id === east.groupId)).toMatchObject({
        current: 'far',
        farActive: true,
        activating: { attached: 1, displayed: 0, cover: 'far' },
      });
      f.pixels.set(east.groupId, 0);
      await f.prepare();
      expect(f.hidden.size).toBe(1);
      f.frame();
      expect(f.live).toEqual(committed);
      expect(f.pins).toEqual(pins);
      expect(f.hidden.size).toBe(0);
      expect(f.far).toEqual(new Set([east.version]));
      expect(f.groups.ready).toBe(true);
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.handoff',
          fields: expect.objectContaining({
            stage: 'rollback',
            rollbackReason: 'level-changed',
            handoffComplete: true,
          }),
        }),
      );
    } finally {
      f.dispose();
    }
  });

  it('rolls back a partial attachment before adopting a staged publication', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    const retain = f.graphics.retainStatic;
    f.pixels.set(east.groupId, 0);
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      f.graphics.retainStatic = (item, version, options) => {
        retain(item, version, options);
        f.advance(3);
      };
      f.pixels.set(east.groupId, 400);
      await f.prepare();
      f.frame();
      expect(f.hidden).toEqual(new Set(['east']));
      f.east.position.x += 1;
      const next = f.publish();
      await f.stage(next);
      expect(f.groups.canAdopt).toBe(false);
      expect(() => f.groups.adopt()).toThrow('rollback must finish');
      expect(f.far).toEqual(new Set([east.version]));
      f.frame();
      expect(f.hidden.size).toBe(0);
      expect(f.live.has('east')).toBe(false);
      expect(f.groups.canAdopt).toBe(true);
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.handoff',
          fields: expect.objectContaining({ stage: 'rollback', rollbackReason: 'publication' }),
        }),
      );
      expect(f.far).toEqual(new Set([east.version]));
      f.groups.adopt();
      expect(f.live.get('east')?.item.position).toEqual(f.east.position);
      expect(f.far.size).toBe(0);
    } finally {
      f.dispose();
    }
    expect(f.pins.size).toBe(0);
  });
});

describe('near reconcile', () => {
  it('only reads the previous and next members of the group being activated or released', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    const remote = f.groupOf('remote');
    f.pixels.set(east.groupId, 0);
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      expect([...f.live.keys()].sort()).toEqual(['remote', 'west']);

      f.pixels.set(east.groupId, 400);
      await f.prepare();
      f.operations.length = 0;
      const signatures = vi.spyOn(contracts, 'canonicalJson');
      try {
        f.groups.pump(Infinity);
        expect(
          signatures.mock.calls
            .map(([item]) => (item as contracts.BuildingInstance).entityId)
            .sort(),
        ).toEqual(['east', 'east-extra']);
        expect(f.operations.filter((event) => event.startsWith('retain:')).sort()).toEqual([
          'retain:east',
          'retain:east-extra',
        ]);
        expect(f.history.snapshot().events.records.at(-1)).toMatchObject({
          name: 'group.handoff',
          fields: {
            groupId: east.groupId,
            nearMembers: 2,
            nearPrevious: 0,
            nearResident: 4,
            retained: 2,
            released: 0,
          },
        });

        signatures.mockClear();
        f.groups.plan(f.west.position, 0);
        f.advance(5000);
        f.operations.length = 0;
        f.groups.pump(Infinity);
        expect(signatures).not.toHaveBeenCalled();
        expect(f.operations).toEqual(['release:remote']);
        expect(f.history.snapshot().events.records.at(-1)).toMatchObject({
          name: 'group.handoff',
          fields: {
            groupId: remote.groupId,
            nearMembers: 0,
            nearPrevious: 1,
            nearResident: 3,
            released: 1,
            retained: 0,
          },
        });
      } finally {
        signatures.mockRestore();
      }
    } finally {
      f.dispose();
    }
    expect(f.pins.size).toBe(0);
    expect(f.live.size).toBe(0);
  });

  it('transfers equal definitions to their new owners without touching the scene', async () => {
    const f = nearFixture();
    try {
      await f.prepare();
      f.groups.pump(Infinity);

      f.world.bounds.min.x -= 125;
      const next = f.publish(contracts.createWorldGrid(f.world.bounds, 125));
      const east = f.groupOf('east', next);
      expect(east.groupId).not.toBe(f.groupOf('east').groupId);
      await f.stage(next);
      f.operations.length = 0;
      f.groups.adopt();
      expect(f.operations).toEqual([]);
      expect(f.history.snapshot().events.records.at(-1)).toMatchObject({
        name: 'group.adopt',
        fields: { nearResident: 4, transferred: 4, released: 0, retained: 0 },
      });

      f.pixels.set(east.groupId, 0);
      await f.prepare();
      f.groups.pump(Infinity);
      expect(f.operations.slice(1).sort()).toEqual(['release:east', 'release:east-extra']);
      expect([...f.live.keys()].sort()).toEqual(['remote', 'west']);
      expect(f.far).toEqual(new Set([east.version]));
    } finally {
      f.dispose();
    }
    expect(f.pins.size).toBe(0);
    expect(f.live.size).toBe(0);
    expect(f.far.size).toBe(0);
  });

  it('releases a changed definition before retaining it under its new owner', async () => {
    const f = nearFixture();
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      f.east.position = { ...f.west.position, z: f.west.position.z + 15 };
      const next = f.publish();
      expect(f.groupOf('east', next).groupId).toBe(f.groupOf('west').groupId);
      await f.stage(next);
      f.operations.length = 0;
      f.groups.adopt();
      expect(f.operations).toEqual(['release:east', 'retain:east']);
      expect(f.live.get('east')?.item.position).toEqual(f.east.position);
      expect(f.history.snapshot().events.records.at(-1)).toMatchObject({
        name: 'group.adopt',
        fields: { count: 2, nearMembers: 3, nearPrevious: 3, nearResident: 4 },
      });
    } finally {
      f.dispose();
    }
    expect(f.pins.size).toBe(0);
  });

  it('keeps far active through all near attaches and rolls back a partially attached near group', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    f.pixels.set(east.groupId, 0);
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      const previous = new Map(f.live);
      const previousPins = new Set(f.pins);
      f.pixels.set(east.groupId, 400);
      await f.prepare();
      const retain = f.graphics.retainStatic;
      let attempts = 0;
      f.graphics.retainStatic = (item, version, options) => {
        expect(f.far.has(east.version)).toBe(true);
        expect(f.groups.diagnostics().find((g) => g.id === east.groupId)?.current).toBe('far');
        if (++attempts === 2) throw new Error('second attach failed');
        retain(item, version, options);
        if (attempts === 1) f.advance(3);
      };
      f.frame();
      expect(f.hidden.size).toBe(1);
      f.frame();
      expect(f.groups.problem).toContain('second attach failed');
      expect(f.groups.diagnostics().find((g) => g.id === east.groupId)).toMatchObject({
        farActive: true,
        activating: { rollback: true, displayed: 0 },
      });
      f.groups.setPlayers([f.east.position]);
      expect(f.groups.playerUsable).toBe(true);
      expect(f.groups.playerProblem).toBeUndefined();
      expect(f.groups.playerNearProblem).toContain('second attach failed');
      f.frame();
      expect(f.live).toEqual(previous);
      expect(f.pins).toEqual(previousPins);
      expect(f.hidden.size).toBe(0);
      expect(f.far).toEqual(new Set([east.version]));
      expect(f.groups.diagnostics().find((g) => g.id === east.groupId)?.current).toBe('far');

      f.groups.retry();
      await f.prepare();
      f.operations.length = 0;
      f.groups.pump(Infinity);
      expect(f.operations.slice(0, 2).sort()).toEqual(['retain:east', 'retain:east-extra']);
      expect(f.operations.at(-1)).toBe('far-dispose:' + east.groupId);
      expect(f.far.size).toBe(0);
      expect(f.groups.ready).toBe(true);
      expect(f.groups.diagnostics().find((g) => g.id === east.groupId)?.nearInstances).toBe(2);
    } finally {
      f.dispose();
    }
  });

  it('restores released near members if a near to far handoff fails', async () => {
    const f = nearFixture();
    const east = f.groupOf('east');
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      const previous = new Map(f.live);
      const previousPins = new Set(f.pins);
      f.pixels.set(east.groupId, 0);
      await f.prepare();
      const release = f.graphics.releaseStatic;
      let attempts = 0;
      f.graphics.releaseStatic = (id) => {
        if (++attempts <= 2) expect(f.far.has(east.version)).toBe(true);
        if (attempts === 2) throw new Error('second detach failed');
        release(id);
      };
      expect(() => f.groups.pump(Infinity)).toThrow('second detach failed');
      expect(f.groups.problem).toContain('second detach failed');
      expect(f.live).toEqual(previous);
      expect(f.pins).toEqual(previousPins);
      expect(f.far.size).toBe(0);
      expect(f.groups.diagnostics().find((g) => g.id === east.groupId)).toMatchObject({
        current: 'near',
        nearInstances: 2,
      });
    } finally {
      f.dispose();
    }
  });

  it('rolls back a partial adoption and releases only the staged views', async () => {
    const f = nearFixture();
    const west = f.groupOf('west');
    f.pixels.set(west.groupId, 0);
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      const previous = new Map(f.live);
      const previousPins = new Set(f.pins);
      const previousGroups = f.groups.diagnostics();
      f.west.position.x -= 1;
      f.east.position.x += 1;
      const extra = f.world.buildings.find((item) => item.entityId === 'east-extra')!;
      extra.position.x += 1;
      const next = f.publish();
      const newWest = f.groupOf('west', next);
      expect(newWest.version).not.toBe(west.version);
      await f.stage(next);
      const retain = f.graphics.retainStatic;
      let replacements = 0;
      f.graphics.retainStatic = (item, version, options) => {
        const old = previous.get(item.entityId)?.item;
        if (old && old.position.x !== item.position.x && ++replacements === 2) {
          expect(f.far).toEqual(new Set([west.version, newWest.version]));
          throw new Error('replacing near member failed');
        }
        retain(item, version, options);
      };
      expect(() => f.groups.adopt()).toThrow('replacing near member failed');
      expect(replacements).toBe(2);
      expect(f.groups.diagnostics()).toEqual(previousGroups);
      expect(f.live).toEqual(previous);
      expect(f.pins).toEqual(previousPins);
      expect(f.far).toEqual(new Set([west.version]));

      f.graphics.retainStatic = retain;
      await f.stage(next);
      f.groups.adopt();
      expect(f.live.get('east')?.item.position).toEqual(f.east.position);
      expect(f.far).toEqual(new Set([newWest.version]));
    } finally {
      f.dispose();
    }
    expect(f.pins.size).toBe(0);
    expect(f.live.size).toBe(0);
    expect(f.far.size).toBe(0);
  });

  it('keeps residency queries outside far activation and publication adoption', async () => {
    const f = nearFixture();
    const west = f.groupOf('west');
    const residency = vi.fn();
    Object.assign(f.graphics, { recordGraphicsResidency: residency, residencyBytes: residency });
    f.pixels.set(west.groupId, 0);
    try {
      await f.prepare();
      f.groups.pump(Infinity);
      expect(f.far.has(west.version)).toBe(true);
      f.west.position.x -= 1;
      const next = f.publish();
      await f.stage(next);
      f.groups.adopt();
      expect(f.far.has(f.groupOf('west', next).version)).toBe(true);
      expect(residency).not.toHaveBeenCalled();
    } finally {
      f.dispose();
    }
  });
});

describe('group streaming lifecycle', () => {
  it('cancels the first near group while a player pin keeps the same model download', async () => {
    const f = sharedModelFixture();
    const [west, east] = f.world.buildings;
    const westGroup = f.publication.manifest.graphics!.groups.find((g) =>
      g.memberIds.includes(west.entityId),
    )!;
    let westPixels = 400;
    f.graphics.projectGraphicsGroup = (_bounds, id) => ({
      pixels: id === westGroup.groupId ? westPixels : 400,
      visible: true,
      nearPlane: false,
    });
    f.groups.plan(west.position, 1000);
    try {
      f.groups.schedule(1);
      await vi.waitFor(() => expect(f.modelRequests).toHaveLength(1));
      f.groups.setPlayers([east.position]);
      f.groups.plan(west.position, 1000);
      f.groups.schedule(1);
      await vi.waitFor(() => expect(f.preparations).toHaveLength(2));
      westPixels = 0;
      f.groups.plan(west.position, 1000);
      expect(f.preparations[0].signal!.aborted).toBe(true);
      expect(f.preparations[1].signal!.aborted).toBe(false);
      expect(f.modelRequests[0].aborted).toBe(false);
      // The cancelled group releases its preparation slot while the download is still held.
      await vi.waitFor(() => expect(f.groups.preparing).toBe(1));

      f.finishModel();
      await vi.waitFor(() => {
        f.groups.pump(Infinity);
        expect(f.groups.playerReady).toBe(true);
      });
      expect(f.groups.playerProblem).toBeUndefined();
      expect(f.groups.problem).toBeUndefined();
      expect(f.buildings.hasMembers([east.entityId])).toBe(true);
      expect(f.modelRequests).toHaveLength(1);
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.prepare',
          fields: expect.objectContaining({
            groupId: westGroup.groupId,
            code: 'ABORTED',
            abortReason: 'level-changed',
            levelCause: 'pixels-demote',
          }),
        }),
      );
      expect(
        f.history
          .snapshot()
          .events.records.some(
            ({ name, fields }) =>
              name === 'group.prepare' && fields.tier === 'gate' && Number(fields.sharedWaitMs) > 0,
          ),
      ).toBe(true);
      f.groups.dispose();
      expect(f.buildings.aggregateDiagnostics().assets).toBe(0);
    } finally {
      await f.dispose();
    }
  });

  it('keeps a shared model through stage cancellation and adoption of the next publication', async () => {
    const f = sharedModelFixture();
    const east = f.world.buildings[1];
    east.position.x += 1;
    const next = f.publish();
    expect(next.manifest.mapVersion).not.toBe(f.publication.manifest.mapVersion);
    const stagedResources = f.resourcesFor(next);
    f.groups.setPlayers([east.position]);
    f.groups.plan(east.position, 1000);
    try {
      const stage = f.groups.stage(
        { manifest: next.manifest, resources: stagedResources },
        new AbortController().signal,
      );
      void stage.catch(() => {});
      await vi.waitFor(() => expect(f.modelRequests).toHaveLength(1));
      // An independent live owner acquires the model after the staged group started it.
      const live = f.graphics.prepareCellAssets(f.publication.manifest, ['house'], (path, signal) =>
        f.oldResources.read(path, signal),
      );
      void live.catch(() => {});
      f.groups.cancelStage();
      await expect(stage).rejects.toMatchObject({ name: 'AbortError' });
      expect(f.history.snapshot().events.records).toContainEqual(
        expect.objectContaining({
          name: 'group.prepare',
          fields: expect.objectContaining({
            publication: true,
            abortReason: 'publication-cancelled',
          }),
        }),
      );
      expect(f.modelRequests[0].aborted).toBe(false);
      f.finishModel();
      const releaseLive = await live;
      stagedResources.dispose();

      await f.groups.stage(
        { manifest: next.manifest, resources: f.resourcesFor(next) },
        new AbortController().signal,
      );
      f.groups.adopt();
      releaseLive();
      expect(f.groups.playerReady).toBe(true);
      expect(f.groups.problem).toBeUndefined();
      expect(f.buildings.hasMembers([east.entityId])).toBe(true);
      expect(f.buildings.aggregateDiagnostics().assets).toBe(1);
      expect(f.modelRequests).toHaveLength(1);
      f.groups.dispose();
      expect(f.buildings.aggregateDiagnostics().assets).toBe(0);
    } finally {
      await f.dispose();
    }
  });

  it('connects far protected graphics without draining unrelated background physics first', async () => {
    const f = fixture(1000, undefined, 100);
    f.clockTax(0.2);
    f.stream.setArea({ x: 10, y: 0, z: 10 });
    for (let i = 0; i < 1000 && !f.live.has('edge'); i++) {
      f.stream.pump(2);
      await tick();
    }
    expect(f.live.has('edge')).toBe(true);
    expect(f.physical.size).toBeLessThan(f.world.buildings.length);
    f.stream.dispose();
  });
  it('activates prepared far groups despite expensive steady cell bookkeeping in a small frame budget', async () => {
    const f = fixture();
    f.clockTax(0.2);
    for (let n = 0; n < 1000 && !f.stream.backgroundReady; n++) {
      f.stream.pump(2);
      await tick();
    }
    expect(f.stream.backgroundReady).toBe(true);
    expect(f.far.size).toBe(2);
    f.stream.dispose();
  });
  it('selects far before HTTP and releases detailed instances and pins over ten cycles', async () => {
    const f = fixture();
    await ready(f.stream);
    expect(f.far.size).toBe(2);
    expect(f.live.size).toBe(0);
    expect(f.reads.some((p) => p.startsWith('assets/'))).toBe(false);
    expect(f.pins).toBe(0);
    expect(f.physical.size).toBe(0);
    for (let n = 0; n < 10; n++) {
      f.zoom(400);
      await ready(f.stream);
      expect([...f.live].sort()).toEqual(['east', 'west']);
      expect(f.pins).toBe(2);
      expect(f.far.size).toBe(0);
      f.zoom(100);
      await ready(f.stream);
      expect(f.live.size).toBe(0);
      expect(f.pins).toBe(0);
      expect(f.far.size).toBe(2);
    }
    f.stream.dispose();
    expect(f.far.size).toBe(0);
    expect(f.pins).toBe(0);
  });
  it('loads the camera border group even beyond the former circular preload edge', async () => {
    const f = fixture(125, 260, 0, cameraArea(260, 10));
    await ready(f.stream);
    expect(f.stream.diagnostics().groups.find((g) => g.id === 'group-4_2')?.current).toBe('far');
    f.stream.dispose();
  });
  it('does not let a stalled far neighbour block critical physics or player near readiness, and disposes late results', async () => {
    const f = fixture();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    f.holdFar(() => hold);
    for (let i = 0; i < 30; i++) {
      f.stream.pump(100);
      await tick();
    }
    f.stream.setArea({ x: 0, y: 0, z: 0 });
    for (let i = 0; i < 300 && !f.stream.criticalReady; i++) {
      f.stream.pump(100);
      await tick();
    }
    expect(f.stream.criticalReady).toBe(true);
    expect(f.physical.size).toBe(2);
    expect(f.live.has('east')).toBe(true);
    expect(f.stream.backgroundReady).toBe(false);
    f.stream.dispose();
    release();
    for (let i = 0; i < 10; i++) await tick();
    expect(f.far.size).toBe(0);
    expect(f.lateDisposals).toBeGreaterThan(0);
    expect(f.pins).toBe(0);
  });
  it('retains the old far view on a failed near replacement, retries explicitly and avoids a request storm', async () => {
    const f = fixture();
    await ready(f.stream);
    const original = f.graphics.prepareCellAssets;
    let attempts = 0;
    f.graphics.prepareCellAssets = async () => {
      attempts++;
      throw new Error('Model failure');
    };
    f.zoom(400);
    for (let i = 0; i < 100; i++) {
      f.stream.pump(100);
      await tick();
    }
    expect(f.stream.backgroundProblem).toContain('Model failure');
    expect(attempts).toBe(2);
    expect(f.far.size).toBe(2);
    expect(f.live.size).toBe(0);
    f.graphics.prepareCellAssets = original;
    f.stream.retry();
    await ready(f.stream);
    expect(f.live.size).toBe(2);
    f.stream.dispose();
  });
  it('rejects corrupt cold far bytes and recovers with the same bounded resource cache', async () => {
    const f = fixture();
    f.corrupt(true);
    const deadline = performance.now() + 3000;
    while (!f.stream.backgroundProblem && performance.now() < deadline) {
      f.stream.pump(100);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(f.stream.backgroundProblem).toContain('SHA-256');
    expect(f.far.size).toBe(0);
    expect(f.reads.some((p) => p.startsWith('assets/'))).toBe(false);
    f.corrupt(false);
    f.stream.retry();
    await ready(f.stream);
    expect(f.far.size).toBe(2);
    f.stream.dispose();
  });
  it('records the projection decision including CSS-pixel hysteresis and offscreen far', () => {
    const projection = { pixels: 280, visible: true, nearPlane: false };
    expect(graphicsLevel(projection, 'near')).toEqual({ level: 'near', cause: 'pixels-hold' });
    expect(graphicsLevel(projection, 'far')).toEqual({ level: 'far', cause: 'pixels-hold' });
    expect(graphicsLevel({ ...projection, visible: false }, 'near')).toEqual({
      level: 'far',
      cause: 'invisible',
    });
    expect(graphicsLevel({ ...projection, nearPlane: true })).toEqual({
      level: 'near',
      cause: 'near-plane',
    });
    expect(graphicsLevel({ ...projection, pixels: 321 })).toEqual({
      level: 'near',
      cause: 'pixels-promote',
    });
    expect(graphicsLevel({ ...projection, pixels: 239 }, 'near')).toEqual({
      level: 'far',
      cause: 'pixels-demote',
    });
  });
  it('prepares a newly occupied owner before adoption and transfers unchanged near instances', async () => {
    const f = fixture();
    const publicationEvents: string[] = [];
    f.graphics.setGraphicsManifest = (m) => publicationEvents.push('manifest:' + m.mapVersion);
    const retain = f.graphics.retainStatic;
    f.graphics.retainStatic = (instance, version) => {
      publicationEvents.push('retain:' + instance.entityId);
      retain(instance, version);
    };
    f.zoom(400);
    await ready(f.stream);
    f.world.buildings.push({
      ...f.world.buildings[1],
      entityId: 'new',
      position: { x: 140, y: 0, z: 140 },
    });
    const next = f.publish();
    const resources = new VerifiedResources(next.manifest, 'http://next/', {
      fetch: async (url) =>
        new Response(next.payloads.get(new URL(String(url)).pathname.slice(1))!.slice().buffer),
    });
    const transition = f.stream.transition(next.manifest, resources);
    await ready(f.stream);
    await transition;
    expect(publicationEvents.indexOf('manifest:' + next.manifest.mapVersion)).toBeLessThan(
      publicationEvents.indexOf('retain:new'),
    );
    expect([...f.live].sort()).toEqual(['east', 'new', 'west']);
    expect(f.pins).toBe(3);
    f.stream.dispose();
    expect(f.pins).toBe(0);
  });
  it('keeps the editor pin when a serialized publication replaces bounds objects', async () => {
    const f = fixture();
    const groups = f.publication.manifest.graphics!.groups;
    const ids = new WeakMap(groups.map((g) => [g.bounds, g.groupId]));
    const selected = groups.find((g) => g.memberIds.includes('east'))!.groupId;
    f.graphics.projectGraphicsGroup = (bounds, id) => ({
      pixels: 0,
      visible: true,
      nearPlane: false,
      pinned: (id ?? ids.get(bounds)) === selected,
    });
    await ready(f.stream);
    expect([...f.live]).toEqual(['east']);
    f.world.buildings = f.world.buildings.filter((i) => i.entityId !== 'west');
    const next = f.publish(),
      manifest = structuredClone(next.manifest);
    const resources = new VerifiedResources(manifest, 'http://next/', {
      fetch: async (url) =>
        new Response(next.payloads.get(new URL(String(url)).pathname.slice(1))!.slice().buffer),
    });
    const changed = f.stream.transition(manifest, resources);
    await ready(f.stream);
    await changed;
    expect([...f.live]).toEqual(['east']);
    expect(f.pins).toBe(1);
    f.stream.dispose();
  });
  it('keeps the coherent old publication until changed far geometry has prepared', async () => {
    const f = fixture();
    await ready(f.stream);
    f.world.buildings.shift();
    const next = f.publish();
    const resources = new VerifiedResources(next.manifest, 'http://next/', {
      fetch: async (url) =>
        new Response(next.payloads.get(new URL(String(url)).pathname.slice(1))!.slice().buffer),
    });
    const changed = f.stream.transition(next.manifest, resources);
    expect(f.stream.manifest).toBe(f.publication.manifest);
    await ready(f.stream);
    await changed;
    expect(f.stream.manifest).toBe(next.manifest);
    expect(f.far.size).toBe(1);
    expect(f.live.size).toBe(0);
    f.stream.dispose();
  });
});

describe('camera visibility streaming', () => {
  it('does not turn a queued cold group into a retention request when the camera narrows before preparation', async () => {
    const camera: CameraArea = { minX: -140, maxX: 20, minZ: -40, maxZ: 20 },
      f = fixture(1000, undefined, 0, camera),
      west = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('west'))!,
      east = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('east'))!;
    try {
      // The first plan queued both groups, but no pump has begun their preparation.
      Object.assign(camera, cameraArea(10, 10));
      expect(inCameraArea(camera, west.bounds, 125)).toBe(false);
      expect(inCameraArea(camera, west.bounds, 250)).toBe(true);
      f.replan();
      await ready(f.stream);
      expect(f.far).toEqual(new Set([east.version]));
      expect(
        f.stream.diagnostics().groups.find((g) => g.id === west.groupId)?.wanted,
      ).toBeUndefined();
      for (const resource of west.far.resources) {
        expect(f.reads).not.toContain(resource.modelFile);
        expect(f.reads).not.toContain(resource.partsFile);
      }
    } finally {
      f.stream.dispose();
    }
  });

  it('includes the complete bounds at the exact 125 metre load and 250 metre retention edges', async () => {
    const camera = cameraArea(1000, 1000),
      f = fixture(1000, undefined, 0, camera),
      east = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('east'))!;
    try {
      Object.assign(camera, {
        minX: east.bounds.max.x + 125,
        maxX: east.bounds.max.x + 129,
        minZ: east.bounds.min.z,
        maxZ: east.bounds.max.z,
      });
      f.replan();
      await ready(f.stream);
      expect(f.far).toEqual(new Set([east.version]));
      camera.minX = east.bounds.max.x + 250;
      camera.maxX = camera.minX + 4;
      f.replan();
      f.advance(6000);
      await ready(f.stream);
      expect(f.far.has(east.version)).toBe(true);
      camera.minX += 0.001;
      camera.maxX += 0.001;
      f.replan();
      f.advance(5000);
      await ready(f.stream);
      expect(f.far.size).toBe(0);
    } finally {
      f.stream.dispose();
    }
  });

  it('loads only the 125 metre camera area without waiting for an unseen coverage neighbour', async () => {
    const camera = cameraArea(10, 10),
      f = fixture(1000, undefined, 0, camera),
      groups = f.publication.manifest.graphics!.groups,
      east = groups.find((g) => g.memberIds.includes('east'))!,
      west = groups.find((g) => g.memberIds.includes('west'))!;
    try {
      await ready(f.stream);
      expect(f.far).toEqual(new Set([east.version]));
      expect(inCameraArea(camera, west.bounds, 125)).toBe(false);
      expect(inCameraArea(camera, west.bounds, 250)).toBe(true);
      expect(
        west.coverageCellIds.some((id) => f.stream.diagnostics().graphicsRequired.includes(id)),
      ).toBe(true);
      for (const resource of west.far.resources) {
        expect(f.reads).not.toContain(resource.modelFile);
        expect(f.reads).not.toContain(resource.partsFile);
      }
      expect(f.stream.graphicsReadyRadius({ x: 0, y: 0, z: 0 }, 1000)).toBe(1000);
      expect(f.stream.backgroundReady).toBe(true);
    } finally {
      f.stream.dispose();
    }
  });

  it('retains loaded groups inside 250 metres and gives a full new five seconds after a cancelled release', async () => {
    const camera = cameraArea(-127, -30),
      f = fixture(1000, undefined, 0, camera),
      west = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('west'))!,
      east = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('east'))!;
    try {
      await ready(f.stream);
      expect(f.far).toEqual(new Set([west.version]));
      Object.assign(camera, cameraArea(10, 10));
      f.replan();
      await ready(f.stream);
      expect(f.far).toEqual(new Set([west.version, east.version]));
      f.advance(6000);
      await ready(f.stream);
      expect(f.far.has(west.version)).toBe(true);

      Object.assign(camera, cameraArea(200, 10));
      f.replan();
      f.advance(4000);
      await ready(f.stream);
      expect(f.far.has(west.version)).toBe(true);
      Object.assign(camera, cameraArea(10, 10));
      f.replan();
      f.advance(6000);
      await ready(f.stream);
      expect(f.far.has(west.version)).toBe(true);

      Object.assign(camera, cameraArea(200, 10));
      f.replan();
      f.advance(4999);
      await ready(f.stream);
      expect(f.far.has(west.version)).toBe(true);
      f.advance(1);
      await ready(f.stream);
      expect(f.far).toEqual(new Set([east.version]));

      const oldReads = f.reads.length;
      Object.assign(camera, cameraArea(10, 10));
      f.replan();
      await ready(f.stream);
      expect(f.far).toEqual(new Set([east.version]));
      expect(
        f.reads
          .slice(oldReads)
          .some((path) => west.far.resources.some((r) => r.modelFile === path)),
      ).toBe(false);
    } finally {
      f.stream.dispose();
    }
  });

  it('keeps player and editor near pins beyond the camera area while preserving critical physics', async () => {
    const camera = cameraArea(1000, 1000),
      f = fixture(1000, undefined, 0, camera),
      east = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('east'))!;
    try {
      f.stream.setArea({ x: -127, y: 0, z: -30 });
      await ready(f.stream);
      expect(f.stream.criticalReady).toBe(true);
      expect(f.live).toEqual(new Set(['west']));
      expect(f.physical).toEqual(new Set(['east', 'west']));

      f.editorPins.add(east.groupId);
      f.replan();
      await ready(f.stream);
      expect(f.live).toEqual(new Set(['east', 'west']));
      f.editorPins.delete(east.groupId);
      f.replan();
      f.advance(5000);
      await ready(f.stream);
      expect(f.live).toEqual(new Set(['west']));
      expect(f.pins).toBe(1);
      expect(f.stream.criticalReady).toBe(true);
    } finally {
      f.stream.dispose();
    }
  });

  it('uses the same camera plan when staging changed offscreen groups in a new publication', async () => {
    const camera = cameraArea(10, 10),
      f = fixture(1000, undefined, 0, camera);
    try {
      await ready(f.stream);
      f.world.buildings[0].position.x -= 1;
      const next = f.publish(),
        west = next.manifest.graphics!.groups.find((g) => g.memberIds.includes('west'))!,
        east = next.manifest.graphics!.groups.find((g) => g.memberIds.includes('east'))!,
        nextReads: string[] = [];
      const resources = new VerifiedResources(next.manifest, 'http://next/', {
        fetch: async (url) => {
          const path = new URL(String(url)).pathname.slice(1);
          nextReads.push(path);
          return new Response(next.payloads.get(path)!.slice().buffer);
        },
      });
      const changed = f.stream.transition(next.manifest, resources);
      await ready(f.stream);
      await changed;
      expect(f.far).toEqual(new Set([east.version]));
      for (const resource of west.far.resources) {
        expect(nextReads).not.toContain(resource.modelFile);
        expect(nextReads).not.toContain(resource.partsFile);
      }
      expect(f.stream.backgroundReady).toBe(true);
      expect(f.stream.graphicsReadyRadius({ x: 0, y: 0, z: 0 }, 1000)).toBe(1000);
    } finally {
      f.stream.dispose();
    }
  });

  it('keeps the remaining release delay across an unchanged group publication transfer', async () => {
    const camera = cameraArea(-127, -30),
      f = fixture(1000, undefined, 0, camera),
      west = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('west'))!;
    try {
      await ready(f.stream);
      Object.assign(camera, cameraArea(200, 10));
      f.replan();
      f.advance(4000);
      f.world.buildings[1].position.x += 1;
      const next = f.publish(),
        resources = new VerifiedResources(next.manifest, 'http://next/', {
          fetch: async (url) =>
            new Response(next.payloads.get(new URL(String(url)).pathname.slice(1))!.slice().buffer),
        });
      const changed = f.stream.transition(next.manifest, resources);
      await ready(f.stream);
      await changed;
      expect(f.far.has(west.version)).toBe(true);
      f.advance(999);
      await ready(f.stream);
      expect(f.far.has(west.version)).toBe(true);
      f.advance(1);
      await ready(f.stream);
      expect(f.far.has(west.version)).toBe(false);
    } finally {
      f.stream.dispose();
    }
  });

  it('drops a changed group at publication adoption without loading its offscreen replacement during release grace', async () => {
    const camera = cameraArea(-127, -30),
      f = fixture(1000, undefined, 0, camera),
      oldWest = f.publication.manifest.graphics!.groups.find((g) => g.memberIds.includes('west'))!;
    try {
      await ready(f.stream);
      expect(f.far).toEqual(new Set([oldWest.version]));
      Object.assign(camera, cameraArea(200, 10));
      f.replan();
      f.advance(1000);
      f.world.buildings[0].position.x -= 1;
      const next = f.publish(),
        west = next.manifest.graphics!.groups.find((g) => g.memberIds.includes('west'))!,
        blocked = new Set(west.far.resources.flatMap((r) => [r.modelFile, r.partsFile])),
        nextReads: string[] = [];
      expect(west.version).not.toBe(oldWest.version);
      const resources = new VerifiedResources(next.manifest, 'http://next/', {
        fetch: async (url) => {
          const path = new URL(String(url)).pathname.slice(1);
          nextReads.push(path);
          if (blocked.has(path)) throw new Error('Offscreen replacement must not load');
          return new Response(next.payloads.get(path)!.slice().buffer);
        },
      });
      const changed = f.stream.transition(next.manifest, resources);
      expect(f.stream.manifest).toBe(f.publication.manifest);
      expect(f.far).toEqual(new Set([oldWest.version]));
      await ready(f.stream);
      await changed;
      expect(f.stream.manifest).toBe(next.manifest);
      expect(f.far.size).toBe(0);
      expect(nextReads.some((path) => blocked.has(path))).toBe(false);
      expect(f.stream.diagnostics().groups.some((g) => g.id === west.groupId)).toBe(false);
      expect(f.stream.backgroundReady).toBe(true);
    } finally {
      f.stream.dispose();
    }
  });

  it('disposes a late far preparation after its group leaves the camera area', async () => {
    const camera = cameraArea(-127, -30),
      f = fixture(1000, undefined, 0, camera);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let preparing = false;
    f.holdFar(() => {
      preparing = true;
      return held;
    });
    try {
      await vi.waitFor(
        () => {
          f.stream.pump(100);
          expect(preparing).toBe(true);
        },
        { timeout: 5000, interval: 5 },
      );
      expect(f.reads.some((path) => path.startsWith('hlod/'))).toBe(true);
      Object.assign(camera, cameraArea(1000, 1000));
      f.replan();
      await ready(f.stream);
      release();
      await vi.waitFor(() => expect(f.lateDisposals).toBeGreaterThan(0));
      f.advance(5000);
      await ready(f.stream);
      expect(f.far.size).toBe(0);
      expect(f.lateDisposals).toBeGreaterThan(0);
      expect(f.stream.backgroundProblem).toBeUndefined();
    } finally {
      release();
      f.stream.dispose();
    }
  });
});
