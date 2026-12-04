import { expect, it } from 'vitest';
import type { Client } from '@colyseus/core';
import { Encoder } from '@colyseus/schema';
import { PlayerSchema, WorldState } from '../../packages/protocol/src/index';
import { nextDelivery, nextVoiceVisibility } from '../../packages/contracts/src/voice';
import { DynamicInterest } from '../../apps/server/src/interest';

it('matches actual StateView membership after movement, teleport, reconnect and removal', () => {
  const state = new WorldState();
  const a = new PlayerSchema(),
    b = new PlayerSchema();
  a.entityId = 'a';
  b.entityId = 'b';
  state.players.set('a', a);
  state.players.set('b', b);
  new Encoder(state);
  const interest = new DynamicInterest({
    origin: { x: -1000, z: -1000 },
    cellSize: 125,
    rows: 16,
    columns: 16,
  });
  const listener = { sessionId: 'a' } as Client;
  interest.upsert(a);
  interest.reset(listener, 'a');
  let visible = false,
    delivering = false;
  try {
    for (const [x, y, z, reset] of [
      [4, 0, 0],
      [0, 30, 0],
      [34, 10, 0],
      [35, 0, 0],
      [36, 0, 0],
      [500, 0, 0],
      [800, 0, 0],
      [800.01, 0, 0],
      [501, 0, 0],
      [500, 0, 0],
      [600, 0, 0, 1],
      [0, 0, 3],
    ]) {
      Object.assign(b, { x, y, z });
      interest.upsert(b);
      if (reset) {
        interest.reset(listener, 'a');
        visible = delivering = false;
      }
      interest.refresh();
      const actual = listener.view!.has(b);
      visible = nextVoiceVisibility(visible, Math.hypot(x, z));
      expect(visible).toBe(actual);
      delivering = nextDelivery(delivering, Math.hypot(x, y, z), actual);
      if (delivering) expect(actual && Math.hypot(x, y, z) <= 35).toBe(true);
    }
    interest.remove('b');
    expect(nextDelivery(delivering, 3, listener.view!.has(b))).toBe(false);
  } finally {
    interest.clear();
  }
});
