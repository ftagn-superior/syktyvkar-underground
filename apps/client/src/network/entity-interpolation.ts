import type { Predict } from '@colyseus/sdk';
import type { Quat, Vec3 } from '@su/contracts';
import type { EntitySchema, WorldState } from '@su/protocol';
import { REMOTE_INTERPOLATION_MS } from '../presentation/animation-buffer';

const positionFields = ['x', 'y', 'z'] as const;
const itemFields = [...positionFields, 'qx', 'qy', 'qz', 'qw'] as const;

/** A schema object can be replaced even when its entity ID and revision stay the same. */
export class EntityInterpolation {
  private readonly tracked = new Map<string, { entity: EntitySchema; revision: number }>();

  revisionOf(id: string): number | undefined {
    return this.tracked.get(id)?.revision;
  }

  sync(predictor: Predict, state: WorldState): void {
    const live = new Set<string>();
    const track = (entity: EntitySchema) => {
      live.add(entity.entityId);
      const previous = this.tracked.get(entity.entityId);
      if (previous?.entity === entity && previous.revision === entity.revision) return;
      if (previous) predictor.detach(previous.entity);
      const fields = entity.kind === 'player' ? positionFields : itemFields;
      predictor.attach(
        entity,
        Object.fromEntries(
          fields.map((field) => [field, { mode: 'lerp', delay: REMOTE_INTERPOLATION_MS, snap: 2 }]),
        ),
      );
      this.tracked.set(entity.entityId, { entity, revision: entity.revision });
    };
    for (const player of state.players.values()) track(player);
    for (const item of state.items.values()) track(item);
    for (const [id, { entity }] of this.tracked) {
      if (live.has(id)) continue;
      predictor.detach(entity);
      this.tracked.delete(id);
    }
  }

  clear(predictor?: Predict): void {
    if (predictor) for (const { entity } of this.tracked.values()) predictor.detach(entity);
    this.tracked.clear();
  }

  diagnostics(predictor?: Predict, ownId?: string) {
    return {
      trackedEntities: [...this.tracked.keys()],
      remotePoses: predictor
        ? [...this.tracked.values()]
            .filter(({ entity }) => entity.entityId !== ownId)
            .map(({ entity }) => ({
              entityId: entity.entityId,
              position: interpolatedPosition(predictor, entity),
            }))
        : [],
    };
  }
}

export function interpolatedPosition(predictor: Predict, entity: EntitySchema): Vec3 {
  return {
    x: predictor.value(entity, 'x'),
    y: predictor.value(entity, 'y'),
    z: predictor.value(entity, 'z'),
  };
}

export function interpolatedRotation(predictor: Predict, entity: EntitySchema): Quat {
  return {
    x: predictor.value(entity, 'qx'),
    y: predictor.value(entity, 'qy'),
    z: predictor.value(entity, 'qz'),
    w: predictor.value(entity, 'qw'),
  };
}
