import type { City } from './graph.js';
import {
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
interface Track {
  plan: Plan;
  pending: Plan[];
  actor: Actor;
}

export class TrafficClient {
  private city: City;
  private epoch = -1;
  private through = -1;
  private tracks: Track[] = [];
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
      this.tracks = [];
      this.frame = [];
      this.reorder.clear();
    }
    if (snapshot) {
      this.tracks = [];
      this.frame = [];
      for (const plan of packet.plans) {
        const { id, kind } = plan;
        const existing = this.tracks[id];
        if (existing) {
          existing.pending.push(plan);
          continue;
        }
        if (id !== this.tracks.length) throw new Error('Non-contiguous snapshot');
        const actor = { id, kind, parts: bodies[kind].offsets.map(() => pose()) };
        this.tracks.push({ plan, pending: [], actor });
        this.frame.push(actor);
      }
      this.through = tick;
      this.tick = Math.max(this.tick, tick);
      for (const t of this.reorder.keys()) if (t <= tick) this.reorder.delete(t);
    } else this.reorder.set(tick, packet);
    // A snapshot can arrive later than its first deltas, or mid-period.
    while (this.through >= 0) {
      const next = this.through - (this.through % PERIOD) + PERIOD;
      const delta = this.reorder.get(next);
      if (!delta) break;
      for (const plan of delta.plans) this.tracks[plan.id].pending.push(plan);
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
    for (let i = 0; i < this.tracks.length; i++) {
      const track = this.tracks[i];
      while (track.pending.length && track.pending[0].start <= tick)
        track.plan = track.pending.shift()!;
      const { plan, actor } = track;
      const head = place(plan, tick, 0, actor.parts[0]);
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
