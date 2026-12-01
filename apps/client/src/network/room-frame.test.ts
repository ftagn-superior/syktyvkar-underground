import type { Predict, Room } from '@colyseus/sdk';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { TICK_RATE, type ItemCatalog } from '@su/contracts';
import { EntitySchema, PlayerSchema, WorldState, toPlayerState } from '@su/protocol';
import { expect, it } from 'vitest';
import itemCatalog from '../../../../content/items/catalog.json';
import { AnimationBuffer } from '../presentation/animation-buffer';
import { createItemMesh } from '../rendering/items';
import { buildRoomFrame } from './room-frame';

it('uses one set of visible entities across a prediction pause while preserving their authoritative poses', () => {
  const state = new WorldState();
  state.serverTick = 4;
  const self = Object.assign(new PlayerSchema(), { kind: 'player', entityId: 'self', x: 1 });
  const remote = Object.assign(new PlayerSchema(), {
    kind: 'player',
    entityId: 'other',
    x: 2,
    reactionId: 'hello',
    chatText: 'Привет',
    chatExpiresAtTick: state.serverTick + TICK_RATE,
  });
  const box = Object.assign(new EntitySchema(), { entityId: 'item', typeId: 'wooden-crate', x: 3 });
  state.players.set('session', self);
  state.players.set('remote', remote);
  state.items.set('item', box);
  const room = {
    state,
    sessionId: 'session',
    clock: { serverNow: () => 500, smoothedRtt: () => 20 },
  } as unknown as Room<WorldState>;
  const catalog = itemCatalog as ItemCatalog;
  const color = catalog.types[box.typeId].color;
  const predictor = {
    value: (entity: EntitySchema, field: 'x') => entity[field] + 5,
  } as unknown as Predict;
  const animations = new AnimationBuffer();
  animations.capture('epoch', state.serverTick, 500, state.players.values(), false);
  const predicted = buildRoomFrame(room, catalog, 1, {
    predictor,
    animations,
    ownState: toPlayerState(self),
    ownPosition: { x: 9, y: 0, z: 0 },
    ownInputEnabled: false,
    motionEnabled: true,
    patchAgeMs: 30,
  });
  expect(predicted).toMatchObject({
    ownId: 'self',
    entities: [
      {
        entityId: 'self',
        position: { x: 9 },
        motionEnabled: false,
        animation: { displayTimeMs: 500 },
      },
      {
        entityId: 'other',
        position: { x: 7 },
        motionEnabled: true,
        animation: { displayTimeMs: 390 },
        reaction: { id: 'hello', remainingMs: Infinity },
        chat: { text: 'Привет', remainingMs: 970 },
      },
      { entityId: 'item', position: { x: 8 }, color, safePose: { position: { x: 3 } } },
    ],
  });
  const paused = buildRoomFrame(room, catalog, 2);
  expect(paused).toMatchObject({
    ownId: 'self',
    entities: [
      { entityId: 'self', position: { x: 1 }, motionEnabled: false, motionRevision: 2 },
      { entityId: 'other', position: { x: 2 }, motionEnabled: false, motionRevision: 2 },
      { entityId: 'item', position: { x: 3 }, color },
    ],
  });
  expect(paused.entities[1].chat).toBeUndefined();
  expect(paused.entities[1].reaction).toBeUndefined();
});

it('keeps an unknown item visible with an ordinary mesh and a fallback color', () => {
  const state = new WorldState();
  const item = Object.assign(new EntitySchema(), {
    kind: 'item',
    entityId: 'new-item',
    typeId: 'new-release-type',
    x: 3,
  });
  state.items.set(item.entityId, item);
  const room = { state } as Room<WorldState>;
  const [display] = buildRoomFrame(room, itemCatalog as ItemCatalog, 1).entities;
  expect(display).toMatchObject({
    entityId: item.entityId,
    typeId: item.typeId,
    position: { x: 3 },
  });
  expect(display.color).toMatch(/^#[a-f0-9]{6}$/);
  const engine = new NullEngine();
  try {
    const mesh = createItemMesh(item.entityId, undefined, new Scene(engine));
    expect(mesh.getTotalVertices()).toBeGreaterThan(0);
  } finally {
    engine.dispose();
  }
});
