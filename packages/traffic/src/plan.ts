import { wrap, type Route } from './graph.js';

export const HZ = 60;
export const LEAD = 30;
export const PERIOD = 6;

export const bodies = {
  car: { length: 4, width: 1.9, offsets: [0], accel: 2.4, brake: 3.2 },
  bus: { length: 8, width: 2.4, offsets: [0, 8.5], accel: 1.6, brake: 3.2 },
  train: { length: 13, width: 2.8, offsets: [0, 14, 28, 42], accel: 1, brake: 1.5 },
  person: { length: 0.6, width: 0.6, offsets: [0], accel: 1.5, brake: 2 },
} as const;
export type Kind = keyof typeof bodies;
export interface Plan {
  id: number;
  kind: Kind;
  route: Route;
  start: number;
  at: number;
  speed: number;
  target: number;
}

export interface Pose {
  x: number;
  z: number;
  dx: number;
  dz: number;
  speed: number;
  at: number;
}
export function pose(): Pose {
  return { x: 0, z: 0, dx: 0, dz: 0, speed: 0, at: 0 };
}

export function acceleration(p: Plan) {
  return p.target >= p.speed ? bodies[p.kind].accel : -bodies[p.kind].brake;
}

// Integral of a linear speed ramp followed by a constant-speed leg.
// Keep the unwrapped coordinate for queues, lap changes and negative trailer offsets.
export function motion(p: Plan, tick: number, out: Pick<Pose, 'at' | 'speed'>) {
  const t = Math.max(0, (tick - p.start) / HZ);
  const delta = p.target - p.speed;
  const rate = acceleration(p);
  const duration = delta / rate;
  const ramp = Math.min(t, duration);
  out.speed = t >= duration ? p.target : p.speed + rate * ramp;
  out.at = p.at + (p.speed + out.speed) * 0.5 * ramp + p.target * (t - ramp);
  return out;
}

export function locate(route: Route, at: number, out: Pose) {
  const s = wrap(at, route.length);
  const segments = route.segments;
  let index = route.firstSegment[Math.floor(s / route.stride)] ?? segments.length - 1;
  while (segments[index].end <= s && index + 1 < segments.length) index++;
  const seg = segments[index];
  out.x = seg.x + seg.dx * (s - seg.at);
  out.z = seg.z + seg.dz * (s - seg.at);
  out.dx = seg.dx;
  out.dz = seg.dz;
  out.at = at;
  return out;
}

export function place(p: Plan, tick: number, offset = 0, out = pose()) {
  motion(p, tick, out);
  return locate(p.route, out.at - offset, out);
}
