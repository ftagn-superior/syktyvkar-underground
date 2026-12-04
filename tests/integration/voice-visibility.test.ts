import { expect, it } from 'vitest';
import type { Client } from '@colyseus/core';
import { Encoder } from '@colyseus/schema';
import { PlayerSchema, WorldState } from '../../packages/protocol/src/index';
import { nextDelivery, nextVoiceVisibility, VOICE_RANGE } from '../../packages/contracts/src/voice';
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
    for (const [x, y, z, inView, receives, reset] of [
      [4, 0, 0, true, true],
      [0, 30, 0, true, true],
      [469, 10, 0, true, true],
      [470, 0, 0, true, true],
      [499, 0, 0, true, true],
      [500, 0, 0, true, true],
      [500.01, 0, 0, true, false],
      [480, 0, 0, true, false],
      [471, 0, 0, true, false],
      [470, 0, 0, true, true],
      [600, 0, 0, true, false],
      [800, 0, 0, true, false],
      [800.01, 0, 0, false, false],
      [501, 0, 0, false, false],
      [500, 0, 0, true, false],
      [480, 0, 0, true, false, true],
      [470, 0, 0, true, true],
      [0, 0, 3, true, true],
    ] as const) {
      Object.assign(b, { x, y, z });
      interest.upsert(b);
      if (reset) {
        interest.reset(listener, 'a');
        visible = delivering = false;
      }
      interest.refresh();
      const actual = listener.view!.has(b);
      expect(actual).toBe(inView);
      expect(interest.isVisible('a', 'b')).toBe(actual);
      visible = nextVoiceVisibility(visible, Math.hypot(x, z));
      expect(visible).toBe(actual);
      delivering = nextDelivery(delivering, Math.hypot(x, y, z), actual);
      expect(delivering).toBe(receives);
      if (delivering) expect(Math.hypot(x, y, z)).toBeLessThanOrEqual(VOICE_RANGE.leave);
    }
    interest.remove('b');
    expect(interest.isVisible('a', 'b')).toBe(false);
    expect(nextDelivery(delivering, 3, listener.view!.has(b))).toBe(false);
  } finally {
    interest.clear();
  }
});
