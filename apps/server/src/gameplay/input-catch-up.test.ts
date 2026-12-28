import { MAX_INPUT_QUEUE, NEUTRAL_INPUT, TICK_RATE } from '@su/contracts';
import { createAuthoritativeWorld } from '@su/simulation/server';
import { physicsFixture } from '../../../../packages/simulation/src/test-fixture.js';
import { describe, expect, it } from 'vitest';
import { InputCatchUp } from './input-catch-up.js';

/** Runs the server steps over `arrivals[step]` commands; returns what each step took. */
function serve(arrivals: number[], catchUp = new InputCatchUp()) {
  let queue = 0;
  let longest = 0;
  const taken = arrivals.map((count) => {
    queue += count;
    longest = Math.max(longest, queue);
    const wanted = catchUp.step(queue) ? 2 : 1;
    const took = Math.min(wanted, queue);
    queue -= took;
    return took;
  });
  return { taken, queue, longest, total: taken.reduce((sum, count) => sum + count, 0) };
}
const steady = (steps: number) => Array.from({ length: steps }, () => 1);

describe('InputCatchUp', () => {
  it.each([200, 450])('does not repeat free fall after a %i ms pause in the air', async (ms) => {
    const definition = physicsFixture();
    definition.bounds.max.y = 20;
    const world = await createAuthoritativeWorld(definition);
    const pause = Math.round((ms * TICK_RATE) / 1000);
    const arrivals = [...Array<number>(pause).fill(0), pause + 1, ...steady(pause - 1)];
    const { taken, total } = serve(arrivals);
    const move = { moveX: 0, moveZ: -1 };
    try {
      world.addPlayer('delayed', { x: -2, y: 12, z: 0 });
      world.addPlayer('steady', { x: 2, y: 12, z: 0 });
      expect(taken).toContain(2);
      let gap = 0;
      for (const commands of taken) {
        world.setInput('steady', move);
        world.setInput(
          'delayed',
          commands ? move : NEUTRAL_INPUT,
          commands === 2 ? move : undefined,
        );
        world.step();
        const reference = world.getPlayerState('steady')!;
        const actual = world.getPlayerState('delayed')!;
        gap = Math.max(gap, Math.abs(reference.position.y - actual.position.y));
      }
      const delayed = world.getPlayerState('delayed')!;
      const steadyPlayer = world.getPlayerState('steady')!;
      expect(steadyPlayer.grounded).toBe(false);
      expect(gap).toBeLessThan(0.001);
      expect(delayed.velocity.y).toBeCloseTo(steadyPlayer.velocity.y, 4);
      expect(delayed.position.z).toBeCloseTo((steadyPlayer.position.z * total) / taken.length, 4);
    } finally {
      world.dispose();
    }
  });

  it('takes every command held back by a network pause and shortens the queue again', () => {
    const pause = [...Array.from({ length: 18 }, () => 0), 19];
    const { queue, longest, total } = serve([...steady(60), ...pause, ...steady(60)]);
    expect(longest).toBe(19);
    expect(queue).toBeLessThanOrEqual(6);
    expect(total + queue).toBe(60 + 19 + 60);
  });

  it('keeps one command per step for a slow client that sends five per frame', () => {
    const frames = Array.from({ length: 60 }, () => [5, 0, 0, 0, 0]).flat();
    // The time before the first movement leaves the full reserve.
    const { taken } = serve([...Array.from({ length: 60 }, () => 0), ...frames]);
    expect(new Set(taken.slice(60))).toEqual(new Set([1]));
  });

  it('forgets missed steps at a new area or resync', () => {
    const catchUp = new InputCatchUp();
    catchUp.step(0);
    catchUp.reset();
    expect(catchUp.step(19)).toBe(false);
  });
  it('gives no speed to a client that sends more commands than there are steps', () => {
    const { taken, total } = serve(Array.from({ length: 600 }, () => 2));
    expect(total).toBe(600);
    expect(Math.max(...taken)).toBe(1);
  });

  it('never exceeds the steps by more than one queue when commands are saved up on purpose', () => {
    const burst = [...Array.from({ length: 30 }, () => 0), 60];
    const { taken } = serve(Array.from({ length: 20 }, () => burst).flat());
    for (let from = 0; from < taken.length; from++) {
      let sum = 0;
      for (let to = from; to < taken.length; to++) {
        sum += taken[to];
        expect(sum).toBeLessThanOrEqual(to - from + 1 + MAX_INPUT_QUEUE);
      }
    }
  });
});
