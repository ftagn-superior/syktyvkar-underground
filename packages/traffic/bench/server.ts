import { city, scenario } from '../example/scenario.js';
import { Planner } from '../src/planner.js';
import { HZ, PERIOD } from '../src/plan.js';
import { encode } from '../src/wire.js';
import { DURATION } from '../tests/safety.js';

export const WARMUP = 60;
export const FRAMES = 240;
export const STARTS = [120, 300, 480];

export function measureServer(seconds: number) {
  const server = new Planner(city, scenario());
  const ns = new Array<number>(DURATION);
  const packets: number[][] = [];
  const first = seconds * HZ;
  for (let i = 0; i < ns.length; i++) {
    const start = process.hrtime.bigint();
    const changes = server.step();
    ns[i] = Number(process.hrtime.bigint() - start);
    const tick = server.tick;
    if (tick >= first && tick <= first + FRAMES + WARMUP && tick % PERIOD === 0) {
      const snapshot = tick === first;
      packets.push(
        Array.from(
          encode(city, { epoch: 1, tick, snapshot, plans: snapshot ? server.snapshot() : changes }),
        ),
      );
    }
  }
  return { ns, packets };
}
