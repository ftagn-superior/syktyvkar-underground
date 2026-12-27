import type { City } from './graph.js';
import {
  acceleration,
  bodies,
  HZ,
  LEAD,
  locate,
  PERIOD,
  place,
  pose,
  type Kind,
  type Plan,
  type Pose,
} from './plan.js';
import { decode, type Packet } from './wire.js';

export class ServerClock {
  private offsets: number[] = [];
  private offset = 0;
  private last = 0;
  get ready() {
    return this.offsets.length > 0;
  }
  // Local send/receive times in ms. The server echoes the request immediately.
  sample(sent: number, received: number, serverTick: number) {
    if (received < sent) return;
    this.offsets.push((serverTick * 1000) / HZ - (sent + received) / 2);
    if (this.offsets.length > 64) this.offsets.shift();
    this.offset = this.offsets.reduce((sum, n) => sum + n, 0) / this.offsets.length;
  }
  estimate(localMs: number) {
    if (this.ready) this.last = Math.max(this.last, ((localMs + this.offset) * HZ) / 1000);
    return this.last;
  }
}

export interface Actor {
  id: number;
  kind: Kind;
  parts: Pose[];
}
// The constant-speed leg is known at receipt. Cache its origin, never an
// integrated position from the previous frame.
class Track {
  plan: Plan;
  actor: Actor;
  head: Pose;
  duration = 0;
  cruiseAt = 0;

  constructor(p: Plan) {
    this.plan = p;
    this.actor = { id: p.id, kind: p.kind, parts: bodies[p.kind].offsets.map(() => pose()) };
    this.head = this.actor.parts[0];
    this.activate(p);
  }

  activate(p: Plan) {
    this.plan = p;
    this.duration = (p.target - p.speed) / acceleration(p);
    this.cruiseAt = p.at + (p.speed + p.target) * 0.5 * this.duration;
  }
}

export class TrafficClient {
  private city: City;
  private epoch = -1;
  private through = -1;
  private tracks: Track[] = [];
  private pending: Plan[] = [];
  private reorder = new Map<number, Packet>();
  private frame: Actor[] = [];
  tick = -1;

  constructor(city: City) {
    this.city = city;
  }

  receive(data: Uint8Array) {
    const packet = decode(this.city, data);
    const { epoch, tick, snapshot } = packet;
    if (epoch < this.epoch || (epoch === this.epoch && tick <= this.through)) return;
    if (epoch > this.epoch) {
      this.epoch = epoch;
      this.through = this.tick = -1;
      this.pending = [];
      this.tracks = [];
      this.frame = [];
      this.reorder.clear();
    }
    if (snapshot) {
      this.pending = [];
      this.tracks = [];
      this.frame = [];
      for (const plan of packet.plans) {
        const { id } = plan;
        if (this.tracks[id]) {
          this.pending.push(plan);
          continue;
        }
        if (id !== this.tracks.length) throw new Error('Non-contiguous snapshot');
        const track = new Track(plan);
        this.tracks.push(track);
        this.frame.push(track.actor);
      }
      // Deltas then arrive in tick order with the same fixed lead.
      this.pending.sort((a, b) => a.start - b.start);
      this.through = tick;
      this.tick = Math.max(this.tick, tick);
      for (const t of this.reorder.keys()) if (t <= tick) this.reorder.delete(t);
    } else this.reorder.set(tick, packet);
    // A snapshot can arrive later than its first deltas, or mid-period.
    while (this.through >= 0) {
      const next = this.through - (this.through % PERIOD) + PERIOD;
      const delta = this.reorder.get(next);
      if (!delta) break;
      for (const plan of delta.plans) this.pending.push(plan);
      this.reorder.delete(next);
      this.through = next;
    }
  }

  get horizon() {
    return this.through < 0 ? -1 : this.through - (this.through % PERIOD) + PERIOD + LEAD - 1;
  }

  // The returned frame is reused. Never guess across a gap in the stream.
  sample(requested: number) {
    const tick = (this.tick = Math.max(this.tick, Math.min(requested, this.horizon)));
    while (this.pending.length && this.pending[0].start <= tick) {
      const p = this.pending.shift()!;
      this.tracks[p.id].activate(p);
    }
    for (let i = 0; i < this.tracks.length; i++) {
      const { plan, actor, head, duration, cruiseAt } = this.tracks[i];
      const elapsed = (tick - plan.start) / HZ;
      if (elapsed >= duration) {
        head.speed = plan.target;
        locate(plan.route, cruiseAt + plan.target * (elapsed - duration), head);
      } else place(plan, tick, 0, head);
      for (let j = 1; j < actor.parts.length; j++) {
        const part = actor.parts[j];
        locate(plan.route, head.at - bodies[plan.kind].offsets[j], part);
        part.speed = head.speed;
      }
    }
    return this.frame;
  }

  nearby(x: number, z: number, radius: number) {
    return this.frame.filter((a) =>
      a.parts.some((p) => (p.x - x) ** 2 + (p.z - z) ** 2 <= radius * radius),
    );
  }
}
