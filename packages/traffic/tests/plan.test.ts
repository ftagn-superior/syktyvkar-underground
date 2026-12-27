import { describe, it, expect } from 'vitest';
import { compileCity, project, type CityFile } from '../src/graph.js';
import { place, type Plan } from '../src/plan.js';

const file: CityFile = {
  lanes: [
    {
      id: 'one',
      type: 'rail',
      line: [
        [0, 0],
        [100, 0],
        [100, 100],
      ],
      limit: 15,
      next: ['two'],
    },
    {
      id: 'two',
      type: 'rail',
      line: [
        [100, 100],
        [0, 100],
        [0, 0],
      ],
      limit: 10,
      next: ['one'],
    },
  ],
  routes: [{ id: 'loop', lanes: ['one', 'two'] }],
  junctions: [],
  stops: [],
};
const route = compileCity(file).routes[0];
const p: Plan = { id: 1, kind: 'train', route, start: 30, at: 99, speed: 0, target: 10 };
describe('direct placement', () => {
  it('uses the entire path, including trailers around corners and across the seam', () => {
    expect(route.length).toBe(400);
    expect(route.limit).toBe(10);
    expect(project(route, [103, 20])).toMatchObject({ at: 120, distance: 3 });
    expect(place(p, 30 + 600 + 40 * 60)).toMatchObject({ x: 100, z: 49, speed: 10, dx: 0, dz: 1 });
    expect(place(p, 150)).toMatchObject({ x: 100, z: 1, speed: 2 });
    expect(place(p, 150, 14)).toMatchObject({ x: 87, z: 0, dx: 1 });
    expect(place({ ...p, at: 2 }, 30, 14)).toMatchObject({ x: 0, z: 12, dz: -1 });
  });
  it('joins a ramp to a finite stop and holds indefinitely', () => {
    const before = place(p, 210);
    const next = { ...p, at: before.at, start: 210, speed: before.speed, target: 0 };
    expect(place(next, 210)).toEqual(before);
    expect(place(next, 270).speed).toBe(1.5);
    expect(place(next, 99999)).toMatchObject({ speed: 0, at: 106.5 });
  });
  it('rejects broken connections and ambiguous overlapping routes', () => {
    expect(() => compileCity({ ...file, lanes: [file.lanes[0]] })).toThrow();
    expect(() =>
      compileCity({ ...file, routes: [...file.routes, { id: 'dup', lanes: ['one', 'two'] }] }),
    ).toThrow();
  });
});

it('resolves multiple short edges inside one length bucket without snapping to its boundary', () => {
  const tiny = compileCity({
    lanes: [
      {
        id: 'a',
        line: [
          [0, 0],
          [0.5, 0],
          [0.5, 0.5],
          [0, 0.5],
          [0, 0],
        ],
        next: ['a'],
        type: 'walk',
        limit: 1,
      },
    ],
    routes: [{ id: 'tiny', lanes: ['a'] }],
    junctions: [],
    stops: [],
  }).routes[0];
  const walker: Plan = { id: 0, kind: 'person', speed: 1, target: 1, at: 0, route: tiny, start: 0 };
  expect(place(walker, 30)).toMatchObject({ dx: 0, dz: 1, x: 0.5, z: 0 });
  expect(place(walker, 210)).toMatchObject({ dx: 0, dz: -1, x: 0, z: 0.5 });
  expect(place(walker, 225)).toMatchObject({ dx: 0, dz: -1, x: 0, z: 0.25 });
});
