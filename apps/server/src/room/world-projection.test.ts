import type { Client } from '@colyseus/core';
import { Encoder } from '@colyseus/schema';
import {
  DEFAULT_AVATAR_SKIN,
  initialItemState,
  type PlayerState,
  type SimulationSnapshot,
} from '@su/contracts';
import { WorldState } from '@su/protocol';
import { expect, it } from 'vitest';
import { DynamicInterest } from '../interest.js';
import type { PlayerSession } from './session.js';
import { WorldProjection } from './world-projection.js';

function fixture() {
  const state = new WorldState();
  const interest = new DynamicInterest({
    origin: { x: 0, z: 0 },
    columns: 8,
    rows: 8,
    cellSize: 125,
  });
  let canAnimate = true;
  const projection = new WorldProjection(state, interest, {
    checkAnimationSpace: () => canAnimate,
  });
  const player: PlayerState = {
    entityId: 'player',
    kind: 'player',
    revision: 0,
    grounded: true,
    position: { x: 8, y: 1, z: 8 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    velocity: { x: 0, y: 0, z: 0 },
    angularVelocity: { x: 0, y: 0, z: 0 },
  };
  const session = {
    name: 'Игрок',
    color: '#ffffff',
    connected: true,
    skinId: DEFAULT_AVATAR_SKIN,
  } as PlayerSession;
  const item = initialItemState({
    seedId: 'crate',
    typeId: 'wooden-crate',
    position: player.position,
    rotation: player.rotation,
  });
  projection.addPlayer('self', session, player);
  const encoder = new Encoder(state);
  return {
    projection,
    state,
    interest,
    session,
    player,
    item,
    encoder,
    blockAnimation: () => {
      canAnimate = false;
    },
  };
}

it('removes departed players and picked-up items from a connected observer and the spatial index', () => {
  const { projection, interest, state, session, player, item, encoder } = fixture();
  projection.addPlayer('other', session, { ...player, entityId: 'other' });
  projection.applyItems([item]);
  // The encoder attaches the schema references used by the Colyseus StateView.
  encoder.encodeAll();
  const client = { sessionId: 'self' } as Client;
  interest.reset(client, player.entityId);
  const remote = state.players.get('other')!;
  const crate = state.items.get(item.entityId)!;
  expect(client.view!.has(remote)).toBe(true);
  expect(client.view!.has(crate)).toBe(true);

  projection.removePlayer('other');
  projection.applyItems([]);
  interest.refresh();
  expect(state.players.has('other')).toBe(false);
  expect(state.items.has(item.entityId)).toBe(false);
  expect(client.view!.has(remote)).toBe(false);
  expect(client.view!.has(crate)).toBe(false);
  expect(interest.diagnostics()).toMatchObject({ indexed: 1, memberships: 1 });
  interest.clear();
});

it('ends a ground animation on the tick where the current pose becomes obstructed', () => {
  const { projection, state, player, blockAnimation } = fixture();
  const schema = state.players.get('self')!;
  schema.animationId = 'sit';
  schema.animationSequence = 1;
  const snapshot: SimulationSnapshot = { scope: 'authoritative', players: [player], items: [] };
  projection.applySnapshot(snapshot, 17);
  expect(schema.animationId).toBe('sit');
  blockAnimation();
  projection.applySnapshot(snapshot, 18);
  expect(schema).toMatchObject({
    animationId: '',
    animationSequence: 2,
    animationChangedAtTick: 18,
  });
});
