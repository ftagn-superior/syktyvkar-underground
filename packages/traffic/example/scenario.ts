import { compileCity } from '../src/graph.js';
import { populate } from '../src/spawn.js';
import { type Kind } from '../src/plan.js';
import { ringFile } from './ring.js';

export const city = compileCity(ringFile());
export const SEED = 267;
export function scenario(count = 500, seed = SEED) {
  const fleet: Kind[][] = city.routes.map(() => []);
  const weights = [0.19, 0.18, 0.1, 0.1, 0.126, 0.152, 0.148, 0.004];
  for (let i = 0; i < count; i++) {
    const scores = weights.map((w, j) => w * (i + 1) - fleet[j].length);
    const index = i === 0 ? 7 : scores.indexOf(Math.max(...scores));
    const kind: Kind =
      index === 7
        ? 'train'
        : index >= 4
          ? 'person'
          : index === 1 && fleet[index].length % 9 === 0
            ? 'bus'
            : 'car';
    fleet[index].push(kind);
  }
  return populate(city, fleet, seed);
}
