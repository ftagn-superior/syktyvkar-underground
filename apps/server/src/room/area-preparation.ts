import { randomUUID } from 'node:crypto';
import { worldNeighborhood, type PrepareArea, type Vec3, type WorldManifest } from '@su/contracts';
import type { AuthoritativeWorld } from '@su/simulation/server';
import type { PlayerSession, PreparationPlan } from './session.js';

export interface PreparationRequest {
  reason: PrepareArea['reason'];
  deadline: number;
  position?: Vec3;
  requestId?: number;
  busTravel?: boolean;
}

interface PublishedWorld {
  physics: Pick<
    AuthoritativeWorld,
    'checkPlayerSpawnPosition' | 'findDefaultPlayerSpawn' | 'getDefaultPlayerSpawnPosition'
  >;
  manifest: Pick<WorldManifest, 'bounds' | 'cells' | 'grid' | 'mapVersion'>;
  worldEpoch: string;
  layoutRevision: number;
}

type PreparationDecision =
  | { kind: 'defer' }
  | { kind: 'fallback'; reason: string }
  | { kind: 'prepare'; plan: PreparationPlan };

/** Select the destination and bind its cells to one publication before notifying the client. */
export function buildPreparation(
  world: PublishedWorld,
  session: Pick<PlayerSession, 'plan' | 'initialSpawn' | 'entityId'>,
  request: PreparationRequest,
  player: Vec3 | undefined,
): PreparationDecision {
  const { deadline, reason, requestId } = request;
  const initial = reason === 'spawn' ? session.initialSpawn : undefined;
  const stage = initial?.stage;
  if (stage === 'loading-position' || stage === 'spawned') return { kind: 'defer' };
  let target = request.position;
  if (initial?.stage === 'saved') {
    target = initial.position;
    if (!target) return { kind: 'fallback', reason: 'INVALID_POSITION' };
    const checked = world.physics.checkPlayerSpawnPosition(target);
    if (!checked.ok) return { kind: 'fallback', reason: checked.reason };
  }
  if (!target && player && (reason === 'reconnect' || reason === 'layout'))
    target = { x: player.x, y: player.y, z: player.z };
  target ??=
    world.physics.findDefaultPlayerSpawn(reason === 'respawn' ? session.entityId : undefined) ??
    world.physics.getDefaultPlayerSpawnPosition();

  const cellIds = worldNeighborhood(world.manifest.bounds, world.manifest.grid, target);
  if (
    stage === 'saved' &&
    !cellIds.every((id) => world.manifest.cells.some((c) => c.cellId === id))
  )
    return { kind: 'fallback', reason: 'area_unavailable' };

  return {
    kind: 'prepare',
    plan: {
      message: {
        prepareId: randomUUID(),
        worldEpoch: world.worldEpoch,
        layoutRevision: world.layoutRevision,
        mapVersion: world.manifest.mapVersion,
        reason,
        ...(stage ? { spawnSource: stage } : {}),
        position: { ...target },
        cellIds,
        expiresAt: Date.now() + Math.max(0, deadline - performance.now()),
        ...(requestId !== undefined ? { requestId } : {}),
      },
      deadline,
      spawnDeadline: initial
        ? initial.executionDeadline
        : reason === 'layout'
          ? undefined
          : session.plan?.spawnDeadline,
      ...(request.busTravel ? { busTravel: true } : {}),
    },
  };
}

/** Reissue the outstanding journey against the new cells, preserving its original time budget. */
export function preparationAfterLayoutChange(
  session: Pick<PlayerSession, 'plan' | 'initialSpawn'>,
  spawned: boolean,
  layoutDeadline: number,
): PreparationRequest {
  if (!spawned) return { reason: 'spawn', deadline: session.initialSpawn.deadline };
  const previous = session.plan;
  if (previous) {
    const { reason, position, requestId } = previous.message;
    const deadline = Math.min(previous.deadline, layoutDeadline);
    if (reason === 'reconnect') return { reason, deadline };
    if (reason === 'respawn')
      return {
        reason,
        deadline,
        requestId,
        ...(previous.busTravel ? { position, busTravel: true } : {}),
      };
  }
  return { reason: 'layout', deadline: layoutDeadline };
}

/** Duplicate ready messages may trigger another occupation check within the same deadline. */
export function markPreparationReady(
  plan: PreparationPlan,
  session: Pick<PlayerSession, 'initialSpawn'>,
  now: number,
): boolean {
  if (plan.readyAt !== undefined) return true;
  if (now >= plan.deadline) return false;
  plan.readyAt = now;
  const initial = plan.message.reason === 'spawn' ? session.initialSpawn : undefined;
  plan.spawnDeadline ??= Math.min(now, initial?.deadline ?? plan.deadline) + 5000;
  if (initial) initial.executionDeadline ??= plan.spawnDeadline;
  return true;
}
