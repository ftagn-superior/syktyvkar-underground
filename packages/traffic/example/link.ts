import { ServerClock, TrafficClient } from '../src/client.js';
import { HZ } from '../src/plan.js';
import { randomSource } from '../src/spawn.js';
import type { City } from '../src/graph.js';

// Discrete event transport for the demo, regression and byte accounting.
// Delay is one way. The local origin differs between clients.
export class Link {
  client: TrafficClient;
  clock = new ServerClock();
  latency: number;
  private random: () => number;
  private origin: number;
  private events: { due: number; deliver: () => void }[] = [];
  private nextProbe = 0;
  bytes = 0;
  attempts = 0;
  lost = 0;
  constructor(city: City, latency: number, seed: number) {
    this.client = new TrafficClient(city);
    this.latency = latency;
    this.random = randomSource(seed);
    this.origin = this.random() * 1e6;
  }

  private delay() {
    return this.latency + (this.random() - 0.5) * 100;
  }
  private drop() {
    this.attempts++;
    if (this.random() >= 0.02) return false;
    this.lost++;
    return true;
  }
  send(data: Uint8Array, now: number) {
    const snapshot = data[0] === 1;
    // Duplicate small updates proactively. Model reliable transport's timeout
    // and retransmission if both copies (or the join snapshot) were lost.
    let delivered = false;
    do {
      for (let i = 0; i < (snapshot ? 1 : 2); i++) {
        if (!snapshot) this.bytes += data.byteLength;
        if (this.drop()) continue;
        delivered = true;
        this.events.push({
          due: now + i * 12 + this.delay(),
          deliver: () => this.client.receive(data),
        });
      }
      now += 2 * this.latency + 100;
    } while (!delivered);
  }

  pump(now: number) {
    if (now >= this.nextProbe) {
      const sent = now + this.origin;
      this.nextProbe = now + 500;
      this.bytes += 8;
      if (!this.drop()) {
        const serverTime = now + this.delay();
        const due = serverTime + this.delay();
        this.bytes += 16;
        if (!this.drop())
          this.events.push({
            due,
            deliver: () => this.clock.sample(sent, due + this.origin, (serverTime * HZ) / 1000),
          });
      }
    }
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.due <= now) {
        e.deliver();
        this.events.splice(i, 1);
      }
    }
    return this.clock.estimate(now + this.origin);
  }
}
