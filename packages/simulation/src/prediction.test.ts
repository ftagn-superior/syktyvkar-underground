import { afterEach, describe, expect, it } from 'vitest';
import { NEUTRAL_INPUT, type PlayerState } from '@su/contracts';
import { createPredictionWorld } from './prediction.js';
import { createAuthoritativeWorld, loadServerWasm } from './server.js';
import { physicsFixture } from './test-fixture.js';

const worlds: { dispose(): void }[] = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.dispose();
});

async function pair() {
  const definition = physicsFixture();
  const server = await createAuthoritativeWorld(definition);
  const client = await createPredictionWorld(definition, await loadServerWasm());
  worlds.push(server, client);
  server.addPlayer('own');
  for (let i = 0; i < 20; i++) server.step();
  client.reconcile(server.getPlayerState('own')!, server.getSnapshot());
  return { server, client, snapshot: server.getSnapshot() };
}

describe('prediction acknowledgements', () => {
  it('keeps nine pending steps when the server agrees on the acknowledged step', async () => {
    const { server, client } = await pair();
    const input = { moveX: -1, moveZ: 0 };
    const states: PlayerState[] = [];
    server.setInput('own', input);
    for (let tick = 1; tick <= 90; tick++) {
      server.step();
      const state = server.getPlayerState('own')!;
      states[tick] = JSON.parse(JSON.stringify(state), (_, v) =>
        typeof v === 'number' ? Math.fround(v) : v,
      );
      const predicted = client.step(input, undefined, tick);
      if (tick > 9 && tick % 3 === 0) {
        expect(client.accept(tick - 9, states[tick - 9], server.getSnapshot(), tick)).toBe(true);
        expect(client.getState()).toEqual(predicted);
        expect(predicted.position.x).toBeCloseTo(state.position.x, 4);
      }
    }
  });
  it('restores on changed motion, transfer, input reset or collider replacement', async () => {
    const { client, snapshot } = await pair();
    const step = (tick: number) => client.step(NEUTRAL_INPUT, undefined, tick);
    const first = step(1);
    expect(client.accept(1, { ...first, speedScale: 2 }, snapshot)).toBe(false);
    const second = step(2);
    expect(client.accept(2, { ...second, revision: second.revision + 1 }, snapshot)).toBe(false);
    const third = step(3);
    client.forget();
    expect(client.accept(3, third, snapshot)).toBe(false);
    const wall = { ...physicsFixture().entities[1], entityId: 'another-wall' };
    const fourth = step(4);
    client.retainStatic(wall, 'v1');
    expect(client.accept(4, fourth, snapshot)).toBe(false);
    const fifth = step(5);
    client.releaseStatic(wall.entityId);
    expect(client.accept(5, fifth, snapshot)).toBe(false);
  });
  it('checks both new and previous proxies along the pending path', async () => {
    const { client, snapshot } = await pair();
    const first = client.step(NEUTRAL_INPUT, undefined, 1);
    for (let tick = 2; tick <= 17; tick++)
      client.step({ moveX: -1, moveZ: 0, sprint: true }, undefined, tick);
    const peer = { ...first, entityId: 'peer', position: { ...first.position, x: -3 } };
    const withPeer = { ...snapshot, players: [...snapshot.players, peer] };
    expect(client.accept(1, first, withPeer)).toBe(false);
    const second = client.step(NEUTRAL_INPUT, undefined, 2);
    const item = { ...snapshot.items[0], position: { ...second.position, z: 1.5 } };
    expect(client.accept(2, second, { ...snapshot, items: [item] })).toBe(false);
    const third = client.step(NEUTRAL_INPUT, undefined, 3);
    client.syncRemote(snapshot, 'own');
    expect(client.accept(3, third, snapshot)).toBe(false);
  });
});
