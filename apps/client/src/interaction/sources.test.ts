import type { BusNetwork, Vec3 } from '@su/contracts';
import { describe, expect, it, vi } from 'vitest';
import { BusStopSource } from './bus-stops';
import { PickupSource } from './pickups';

describe('replicated pickup targets', () => {
  it('follows the live instance when a room replaces an item with the same id', () => {
    const pickup = vi.fn();
    const source = new PickupSource(
      (id) => id.toUpperCase(),
      () => undefined,
      () => '#fff',
      pickup,
    );
    const item = { entityId: 'a', typeId: 'box', x: 0, y: 0, z: 0 };
    const [before] = source.candidates([item]);
    item.x = 2;
    expect([...source.candidates([item])][0]).toBe(before);
    expect(before.getAnchor().x).toBe(2);

    const replacement = { ...item, x: 10, typeId: 'ball' };
    const [after] = source.candidates([replacement]);
    expect(after.getAnchor().x).toBe(10);
    after.onActivate(replacement);
    expect(pickup).toHaveBeenCalledWith('a', 'BALL', 'ball');
    expect([...source.candidates([])]).toEqual([]);
  });
});

describe('bus stop targets', () => {
  it('uses the nearest platform even when the stop centre is far away', () => {
    const network: BusNetwork = {
      formatVersion: 3,
      routes: [],
      stops: [
        {
          id: 's',
          name: 'Вокзал',
          position: [500, 0],
          platforms: [
            { id: 'west', position: [0, 0], source: 'osm' },
            { id: 'east', position: [5, 0], sideHint: 'в центр', source: 'osm' },
          ],
          routes: [],
          source: 'osm',
        },
      ],
    };
    const open = vi.fn();
    const stops = new BusStopSource(() => network, open);
    const player: Vec3 = { x: 0, y: 3, z: 0 };
    const first = stops.nearest(player);
    player.x = 5;
    const second = stops.nearest(player);
    expect(first?.id).toBe('bus-stop:west');
    expect(second?.id).toBe('bus-stop:east');
    expect(second?.objectName).toBe('Остановка «Вокзал» (в центр)');
    expect(stops.nearest(player)).toBe(second);
    expect(second?.getAnchor()).toEqual({ x: 5, y: 4.4, z: 0 });
    second?.onActivate(player);
    expect(open).toHaveBeenCalledWith('east');
    expect(stops.nearest({ ...player, x: 500 })).toBeUndefined();
    expect(stops.nearest({ ...player, z: 7 })).toBeUndefined();
  });
});
