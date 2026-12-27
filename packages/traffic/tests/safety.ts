import { city, scenario, SEED } from '../example/scenario.js';
import { putObstacle } from '../example/obstacle.js';
import { green, wrap } from '../src/graph.js';
import { bodies, HZ, LEAD, locate, place, pose, type Pose } from '../src/plan.js';
import { Planner } from '../src/planner.js';

interface Box extends Pose {
  id: number;
  half: number;
  side: number;
}
function separate(a: Box, b: Box) {
  const x = b.x - a.x,
    z = b.z - a.z;
  const c = Math.abs(a.dx * b.dx + a.dz * b.dz),
    s = Math.abs(a.dx * b.dz - a.dz * b.dx);
  return (
    Math.abs(x * a.dx + z * a.dz) > a.half + b.half * c + b.side * s ||
    Math.abs(x * a.dz - z * a.dx) > a.side + b.side * c + b.half * s
  );
}

// Independent broad phase in world space. A bucket contains every rectangle
// whose AABB intersects it. Check both pairs of separating axes, including trailers.
class Contacts {
  private buckets = new Map<number, Box[]>();
  private used: Box[][] = [];
  clear() {
    for (const bucket of this.used) bucket.length = 0;
    this.used.length = 0;
  }
  insert(a: Box, tick: number) {
    const w = Math.abs(a.dx) * a.half + Math.abs(a.dz) * a.side;
    const h = Math.abs(a.dz) * a.half + Math.abs(a.dx) * a.side;
    for (let i = Math.floor((a.x - w) / 12); i <= Math.floor((a.x + w) / 12); i++)
      for (let j = Math.floor((a.z - h) / 12); j <= Math.floor((a.z + h) / 12); j++) {
        const key = i * 65536 + j;
        let bucket = this.buckets.get(key);
        if (!bucket) {
          bucket = [];
          this.buckets.set(key, bucket);
        }
        if (!bucket.length) this.used.push(bucket);
        for (const b of bucket)
          if (a.id !== b.id && !separate(a, b) && !separate(b, a))
            throw new Error('Contact at tick ' + tick + ' ' + JSON.stringify([a, b]));
        bucket.push(a);
      }
  }
}

export const DURATION = 600 * HZ;
export function audit() {
  const fleet = scenario();
  const server = new Planner(city, fleet);
  const boxes = fleet.map(({ id, kind }) =>
    bodies[kind].offsets.map(() => ({
      ...pose(),
      id,
      half: bodies[kind].length / 2,
      side: bodies[kind].width / 2,
    })),
  );
  const contacts = new Contacts();
  const obstacle = { ...pose(), id: -1, half: 0.4, side: 0.4 };
  const changes = new Uint32Array(fleet.length);
  const stationary = new Uint32Array(fleet.length);
  const previous = fleet.slice();
  let maxJump = 0,
    maxAcceleration = 0,
    maxWait = 0,
    signals = 0,
    unsignalled = 0,
    obstacleWait = 0;
  const strides = fleet.map((p) => p.at);
  let leastProgress = Infinity;
  for (let tick = 1; tick <= DURATION; tick++) {
    if (tick === 20 * HZ && !putObstacle(server)) throw new Error('Obstacle placement failed');
    if (tick === 60 * HZ) server.setObstacle();
    for (const p of server.step()) {
      const old = place(previous[p.id], p.start);
      const next = place(p, p.start);
      if (p.start - tick !== LEAD || Math.abs(old.speed - next.speed) > 1e-8)
        throw new Error('Bad splice');
      maxJump = Math.max(maxJump, Math.hypot(old.x - next.x, old.z - next.z));
      changes[p.id]++;
      previous[p.id] = p;
    }
    contacts.clear();
    const block = server.obstacle;
    if (block) {
      locate(block.route, block.at, obstacle);
      contacts.insert(obstacle, tick);
    }
    for (let id = 0; id < fleet.length; id++) {
      const p = server.current(id),
        route = p.route;
      const parts = boxes[id],
        head = parts[0];
      const prev = tick === 1 ? p.at : head.at;
      const v = head.speed;
      place(p, tick, 0, head);
      maxAcceleration = Math.max(maxAcceleration, Math.abs(head.speed - v) * HZ);
      if (head.speed < 0.01) maxWait = Math.max(maxWait, ++stationary[id]);
      else stationary[id] = 0;
      if (tick % (120 * HZ) === 0) {
        leastProgress = Math.min(leastProgress, head.at - strides[id]);
        strides[id] = head.at;
      }
      if (block?.route === route && wrap(block.at - head.at, route.length) < 6 && head.speed === 0)
        obstacleWait = Math.max(obstacleWait, stationary[id]);
      for (let i = 0; i < parts.length; i++) {
        if (i) locate(route, head.at - bodies[p.kind].offsets[i], parts[i]);
        contacts.insert(parts[i], tick);
      }
      const advance = head.at - prev;
      if (advance <= 0) continue;
      const nose = wrap(prev + head.half, route.length);
      for (const g of route.gates) {
        const left = wrap(g.entry - nose, route.length);
        if (left > 0 && left <= advance) {
          const time = (tick - 1 + left / advance) / HZ;
          if (!green(g.junction, g, time))
            throw new Error('Red at ' + time + 's for ' + id + ' / ' + g.junction.id);
          if (g.green) signals++;
          else unsignalled++;
        }
      }
    }
  }
  return {
    seed: SEED,
    ticks: DURATION,
    actors: fleet.length,
    contacts: 0,
    red: 0,
    signals,
    unsignalled,
    maxAcceleration,
    maxJump,
    maxWaitSeconds: maxWait / HZ,
    leastProgressPer120s: leastProgress,
    obstacleWaitSeconds: obstacleWait / HZ,
    maxChanges: Math.max(...changes),
    changes: changes.reduce((a, b) => a + b, 0),
  };
}
