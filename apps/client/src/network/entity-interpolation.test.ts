import type { Predict } from '@colyseus/sdk';
import { EntitySchema, WorldState } from '@su/protocol';
import { expect, it, vi } from 'vitest';
import { EntityInterpolation } from './entity-interpolation';

it('samples a replacement schema with the same id and revision, and forgets it on removal', () => {
  const position = new Map<EntitySchema, number>();
  const predictor = {
    attach: (entity: EntitySchema) => position.set(entity, entity.x + 0.25),
    detach: vi.fn((entity: EntitySchema) => position.delete(entity)),
    value: (entity: EntitySchema, axis: 'x' | 'y' | 'z') =>
      axis === 'x' ? position.get(entity) : entity[axis],
  };
  const sdk = predictor as unknown as Predict;
  const interpolation = new EntityInterpolation();
  const state = new WorldState();
  const item = (x: number) =>
    Object.assign(new EntitySchema(), { entityId: 'item', revision: 1, x });
  const old = item(1);
  state.items.set('item', old);
  interpolation.sync(sdk, state);
  expect(interpolation.diagnostics(sdk).remotePoses[0].position.x).toBe(1.25);
  const replacement = item(7);
  state.items.set('item', replacement);
  interpolation.sync(sdk, state);
  expect(position.has(old)).toBe(false);
  expect(interpolation.diagnostics(sdk).remotePoses[0].position.x).toBe(7.25);
  state.items.delete('item');
  interpolation.sync(sdk, state);
  expect(position.size).toBe(0);
  expect(interpolation.diagnostics(sdk).remotePoses).toEqual([]);
});
