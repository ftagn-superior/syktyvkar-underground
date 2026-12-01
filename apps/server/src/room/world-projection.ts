import {
  animationSkinSupport,
  findAnimation,
  isGroundAnimation,
  type EntityState,
  type ItemState,
  type PlayerState,
  type SimulationSnapshot,
} from '@su/contracts';
import type { AuthoritativeWorld } from '@su/simulation/server';
import { applyEntityState, EntitySchema, PlayerSchema, type WorldState } from '@su/protocol';
import { cancelAnimation, updatePlayerActivities } from '../gameplay/player-activities.js';
import type { DynamicInterest } from '../interest.js';
import type { PlayerSession } from './session.js';

/** Keeps the replicated entities and the spatial interest index in sync with physics. */
export class WorldProjection {
  constructor(
    private readonly state: WorldState,
    private readonly interest: DynamicInterest,
    private readonly world: Pick<AuthoritativeWorld, 'checkAnimationSpace'>,
  ) {}

  addPlayer(sessionId: string, session: PlayerSession, actual: PlayerState): void {
    const player = new PlayerSchema();
    player.sessionId = sessionId;
    player.name = session.name;
    player.color = session.color;
    player.skinId = session.skinId;
    player.connected = session.connected;
    this.state.players.set(sessionId, player);
    this.updateEntity(player, actual);
  }

  removePlayer(sessionId: string): void {
    const player = this.state.players.get(sessionId);
    if (player) this.interest.remove(player.entityId);
    this.state.players.delete(sessionId);
  }

  updateEntity(entity: EntitySchema, actual: EntityState): void {
    applyEntityState(entity, actual);
    this.interest.upsert(entity);
  }

  applySnapshot(snapshot: SimulationSnapshot, tick: number): void {
    const byId = new Map(snapshot.players.map((player) => [player.entityId, player]));
    for (const player of this.state.players.values()) {
      const actual = byId.get(player.entityId);
      updatePlayerActivities(player, actual, tick);
      const animation = findAnimation(player.animationId);
      if (
        animation &&
        isGroundAnimation(animation) &&
        animationSkinSupport(animation, player.skinId) !== 'variant' &&
        !this.world.checkAnimationSpace(player.entityId)
      )
        cancelAnimation(player, tick);
      if (actual) this.updateEntity(player, actual);
    }
    this.applyItems(snapshot.items);
  }

  applyItems(items: readonly ItemState[]): void {
    const ids = new Set(items.map((item) => item.entityId));
    for (const id of this.state.items.keys()) {
      if (ids.has(id)) continue;
      this.interest.remove(id);
      this.state.items.delete(id);
    }
    for (const item of items) {
      let entity = this.state.items.get(item.entityId);
      if (!entity) {
        entity = new EntitySchema();
        this.state.items.set(item.entityId, entity);
      }
      this.updateEntity(entity, item);
    }
  }
}
