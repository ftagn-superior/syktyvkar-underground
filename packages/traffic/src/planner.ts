import { green, wrap, type City, type Junction, type Route } from './graph.js';
import { bodies, HZ, LEAD, motion, PERIOD, type Plan } from './plan.js';
import { dimensions } from './spawn.js';

export interface Obstacle {
  route: Route;
  at: number;
}
interface Queue {
  occupied?: number;
  winner?: number;
  score: number;
  requests: Driver[];
}

class Driver {
  plan: Plan;
  at: number;
  speed = 0;
  front: number;
  rear: number;
  gap: number;
  // q is the first position attainable at rest under full braking.
  q = 0;
  room = 0;
  step: number;
  leader!: Driver;
  lap = 0;
  gateIndex = 0;
  entry = Infinity;
  exit = Infinity;
  granted = false;
  waitingSince?: number;
  stopIndex = 0;
  stopAt = Infinity;
  depart = Infinity;

  constructor(p: Plan) {
    this.plan = p;
    this.at = p.at;
    const { front, rear } = dimensions(p.kind);
    this.front = front;
    this.rear = rear;
    this.gap = p.kind === 'person' ? 0.55 : 2;
    const { accel, brake } = bodies[p.kind];
    // dq/dt <= limit * (1 + acceleration/braking), even mid-ramp.
    this.step = (p.route.limit * (1 + accel / brake) * PERIOD) / HZ + 1e-6;
    if (p.route.gates.length) this.nextGate();
    if (p.kind === 'bus' && p.route.stops.length) this.nextStop();
  }

  get gate() {
    return this.plan.route.gates[this.gateIndex];
  }

  nextGate() {
    const { gates, length } = this.plan.route;
    const at = this.exit === Infinity ? this.at : this.exit;
    this.gateIndex = gates.findIndex((g) => g.entry > wrap(at, length) + 1e-7);
    if (this.gateIndex < 0) this.gateIndex = 0;
    const g = this.gate;
    this.entry = at + wrap(g.entry - at, length);
    this.exit = this.entry + g.exit - g.entry;
    this.granted = false;
    this.waitingSince = undefined;
  }

  nextStop() {
    const { stops, length } = this.plan.route;
    const at = this.stopAt === Infinity ? this.at : this.stopAt;
    this.stopIndex = stops.findIndex((s) => s.at > wrap(at, length) + 1e-7);
    if (this.stopIndex < 0) this.stopIndex = 0;
    const next = stops[this.stopIndex].at;
    const distance = wrap(next - at, length);
    this.stopAt = at + (distance < 1e-7 ? length : distance);
    this.depart = Infinity;
  }

  forecast(tick: number) {
    motion(this.plan, tick, this);
    this.q = this.at + (this.speed * this.speed) / (2 * bodies[this.plan.kind].brake);
    if (this.granted && this.at - this.rear > this.exit) this.nextGate();
    if (this.stopAt - this.q <= this.step && this.speed === 0) {
      const stop = this.plan.route.stops[this.stopIndex];
      if (this.depart === Infinity) this.depart = tick + Math.ceil(stop.dwell * HZ);
      if (tick >= this.depart) this.nextStop();
    }
  }

  // Arrival assuming free acceleration. Admission below protects the run to the line.
  arrivalTime() {
    const d = this.entry - this.front - this.at;
    const { limit } = this.plan.route;
    const a = bodies[this.plan.kind].accel;
    const v = Math.min(limit, Math.sqrt(this.speed * this.speed + 2 * a * Math.max(0, d)));
    return (
      (v - this.speed) / a + Math.max(0, d - (v * v - this.speed * this.speed) / (2 * a)) / limit
    );
  }

  exitFree() {
    // Reserve room downstream even if the whole group ahead has to stop.
    let required = this.exit + this.rear;
    let car: Driver = this;
    do {
      required += car.front + car.gap;
      const next: Driver = car.leader;
      required -= car.lap;
      if (next === this) return true;
      if (!next.granted || next.gate !== this.gate)
        return next.q - next.rear >= required + this.step;
      required += next.rear;
      car = next;
    } while (true);
  }

  request(queues: Map<Junction, Queue>, tick: number, obstacle?: Obstacle) {
    const { route, kind } = this.plan;
    this.room = this.leader.q + this.lap - this.leader.rear - this.gap - this.front - this.q;
    if (obstacle?.route === route) {
      this.room = Math.min(
        this.room,
        wrap(obstacle.at - this.at, route.length) - this.front - this.gap - (this.q - this.at),
      );
    }
    const distance = this.entry - this.front - this.q;
    if (this.granted || distance > this.step) return;
    const { junction, flow, priority } = this.gate;
    this.waitingSince ??= tick;
    const time = tick / HZ;
    if (
      !green(junction, this.gate, time) ||
      !green(junction, this.gate, time + this.arrivalTime() + 1 / HZ)
    )
      return;
    const run = route.limit ** 2 / (2 * bodies[kind].brake);
    if (this.room < distance + run + this.step + this.gap || !this.exitFree()) return;
    const queue = queues.get(junction)!;
    const score = priority + (tick - this.waitingSince) / HZ;
    if (score > queue.score) {
      queue.score = score;
      queue.winner = flow;
    }
    queue.requests.push(this);
  }

  decide(tick: number): Plan | undefined {
    // All actors use the same braking rate on one route. If a follower is
    // gaining, its real clearance is at least the clearance between q's.
    const gateClear = this.granted || this.entry - this.front - this.q > this.step;
    const buffer = this.plan.target === 0 ? this.gap : 0;
    const go = gateClear && this.room > this.step + buffer && this.stopAt - this.q > this.step;
    const target = go ? this.plan.route.limit : 0;
    if (target === this.plan.target) return;
    this.plan = { ...this.plan, at: this.at, speed: this.speed, start: tick, target };
    return this.plan;
  }
}

export class Planner {
  tick = 0;
  private drivers: Driver[];
  private queues = new Map<Junction, Queue>();
  private timelines: Plan[][];
  private block?: Obstacle;

  constructor(city: City, initial: Plan[]) {
    this.timelines = initial.map((p) => [p]);
    this.drivers = initial.map((p, i) => {
      if (p.id !== i || p.start !== LEAD || p.speed !== 0)
        throw new Error('Expected initial fleet in id order');
      return new Driver(p);
    });
    for (const j of city.junctions) this.queues.set(j, { score: -Infinity, requests: [] });
    for (const route of city.routes) {
      const line = this.drivers.filter((d) => d.plan.route === route).sort((a, b) => a.at - b.at);
      for (const [i, d] of line.entries()) {
        d.leader = line[(i + 1) % line.length];
        if (i === line.length - 1) d.lap = route.length;
      }
    }
  }

  get obstacle() {
    return this.block;
  }

  // Refuse to materialise a player inside a body, a junction, or a committed
  // braking distance. The caller can choose another point without teleporting traffic.
  setObstacle(obstacle?: Obstacle) {
    if (obstacle) {
      const { route, at } = obstacle;
      if (route.type !== 'road' || !(at >= 0 && at < route.length)) return false;
      const clearance = route.limit ** 2 / (2 * bodies.car.brake) + 20;
      if (route.gates.some((g) => at >= g.entry - 5 && at <= g.exit + clearance)) return false;
      for (const d of this.drivers)
        if (d.plan.route === route) {
          const ahead = motion(d.plan, this.tick + LEAD + PERIOD, { at: 0, speed: 0 });
          const current = motion(this.current(d.plan.id), this.tick, { at: 0, speed: 0 });
          const distance = wrap(at - current.at, route.length);
          if (
            distance > route.length - d.rear - d.gap ||
            distance <=
              ahead.at -
                current.at +
                ahead.speed ** 2 / (2 * bodies.car.brake) +
                d.front +
                d.gap +
                d.step
          )
            return false;
        }
    }
    this.block = obstacle;
    return true;
  }

  current(id: number) {
    return this.timelines[id][0];
  }
  snapshot() {
    return this.timelines.flat();
  }

  step(): Plan[] {
    this.tick++;
    const changes: Plan[] = [];
    if (this.tick % PERIOD) return changes;
    const start = this.tick + LEAD;
    for (const q of this.queues.values()) {
      q.occupied = q.winner = undefined;
      q.score = -Infinity;
      q.requests.length = 0;
    }
    for (const d of this.drivers) {
      const plans = this.timelines[d.plan.id];
      while (plans.length > 1 && plans[1].start <= this.tick) plans.shift();
      d.forecast(start);
      if (d.granted) this.queues.get(d.gate.junction)!.occupied = d.gate.flow;
    }
    for (const d of this.drivers) d.request(this.queues, start, this.block);
    for (const queue of this.queues.values()) {
      // Stop extending the current platoon when an older conflicting flow wins.
      if (queue.occupied !== undefined && queue.occupied !== queue.winner) continue;
      for (const d of queue.requests) if (d.gate.flow === queue.winner) d.granted = true;
    }
    for (const d of this.drivers) {
      const plan = d.decide(start);
      if (plan) {
        this.timelines[plan.id].push(plan);
        changes.push(plan);
      }
    }
    return changes;
  }
}
