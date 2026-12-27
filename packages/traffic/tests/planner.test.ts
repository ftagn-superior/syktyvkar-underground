import { it, expect } from 'vitest';
import { city, scenario } from '../example/scenario.js';
import { Planner } from '../src/planner.js';
import { HZ, place } from '../src/plan.js';
import { audit } from './safety.js';

it('checks 500 actors including trailers, queues and signals for 10 minutes at 60 Hz', () => {
  const result = audit();
  expect(result.actors).toBe(500);
  expect(result.signals).toBeGreaterThan(100);
  expect(result.unsignalled).toBeGreaterThan(100);
  expect(result.obstacleWaitSeconds).toBeGreaterThan(1);
  expect(result.maxWaitSeconds).toBeLessThan(120);
  expect(result.leastProgressPer120s).toBeGreaterThan(1);
  expect(result.maxAcceleration).toBeLessThanOrEqual(3.2 + 1e-7);
  expect(result.maxChanges).toBeLessThanOrEqual(600 / 5);
  expect(result.maxJump).toBeLessThanOrEqual(0.01);
}, 60000);

it('stops an articulated bus for the full dwell time and then continues', () => {
  const bus = scenario().find((p) => p.kind === 'bus')!;
  const stop = bus.route.stops[0];
  const server = new Planner(city, [{ ...bus, id: 0, at: stop.at - 70 }]);
  let dwell = 0;
  for (let tick = 1; tick < 30 * HZ; tick++) {
    server.step();
    const a = place(server.current(0), tick);
    if (a.speed === 0 && Math.abs(a.at - stop.at) < 1.5) dwell++;
  }
  expect(dwell).toBeGreaterThanOrEqual(stop.dwell * HZ);
  expect(place(server.current(0), server.tick).at).toBeGreaterThan(stop.at + 20);
});

it('refuses impossible insertions and releases a stopped queue after removal', () => {
  const cars = scenario()
    .slice(0, 4)
    .map((p, id) => ({ ...p, at: 200 + 30 * id }));
  const server = new Planner(city, cars);
  const route = cars[0].route;
  expect(server.setObstacle({ route, at: 201 })).toBe(false);
  expect(server.setObstacle({ route, at: 350 })).toBe(true);
  for (let i = 0; i < 30 * HZ; i++) server.step();
  for (const p of cars) {
    const a = place(server.current(p.id), server.tick);
    expect(a.speed).toBe(0);
    expect(a.at).toBeLessThanOrEqual(346);
  }
  server.setObstacle();
  for (let i = 0; i < 20 * HZ; i++) server.step();
  expect(place(server.current(0), server.tick).at).toBeGreaterThan(350);
});

it('lets a walker finish an unsignalled crossing before releasing a car', () => {
  const fleet = scenario();
  const car = fleet[0],
    person = fleet.find((p) => p.route.id === 'walk1')!;
  const crossing = person.route.gates[0];
  const road = car.route.gates.find((g) => g.junction === crossing.junction)!;
  const server = new Planner(city, [
    { ...car, id: 0, at: road.entry - 3 },
    { ...person, id: 1, at: crossing.entry - 0.5 },
  ]);
  let cleared = false;
  for (let i = 0; i < 35 * HZ; i++) {
    server.step();
    const a = place(server.current(0), server.tick);
    const b = place(server.current(1), server.tick);
    if (b.at - 0.3 > crossing.exit) cleared = true;
    if (!cleared && a.at + 2 > road.entry) throw new Error('Failure to yield');
  }
  expect(cleared).toBe(true);
  expect(place(server.current(0), server.tick).at).toBeGreaterThan(road.exit);
});
