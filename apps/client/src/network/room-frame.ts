import type { Predict, Room } from '@colyseus/sdk';
import {
  resolveAvatarSkinId,
  TICK_RATE,
  type ItemCatalog,
  type PlayerState,
  type Vec3,
} from '@su/contracts';
import { toItemState, toPlayerState, type WorldState } from '@su/protocol';
import { REMOTE_INTERPOLATION_MS, type AnimationBuffer } from '../presentation/animation-buffer';
import type { DisplayEntity, DisplayPlayer } from '../presentation/display-state';
import { interpolatedPosition, interpolatedRotation } from './entity-interpolation';

interface PredictionFrame {
  predictor: Predict;
  ownPosition: Vec3;
  ownState: PlayerState;
  animations: AnimationBuffer;
  motionEnabled: boolean;
  ownInputEnabled: boolean;
  patchAgeMs: number;
}

export function animationDisplayTime(room: Room<WorldState>, own: boolean): number {
  // Sample animations on the same room clock as the SDK's interpolated positions.
  return (
    room.clock.serverNow() - (own ? 0 : REMOTE_INTERPOLATION_MS + room.clock.smoothedRtt() / 2)
  );
}

/** Both preparation snapshots and predicted frames project the same visible world. */
export function buildRoomFrame(
  room: Room<WorldState>,
  catalog: ItemCatalog,
  motionRevision: number,
  prediction?: PredictionFrame,
): { entities: DisplayEntity[]; ownId?: string } {
  const self = room.state.players.get(room.sessionId);
  const entities: DisplayEntity[] = [];
  const remoteTime = prediction ? animationDisplayTime(room, false) : 0;
  const remainingMs = (expiresAtTick: number, patchAgeMs: number) =>
    expiresAtTick
      ? Math.max(0, ((expiresAtTick - room.state.serverTick) * 1000) / TICK_RATE - patchAgeMs)
      : Infinity;

  for (const player of room.state.players.values()) {
    const own = player === self;
    const state = own && prediction ? prediction.ownState : toPlayerState(player);
    const display: DisplayPlayer = {
      ...state,
      name: player.name,
      color: player.color,
      skinId: resolveAvatarSkinId(player.skinId),
      connected: player.connected,
      voiceActive: player.voiceActive,
      motionRevision,
      motionEnabled: false,
    };
    if (prediction) {
      const presentation = prediction.animations.sample(
        player.entityId,
        own ? animationDisplayTime(room, true) : remoteTime,
      );
      display.animation = presentation?.animation;
      display.position = own
        ? { ...prediction.ownPosition }
        : interpolatedPosition(prediction.predictor, player);
      if (!own && presentation) {
        display.grounded = presentation.grounded;
        display.rotation = {
          x: 0,
          y: Math.sin(presentation.facingYaw / 2),
          z: 0,
          w: Math.cos(presentation.facingYaw / 2),
        };
      }
      display.motionEnabled = prediction.motionEnabled && (!own || prediction.ownInputEnabled);
      if (player.reactionId)
        display.reaction = {
          id: player.reactionId,
          sequence: player.reactionSequence,
          remainingMs: remainingMs(player.reactionExpiresAtTick, prediction.patchAgeMs),
        };
      if (player.chatText)
        display.chat = {
          text: player.chatText,
          sequence: player.chatSequence,
          remainingMs: remainingMs(player.chatExpiresAtTick, prediction.patchAgeMs),
        };
    }
    entities.push(display);
  }
  for (const item of room.state.items.values()) {
    const state = toItemState(item);
    // safePose retains the authoritative transform for placement checks.
    if (prediction) {
      state.position = interpolatedPosition(prediction.predictor, item);
      state.rotation = interpolatedRotation(prediction.predictor, item);
    }
    entities.push({ ...state, color: catalog.types[item.typeId]?.color ?? '#8793a1' });
  }
  return { entities, ownId: self?.entityId };
}
