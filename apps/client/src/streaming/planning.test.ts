import { describe, expect, it } from 'vitest';
import { distanceToBoundsXZ, type Bounds, type Vec3 } from '@su/contracts';
import { cityLodFixture } from '../../../../tests/fixtures/city-lod.js';
import { SessionHistory } from '../diagnostics/session-history';
import { CellStreamer, type CellGraphics } from './cells';
import { GRAPHICS_STREAMING_POLICY } from './graphics-plan';
import { VerifiedResources } from './resources';

const eastPlayer: Vec3 = { x: 10, y: 0, z: 10 };
const away: Vec3 = { x: 240, y: 0, z: 240 };
const outside: Vec3 = { x: 1000, y: 0, z: 1000 };
const target = 500;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

function fixture({
  extraMembers = 0,
  blockedFar,
  blockedCell = false,
}: { extraMembers?: number; blockedFar?: 'east' | 'west'; blockedCell?: boolean } = {}) {
  const world = cityLodFixture();
  for (let i = 0; i < extraMembers; i++) {
    const east = world.world.buildings[1];
    world.world.buildings.push({ ...east, entityId: 'east-' + i });
  }
  const original = extraMembers ? world.publish() : world.publication;
  const east = original.manifest.graphics!.groups.find((group) =>
    group.memberIds.includes('east'),
  )!;
  const west = original.manifest.graphics!.groups.find((group) =>
    group.memberIds.includes('west'),
  )!;
  const farGate = gate(),
    cellGate = gate();
  let holdFar =
    blockedFar === 'east' ? east.groupId : blockedFar === 'west' ? west.groupId : undefined;
  let holdCell = blockedCell;
  let holdNear: ReturnType<typeof gate> | undefined;
  let failFar: string | undefined;
  let clock = 0,
    tax = 0;
  let revision = 0;
  let editor: ReadonlySet<string> = new Set();
  let camera = { ...eastPlayer },
    extent = 5;
  let points = 0;
  const farStarts: string[] = [];
  const disposedFar: string[] = [];
  const originFile = original.manifest.cells.find((cell) => cell.cellId === east.ownerCellId)!.file;
  const active = new Set<string>();
  const visible = (bounds: Bounds, margin = 0) =>
    bounds.max.x + margin >= camera.x - extent &&
    bounds.min.x - margin <= camera.x + extent &&
    bounds.max.z + margin >= camera.z - extent &&
    bounds.min.z - margin <= camera.z + extent;
  const graphics: CellGraphics = {
    graphicsCoverageRevision: () => revision,
    graphicsEditorPins: () => editor,
    isGraphicsVisible(bounds, margin) {
      points++;
      return visible(bounds, margin);
    },
    isGraphicsPinned() {
      points++;
      return false;
    },
    projectGraphicsGroup(bounds) {
      points++;
      return { pixels: 0, visible: visible(bounds), nearPlane: false };
    },
    async prepareFarGroup(group) {
      farStarts.push(group.groupId);
      if (failFar === group.groupId) {
        failFar = undefined;
        throw new Error('test far failure');
      }
      if (holdFar === group.groupId) await farGate.pending;
      return {
        activate() {},
        dispose() {
          disposedFar.push(group.version);
        },
      };
    },
    async prepareCellAssets() {
      if (holdNear) await holdNear.pending;
      return () => {};
    },
    retainStatic(item) {
      if (active.has(item.entityId)) throw new Error('duplicate near instance');
      active.add(item.entityId);
    },
    releaseStatic(id) {
      active.delete(id);
    },
    revealStatics() {},
  };
  const resourcesFor = (publication: typeof original) =>
    new VerifiedResources(publication.manifest, 'http://fixture/', {
      async fetch(url) {
        const path = new URL(String(url)).pathname.slice(1);
        if (holdCell && path === originFile && publication === original) await cellGate.pending;
        return new Response(publication.payloads.get(path)!.slice().buffer);
      },
    });
  const history = new SessionHistory({ clock: () => clock });
  const stream = new CellStreamer(
    original.manifest,
    resourcesFor(original),
    { retainStatic() {}, releaseStatic() {} },
    graphics,
    () => {
      clock += tax;
      return clock;
    },
    history,
  );
  const groups = stream['groups'];
  stream.setPreview(camera, target);
  const state = (id = east.groupId) => groups['states'].get(id);
  const cellReady = (id = east.ownerCellId) => {
    const cell = stream['cells'].get(id);
    return !!cell && stream['cellGraphicsReady'](cell);
  };
  const referenceRadius = () => {
    let radius = target;
    for (const cell of stream.manifest.cells)
      if (visible(cell.bounds) && !cellReady(cell.cellId))
        radius = Math.min(radius, distanceToBoundsXZ(camera, cell.bounds));
    for (const group of stream.manifest.graphics!.groups)
      if (visible(group.bounds) && !state(group.groupId)?.current)
        radius = Math.min(radius, distanceToBoundsXZ(camera, group.bounds));
    return radius;
  };
  let player = away;
  function frame({ moveCamera, deferred = false }: { moveCamera?: Vec3; deferred?: boolean } = {}) {
    clock += 16;
    history.setPhase(deferred ? 'preparing' : 'playing');
    history.beginFrame(clock, 16, true);
    points = 0;
    const before = stream.planningCounters().coverageBuilds;
    stream.setArea(player);
    const earlyBuilds = stream.planningCounters().coverageBuilds - before;
    stream.pumpFrame(1 / 60);
    if (moveCamera) {
      camera = moveCamera;
      revision++;
      history.countPlanning('coverageRevisionSteps');
    }
    stream.setVisualArea(camera, target);
    const radius = stream.graphicsReadyRadius(camera, target);
    const calls = points;
    history.endFrame(deferred ? 'deferred' : 'rendered');
    expect(radius).toBe(referenceRadius());
    expect(stream.debugSelectionMismatches()).toEqual([]);
    const { columns, samples, renderOutcomes } = history.snapshot().frames;
    const row = samples.at(-1)!;
    const get = (column: (typeof columns)[number]) => row[columns.indexOf(column)];
    return {
      earlyBuilds,
      calls,
      radius,
      builds: get('coverageBuilds'),
      full: get('selectionPasses'),
      evaluations: get('groupEvaluations'),
      revisions: get('coverageRevisionSteps'),
      outcome: renderOutcomes[get('renderOutcome')!],
    };
  }
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 80; i++) {
      await tick();
      if (predicate()) return;
      frame();
    }
    throw new Error(JSON.stringify(stream.diagnostics().groups));
  }
  return {
    stream,
    groups,
    active,
    east,
    west,
    state,
    cellReady,
    frame,
    until,
    farStarts,
    disposedFar,
    graphics,
    resourcesFor,
    world,
    original,
    visible,
    setPlayer: (value: Vec3) => {
      player = value;
    },
    setEditor: (ids: string[]) => {
      editor = new Set(ids);
    },
    setExtent: (value: number) => {
      extent = value;
    },
    setTax: (value: number) => {
      tax = value;
    },
    setTime: (value: number) => {
      clock = value;
    },
    failFarOnce: (id: string) => {
      failFar = id;
    },
    letStagePrepare: () => {
      holdFar = undefined;
    },
    releaseFar: farGate.release,
    releaseCell: () => {
      holdCell = false;
      cellGate.release();
    },
    holdNear: () => {
      holdNear = gate();
      return holdNear.release;
    },
    dispose: () => {
      stream.dispose();
      farGate.release();
      cellGate.release();
      holdNear?.release();
    },
  };
}

const noPlans = { earlyBuilds: 0, builds: 0, full: 0 };
const stable = { ...noPlans, evaluations: 0, calls: 0, revisions: 0 };

describe('RAF coverage and group selection', () => {
  it('P1 performs no geometry or LOD work in ten stationary callbacks after warmup', async () => {
    const f = fixture();
    try {
      await f.until(() => f.stream.backgroundReady);
      f.frame();
      for (let i = 0; i < 10; i++) expect(f.frame()).toMatchObject(stable);
    } finally {
      f.dispose();
    }
  });

  it('P2 moves player and camera with one full evaluation after publishing the revision', async () => {
    const f = fixture();
    try {
      await f.until(() => f.stream.backgroundReady);
      for (const player of [eastPlayer, away, eastPlayer]) {
        f.setPlayer(player);
        const row = f.frame({ moveCamera: player });
        expect(row).toMatchObject({ earlyBuilds: 0, builds: 1, full: 1, revisions: 1 });
        expect(row.evaluations).toBeLessThanOrEqual(
          f.original.manifest.graphics!.groups.length + 2,
        );
      }
    } finally {
      f.dispose();
    }
  });

  it('P3/P10d keeps far coverage until sliced near activation commits and unblocks the player', async () => {
    const f = fixture({ blockedFar: 'east', extraMembers: 12 });
    try {
      await f.until(() => f.cellReady() && f.farStarts.includes(f.east.groupId));
      expect(f.frame()).toMatchObject({ ...stable, radius: 0 });
      f.releaseFar();
      await f.until(() => f.state()?.pending?.level === 'far');
      expect(f.frame()).toMatchObject({ ...noPlans, radius: target });
      const releaseNear = f.holdNear();
      f.setPlayer(eastPlayer);
      expect(f.frame()).toMatchObject({ ...noPlans, evaluations: 1, radius: target });
      expect(f.groups.playerReady).toBe(false);
      await f.until(() => !!f.state()?.controller);
      releaseNear();
      await f.until(() => f.state()?.pending?.level === 'near');
      f.setTax(0.35);
      expect(f.frame()).toMatchObject({ ...noPlans, evaluations: 1, radius: target });
      expect(f.state()?.activation?.retained.length).toBeGreaterThan(0);
      expect(f.state()?.current?.level).toBe('far');
      expect(f.groups.playerReady).toBe(false);
      for (let i = 0; i < 20 && !f.groups.playerReady; i++)
        expect(f.frame()).toMatchObject({ ...stable, radius: target });
      expect(f.groups.playerReady).toBe(true);
      expect(f.stream.criticalReady).toBe(true);
      expect(f.state()?.current?.level).toBe('near');
    } finally {
      f.dispose();
    }
  });

  it('rolls back partial near activation in place when a pin drops with a stationary camera', async () => {
    const f = fixture({ extraMembers: 12 });
    try {
      await f.until(() => f.stream.backgroundReady);
      const far = f.state()?.current;
      f.setPlayer(eastPlayer);
      f.frame();
      await f.until(() => f.state()?.pending?.level === 'near');
      f.setTax(0.35);
      f.frame();
      expect(f.state()?.activation?.retained.length).toBeGreaterThan(0);
      expect(f.state()?.current).toBe(far);

      f.setPlayer(away);
      for (let i = 0; i < 20 && f.state()?.activation; i++) {
        expect(f.frame()).toMatchObject(noPlans);
        expect(f.state()?.current).toBe(far);
      }
      expect(f.state()?.activation).toBeUndefined();
      expect(f.state()?.wanted).toBe('far');
      expect(f.east.memberIds.some((id) => f.active.has(id))).toBe(false);
      expect(f.stream.planningCounters().reasons.rollback).toBe(1);
    } finally {
      f.dispose();
    }
  });

  it('P4 applies one settle after an error and retry only restarts the pending preparation', async () => {
    const f = fixture();
    try {
      f.failFarOnce(f.east.groupId);
      await f.until(() => !!f.state()?.error && !f.state()?.controller);
      expect(f.frame()).toMatchObject({ ...noPlans, evaluations: 1 });
      expect(f.stream.backgroundProblem).toContain('test far failure');
      const starts = f.farStarts.length;
      const evaluations = f.stream.planningCounters().groupEvaluations;
      f.stream.retry();
      expect(f.stream.planningCounters().groupEvaluations).toBe(evaluations);
      expect(f.farStarts.length).toBe(starts);
      expect(f.frame()).toMatchObject(stable);
      await f.until(() => f.farStarts.length > starts && f.state()?.current?.level === 'far');
      expect(f.frame().radius).toBe(target);
    } finally {
      f.dispose();
    }
  });

  it('P5 clears a release timer on renewed demand and later expires another timer in place', async () => {
    const f = fixture();
    try {
      await f.until(() => f.stream.backgroundReady);
      f.frame({ moveCamera: outside });
      const release = f.state()!.releaseAt!;
      f.setTime(release - 34);
      expect(f.frame()).toMatchObject(stable);
      expect(f.state()?.current?.level).toBe('far');
      f.frame({ moveCamera: eastPlayer });
      expect(f.state()?.releaseAt).toBeUndefined();
      f.frame({ moveCamera: outside });
      expect(f.state()!.releaseAt).toBeGreaterThan(release);
      f.setTime(f.state()!.releaseAt! + GRAPHICS_STREAMING_POLICY.releaseMs);
      expect(f.frame()).toMatchObject(stable);
      expect(f.state()).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it('P6/P10e adopts one new generation, ignores stale settle, and reapplies on cancel', async () => {
    const f = fixture({ blockedFar: 'east' });
    try {
      await f.until(() => f.farStarts.includes(f.east.groupId));
      f.letStagePrepare();
      f.world.world.buildings[1].position.x += 1;
      const publication = f.world.publish();
      const transition = f.stream.transition(publication.manifest, f.resourcesFor(publication));
      const applied = transition.catch((error) => error);
      await f.until(() => f.stream['transitionPrepared']);
      expect(f.stream.manifest).toBe(f.original.manifest);
      expect(f.frame()).toMatchObject({ ...noPlans, builds: 1, full: 1, revisions: 0 });
      expect(await applied).toBeUndefined();
      expect(f.stream.manifest).toBe(publication.manifest);
      expect(f.state()?.current?.manifest).toBe(publication.manifest);
      f.releaseFar();
      await tick();
      expect(f.disposedFar).toContain(f.east.version);
      expect(f.frame()).toMatchObject(stable);
      expect(f.state()?.current?.manifest).toBe(publication.manifest);

      f.world.world.buildings[1].position.x += 1;
      const next = f.world.publish();
      const cancelled = f.stream
        .transition(next.manifest, f.resourcesFor(next))
        .catch((error) => error);
      await f.until(() => !!f.groups['staged']);
      f.stream['cancelTransition'](new Error('cancel stage'));
      expect(await cancelled).toBeInstanceOf(Error);
      expect(f.frame()).toMatchObject({ ...noPlans, full: 1, revisions: 0 });
      expect(f.stream.manifest).toBe(publication.manifest);
    } finally {
      f.dispose();
    }
  });

  it('P7 applies just the changed player and editor pin memberships', async () => {
    const f = fixture();
    try {
      f.frame({ moveCamera: { x: 0, y: 0, z: 10 } });
      await f.until(() => f.stream.backgroundReady);
      f.frame();
      f.setPlayer(eastPlayer);
      expect(f.frame()).toMatchObject({ ...noPlans, evaluations: 1 });
      expect(f.state()?.wanted).toBe('near');
      f.setEditor([f.west.groupId]);
      expect(f.frame()).toMatchObject({ ...noPlans, evaluations: 1 });
      expect(f.state(f.west.groupId)?.wanted).toBe('near');
      f.setEditor([f.west.groupId]);
      expect(f.frame()).toMatchObject(stable);
      f.setEditor([]);
      f.setPlayer(away);
      expect(f.frame()).toMatchObject({ ...noPlans, evaluations: 2 });
      expect(f.state()?.wanted).toBe('far');
      expect(f.state(f.west.groupId)?.wanted).not.toBe('near');
    } finally {
      f.dispose();
    }
  });

  it('P8 keeps pending camera input out of the early plan and P9 still plans in a deferred RAF', () => {
    const f = fixture();
    try {
      expect(f.frame({ moveCamera: away, deferred: true })).toMatchObject({
        earlyBuilds: 0,
        builds: 1,
        full: 1,
        revisions: 1,
        outcome: 'deferred',
      });
      expect(f.frame({ moveCamera: eastPlayer })).toMatchObject({
        earlyBuilds: 0,
        builds: 1,
        full: 1,
        revisions: 1,
        outcome: 'rendered',
      });
    } finally {
      f.dispose();
    }
  });

  it('P10a/b/c matches legacy readiness for cells first, groups first, and protruding bounds', async () => {
    const cellsFirst = fixture({ blockedFar: 'east' });
    const groupsFirst = fixture({ blockedCell: true });
    const protruding = fixture({ blockedFar: 'west' });
    try {
      await cellsFirst.until(
        () => cellsFirst.cellReady() && cellsFirst.farStarts.includes(cellsFirst.east.groupId),
      );
      expect(cellsFirst.frame().radius).toBe(0);
      cellsFirst.releaseFar();
      await cellsFirst.until(() => cellsFirst.state()?.current?.level === 'far');
      expect(cellsFirst.frame().radius).toBe(target);

      await groupsFirst.until(() => groupsFirst.state()?.current?.level === 'far');
      expect(groupsFirst.cellReady()).toBe(false);
      expect(groupsFirst.frame().radius).toBe(0);
      groupsFirst.releaseCell();
      await groupsFirst.until(() => groupsFirst.cellReady());
      expect(groupsFirst.frame().radius).toBe(target);

      protruding.setExtent(0.25);
      protruding.frame({ moveCamera: { x: -123, y: 0, z: -30 } });
      const owner = protruding.original.manifest.cells.find(
        (c) => c.cellId === protruding.west.ownerCellId,
      )!;
      expect(protruding.visible(owner.bounds)).toBe(false);
      expect(protruding.visible(protruding.west.bounds)).toBe(true);
      expect(protruding.frame().radius).toBe(0);
      protruding.releaseFar();
      await protruding.until(() => protruding.stream.backgroundReady);
      expect(protruding.frame().radius).toBe(target);
    } finally {
      cellsFirst.dispose();
      groupsFirst.dispose();
      protruding.dispose();
    }
  });

  it('P11 detects a lost dirty update with an independent full reference pass', async () => {
    const f = fixture();
    try {
      await f.until(() => f.stream.backgroundReady);
      expect(f.frame().radius).toBe(target);
      const before = f.stream.planningCounters();
      f.state()!.wanted = 'near';
      expect(f.stream.debugSelectionMismatches()).toEqual([f.east.groupId]);
      expect(f.stream.planningCounters().planningMismatches).toBe(before.planningMismatches + 1);
      expect(f.stream.planningCounters().groupEvaluations).toBe(before.groupEvaluations);
    } finally {
      f.dispose();
    }
  });
});
