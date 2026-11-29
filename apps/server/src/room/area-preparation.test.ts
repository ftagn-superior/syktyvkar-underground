import { expect, it, vi } from 'vitest';
import type { InitialSpawn, PreparationPlan } from './session.js';
import {
  buildPreparation,
  markPreparationReady,
  preparationAfterLayoutChange,
} from './area-preparation.js';

const destination = { x: 145, y: 1, z: 25 };
const initialSpawn: InitialSpawn = { stage: 'spawned', startedAt: 0, deadline: 1000 };
const previous: PreparationPlan = {
  deadline: 2000,
  spawnDeadline: 6000,
  busTravel: true,
  message: {
    prepareId: 'original-plan',
    worldEpoch: 'epoch',
    layoutRevision: 1,
    mapVersion: 'old-map',
    reason: 'respawn',
    position: destination,
    cellIds: [],
    expiresAt: 3000,
    requestId: 17,
  },
};

it('keeps a bus passenger bound to the arrival stop across a new map publication', () => {
  const session = { entityId: 'passenger', initialSpawn, plan: previous };
  const request = preparationAfterLayoutChange(session, true, 10000);
  const physics = {
    findDefaultPlayerSpawn: vi.fn(),
    checkPlayerSpawnPosition: vi.fn(),
    getDefaultPlayerSpawnPosition: vi.fn(),
  };
  const decision = buildPreparation(
    {
      worldEpoch: 'epoch',
      layoutRevision: 2,
      manifest: {
        mapVersion: 'new-map',
        bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 200, y: 10, z: 100 } },
        grid: { cellSize: 50, origin: { x: 0, z: 0 }, columns: 4, rows: 2 },
        cells: [],
      },
      physics,
    },
    session,
    request,
    { x: 0, y: 1, z: 0 },
  );
  expect(decision.kind).toBe('prepare');
  if (decision.kind !== 'prepare') return;
  const { plan } = decision;
  expect(plan).toMatchObject({
    deadline: previous.deadline,
    spawnDeadline: previous.spawnDeadline,
    busTravel: true,
    message: { position: destination, mapVersion: 'new-map', layoutRevision: 2, requestId: 17 },
  });
  expect(plan.message.cellIds[0]).toBe('2_0');
  expect(plan.message.prepareId).not.toBe(previous.message.prepareId);
  expect(physics.findDefaultPlayerSpawn).not.toHaveBeenCalled();
  expect(markPreparationReady(plan, session, 1900)).toBe(true);
  expect(plan.spawnDeadline).toBe(6000);
});

it('reselects the default spawn for ordinary respawn on an updated map', () => {
  const session = { initialSpawn, plan: { ...previous, busTravel: false } };
  expect(preparationAfterLayoutChange(session, true, 1500)).toEqual({
    reason: 'respawn',
    deadline: 1500,
    requestId: 17,
  });
});

it('allows repeated readiness without extending the execution deadline', () => {
  const plan = { ...previous, spawnDeadline: undefined };
  expect(markPreparationReady({ ...plan }, { initialSpawn }, 2000)).toBe(false);
  expect(markPreparationReady(plan, { initialSpawn }, 1200)).toBe(true);
  expect(markPreparationReady(plan, { initialSpawn }, 1800)).toBe(true);
  expect(plan.spawnDeadline).toBe(6200);
});
