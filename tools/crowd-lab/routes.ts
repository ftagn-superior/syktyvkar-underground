import type { Pedestrian } from './batches';
import { look } from './figure';
import { clips, Move, phaseAt } from './motion';
import { benches, benchX } from './street';

export const capacity = 1000;
export type View = 'street' | 'above' | 'group' | 'close' | 'distant' | 'transition';
const waiting = [Move.Phone, Move.Look, Move.Idle, Move.Look];
const gaits = [Move.Walk, Move.Brisk, Move.Walk, Move.Walk, Move.Run, Move.Walk, Move.Brisk];
const startZ = [4, 3.8, 2, 1, -1.3, 1.9, -0.5, -2.5];
const startX = [-0.68, 1.65, -2.4, 0.64, -0.91, 3.3, 2.4, -2.37];

function route(i: number) {
  const height = look(i, false).height;
  const seat = i % 12 === 2 ? benches[Math.floor(i / 12)] : undefined;
  const walking = seat === undefined && (i % 6 !== 1 || i >= 40);
  const move = gaits[i % gaits.length];
  const clip = clips[move];
  const speed = walking ? (clip.stride / clip.period) * (0.88 + ((i * 29) % 25) * 0.01) : 0;
  const away = i < 8 ? i === 3 || i === 6 : i % 5 < 2;
  const lane = (i * 17) % 13;
  const x =
    seat !== undefined
      ? benchX
      : i < 8
        ? startX[i]
        : i < 40
          ? -2.91 + ((i * 19) % 29) * 0.25
          : lane < 9
            ? -2.82 + lane * 0.91
            : -17.73 + (lane - 9) * 0.81;
  const z =
    seat ??
    (i < 8
      ? startZ[i]
      : i < 40
        ? -2.7 - (i - 8) * 0.89
        : -81 + ((i * 71) % 113) + ((i * 27) % 13) * 0.065);
  const yaw =
    seat !== undefined ? Math.PI / 2 : walking ? (away ? Math.PI : 0) : 0.87 * Math.sin(i * 17);
  return { x, z, yaw, height, seat, move, speed, vz: away ? -speed : speed, offset: i * 0.381966 };
}

// Synthetic traffic only. No path finding, physics or server state enters the renderer.
export class Routes {
  private readonly paths = Array.from({ length: capacity }, (_, i) => route(i));
  private readonly pool: Pedestrian[] = this.paths.map(() => ({
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    move: Move.Idle,
    phase: 0,
  }));
  private people: Pedestrian[] = [];
  setCount(count: number) {
    this.people = this.pool.slice(0, count);
  }

  update(time: number, view: View) {
    for (let i = 0; i < this.people.length; i++) {
      const path = this.paths[i],
        p = this.people[i];
      p.x = path.x;
      p.y = 0;
      p.z = ((((path.z + path.vz * time + 85) % 122) + 122) % 122) - 85;
      p.yaw = path.yaw;
      p.move =
        path.seat !== undefined
          ? Move.Sit
          : path.speed
            ? path.move
            : waiting[(Math.floor(time / 4.5) + i) % 4];
      p.phase = phaseAt(p.move, path.speed * time, path.height, time) + path.offset;
      if (view === 'group' || view === 'distant') {
        p.x = ((i % 8) - 3.5) * 1.12 + 0.19 * Math.sin(i * 3);
        p.z = -Math.floor(i / 8) * 2.12 + 0.15 * Math.sin(i * 7);
        p.yaw = 0.8 * Math.sin(i * 15);
        p.move = i % 6 === 1 ? Move.Phone : i % 5 === 3 ? Move.Look : path.move;
      }
      if (view === 'transition') {
        p.x = 0;
        p.z = 3;
        p.yaw = -0.52;
        p.move = time < 1 ? Move.Idle : Move.Phone;
        p.phase = phaseAt(p.move, 0, path.height, time);
      }
    }
    return this.people;
  }

  velocity(i: number) {
    return this.paths[i].vz;
  }
}
