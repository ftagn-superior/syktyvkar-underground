import { TrafficClient } from '../src/client.js';
import { ringFile } from '../example/ring.js';
import { city } from '../example/scenario.js';
import { PERIOD } from '../src/plan.js';

interface Input {
  first: number;
  frames: number;
  warmup: number;
  packets: number[][];
}
export function replay({ first, frames, warmup, packets }: Input) {
  const client = new TrafficClient(city);
  const bytes = packets.map((p) => Uint8Array.from(p));
  client.receive(bytes[0]);
  const us: number[] = [];
  let i = 0,
    checksum = 0;
  return new Promise<{ us: number[]; checksum: number; state: number[][] }>((resolve, reject) => {
    function frame() {
      if (i && i % PERIOD === 0) client.receive(bytes[i / PERIOD]);
      // Only placement, once per frame on the main thread. Consume the data
      // outside the measured interval, as would the presentation layer.
      const begin = performance.now();
      const actors = client.sample(first + i);
      const duration = performance.now() - begin;
      if (i >= warmup) us.push(Math.round(duration * 1000));
      if (actors.length !== 500 || client.tick !== first + i)
        return reject(new Error('Incomplete frame'));
      for (const actor of actors) for (const p of actor.parts) checksum += p.x + p.z;
      if (++i < frames + warmup) requestAnimationFrame(frame);
      else
        resolve({
          us,
          checksum,
          state: actors.flatMap((a) => a.parts.map((p) => [p.x, p.z, p.dx, p.dz, p.speed])),
        });
    }
    requestAnimationFrame(frame);
  });
}

declare global {
  interface Window {
    ringFile: () => ReturnType<typeof ringFile>;
    replay: typeof replay;
  }
}
window.ringFile = () => JSON.parse(JSON.stringify(ringFile()));
window.replay = replay;
