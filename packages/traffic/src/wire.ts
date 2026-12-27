import type { City } from './graph.js';
import type { Plan, Kind } from './plan.js';

const kinds: Kind[] = ['car', 'bus', 'train', 'person'];
const HEADER = 9;
const RECORD = 24;
export interface Packet {
  epoch: number;
  tick: number;
  snapshot: boolean;
  plans: Plan[];
}

// The server uses just two targets, rest and the route limit. Preserve double
// precision at the splice so rounding never accumulates between peers.
export function encode(city: City, packet: Packet) {
  const view = new DataView(new ArrayBuffer(HEADER + RECORD * packet.plans.length));
  view.setUint8(0, packet.snapshot ? 1 : 0);
  view.setUint32(1, packet.epoch);
  view.setUint32(5, packet.tick);
  let i = HEADER;
  for (const plan of packet.plans) {
    const route = city.routes.indexOf(plan.route);
    if (
      route < 0 ||
      plan.id < 0 ||
      plan.id > 65535 ||
      (plan.target !== 0 && plan.target !== plan.route.limit)
    )
      throw new Error('Unencodable plan');
    view.setUint16(i, plan.id);
    view.setUint8(i + 2, kinds.indexOf(plan.kind) + (plan.target ? 4 : 0));
    view.setUint8(i + 3, route);
    view.setUint32(i + 4, plan.start);
    view.setFloat64(i + 8, plan.at);
    view.setFloat64(i + 16, plan.speed);
    i += RECORD;
  }
  return new Uint8Array(view.buffer);
}

export function decode(city: City, data: Uint8Array): Packet {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < HEADER || (data.length - HEADER) % RECORD || view.getUint8(0) > 1)
    throw new Error('Malformed traffic packet');
  const plans: Plan[] = [];
  for (let i = HEADER; i < data.length; i += RECORD) {
    const flags = view.getUint8(i + 2);
    const route = city.routes[view.getUint8(i + 3)];
    const speed = view.getFloat64(i + 16);
    const at = view.getFloat64(i + 8);
    if (!route || flags > 7 || !Number.isFinite(at) || !(speed >= 0 && speed <= route.limit + 1e-8))
      throw new Error('Malformed traffic plan');
    plans.push({
      id: view.getUint16(i),
      kind: kinds[flags & 3],
      route,
      start: view.getUint32(i + 4),
      at,
      speed,
      target: flags & 4 ? route.limit : 0,
    });
  }
  return {
    epoch: view.getUint32(1),
    tick: view.getUint32(5),
    snapshot: view.getUint8(0) === 1,
    plans,
  };
}
