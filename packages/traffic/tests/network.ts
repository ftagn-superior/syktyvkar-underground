import { Link } from '../example/link.js';
import { putObstacle } from '../example/obstacle.js';
import { city, scenario, SEED } from '../example/scenario.js';
import { Planner } from '../src/planner.js';
import { HZ, PERIOD, place, pose } from '../src/plan.js';
import { encode } from '../src/wire.js';

// Each receiver runs on its own clock. Save unmatched frames by tick, not wall
// time. A third, independent playback of the server log checks both replicas.
export function network(seconds = 120, seed = SEED) {
  const fleet = scenario();
  const server = new Planner(city, fleet);
  const links = [100, 400].map((latency) => new Link(city, latency, seed + latency));
  const history = fleet.map((p) => [p]);
  const frames = new Map<number, Float64Array>();
  const pool: Float64Array[] = [];
  const scratch = pose();
  let joined = 0,
    comparisons = 0,
    maxError = 0,
    maxServerError = 0;
  const previous = [0, 0],
    maxClockMs = [0, 0],
    stalled = [0, 0];
  const sizes: number[] = [],
    bytes: number[][] = [[], []];
  const join = HZ * 8 + 1;
  for (let tick = 1; tick <= seconds * HZ; tick++) {
    const now = (tick * 1000) / HZ;
    if (tick === 20 * HZ && !putObstacle(server)) throw new Error('No obstacle');
    if (tick === 60 * HZ) server.setObstacle();
    const changes = server.step();
    for (const p of changes) history[p.id].push(p);
    // Between decisions neither active nor queued plans change. Inspect every
    // possible snapshot size, including short bursts between whole seconds.
    if (tick % PERIOD === 0)
      sizes.push(
        encode(city, { epoch: 1, tick, snapshot: true, plans: server.snapshot() }).byteLength,
      );
    if (tick < join) continue;
    if (tick === join || tick % PERIOD === 0) {
      const snapshot = tick === join;
      const data = encode(city, {
        epoch: 1,
        tick,
        snapshot,
        plans: snapshot ? server.snapshot() : changes,
      });
      for (const link of links) link.send(data, now);
    }
    for (const [i, link] of links.entries()) {
      const estimate = link.pump(now);
      if (estimate < previous[i]) throw new Error('Clock reversed');
      previous[i] = estimate;
      if (tick % HZ === 0) bytes[i].push(link.bytes);
      if (!link.clock.ready || link.client.tick < 0) continue;
      if (!joined) joined = tick;
      maxClockMs[i] = Math.max(maxClockMs[i], (Math.abs(estimate - tick) * 1000) / HZ);
      if (Math.floor(estimate) > link.client.horizon) stalled[i]++;
      const until = Math.min(Math.floor(estimate), link.client.horizon);
      for (let t = link.client.tick + 1; t <= until; t++) {
        const frame = link.client.sample(t);
        if (frame.length !== fleet.length) throw new Error('Partial snapshot');
        const other = frames.get(t);
        const points = other ?? pool.pop() ?? new Float64Array(fleet.length * 2);
        for (let id = 0; id < frame.length; id++) {
          const { x, z } = frame[id].parts[0];
          if (other) {
            const log = history[id];
            while (log.length > 1 && log[1].start <= t) log.shift();
            place(log[0], t, 0, scratch);
            maxError = Math.max(maxError, Math.hypot(x - points[id * 2], z - points[id * 2 + 1]));
            maxServerError = Math.max(maxServerError, Math.hypot(x - scratch.x, z - scratch.z));
            comparisons++;
          } else {
            points[id * 2] = x;
            points[id * 2 + 1] = z;
          }
        }
        if (other) {
          frames.delete(t);
          pool.push(points);
        } else frames.set(t, points);
      }
    }
  }
  return {
    seed,
    join,
    joined,
    comparisons,
    maxError,
    maxServerError,
    maxClockMs,
    stalled,
    sizes,
    links: links.map((link, i) => ({
      delay: link.latency,
      attempts: link.attempts,
      lost: link.lost,
      bytes: bytes[i].map((n, j) => n - (bytes[i][j - 1] ?? 0)),
    })),
  };
}
