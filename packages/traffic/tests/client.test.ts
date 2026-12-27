import { it, expect } from 'vitest';
import { city, scenario } from '../example/scenario.js';
import { Planner } from '../src/planner.js';
import { TrafficClient } from '../src/client.js';
import { LEAD, PERIOD, place } from '../src/plan.js';
import { decode, encode } from '../src/wire.js';
import { network } from './network.js';

it('matches delayed clients and server on common ticks after a mid-game join', () => {
  const result = network();
  expect(result.comparisons).toBeGreaterThan(3_000_000);
  expect(result.maxError).toBeLessThanOrEqual(0.05);
  expect(result.maxServerError).toBeLessThanOrEqual(0.05);
  expect(Math.max(...result.sizes)).toBeLessThanOrEqual(20000);
  for (const link of result.links) {
    expect(link.lost).toBeGreaterThan(0);
    expect(link.bytes.reduce((a, b) => a + b) / link.bytes.length).toBeLessThanOrEqual(2000);
  }
}, 30000);

it('queues out-of-order deltas, pauses at a gap, and restarts on a new epoch', () => {
  const old = new Planner(city, scenario(100));
  const clients = [new TrafficClient(city), new TrafficClient(city)];
  for (let i = 0; i < 1234; i++) old.step();
  const snapshot = encode(city, {
    epoch: 1,
    tick: old.tick,
    plans: old.snapshot(),
    snapshot: true,
  });
  const send = (tick: number) => encode(city, { epoch: 1, tick, plans: [], snapshot: false });
  clients[0].receive(snapshot);
  clients[0].receive(send(1242));
  clients[1].receive(send(1242));
  clients[1].receive(snapshot);
  for (const c of clients) {
    c.sample(2000);
    expect(c.tick).toBe(1236 + LEAD - 1);
    c.receive(send(1236));
    expect(c.horizon).toBe(1242 + PERIOD + LEAD - 1);
  }
  const fresh = scenario(50, 99);
  const reset = encode(city, { epoch: 2, tick: 0, snapshot: true, plans: fresh });
  for (const c of clients) {
    c.receive(reset);
    c.receive(snapshot);
    c.receive(send(1248));
    expect(c.sample(33)).toHaveLength(50);
    expect(c.sample(33)[0].parts[0]).toEqual(place(fresh[0], 33));
    expect(c.tick).toBe(33);
  }
  expect(clients[0].sample(35)).toEqual(clients[1].sample(35));
});

it('includes a train by its last carriage and validates truncated records', () => {
  const c = new TrafficClient(city);
  const bytes = encode(city, { epoch: 1, tick: 0, snapshot: true, plans: scenario() });
  c.receive(bytes);
  const train = c.sample(31).find((a) => a.kind === 'train')!;
  const tail = train.parts.at(-1)!;
  expect(c.nearby(tail.x, tail.z, 1)).toEqual([train]);
  expect(c.nearby(-9999, -9999, 2)).toEqual([]);
  expect(() => decode(city, bytes.subarray(0, -1))).toThrow();
});

it('does not rewind a predicted frame on a same-epoch resnapshot', () => {
  const server = new Planner(city, scenario(100));
  const client = new TrafficClient(city);
  const refresh = () =>
    client.receive(
      encode(city, { epoch: 1, tick: server.tick, snapshot: true, plans: server.snapshot() }),
    );
  refresh();
  client.sample(34);
  for (let i = 0; i < 12; i++) server.step();
  refresh();
  expect(client.tick).toBe(34);
  expect(client.sample(33)[0].parts[0]).toEqual(place(server.current(0), 34));
});
