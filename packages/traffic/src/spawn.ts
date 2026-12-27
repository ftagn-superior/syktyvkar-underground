import { wrap, type City, type Route } from './graph.js';
import { bodies, type Kind, type Plan, LEAD } from './plan.js';

export function randomSource(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function dimensions(kind: Kind) {
  const body = bodies[kind];
  const front = body.length / 2;
  return { front, rear: body.offsets.at(-1)! + front };
}

// Divide usable arc length, skipping the initial conflict zones before any reservations exist.
function openSpans(route: Route, padding: number) {
  let start = 0;
  const spans = [];
  for (const g of route.gates) {
    if (g.entry - padding > start) spans.push({ start, length: g.entry - padding - start });
    start = g.exit + padding;
  }
  if (start < route.length) spans.push({ start, length: route.length - start });
  return spans;
}

export function populate(city: City, fleet: Kind[][], seed: number): Plan[] {
  const random = randomSource(seed);
  const plans: Plan[] = [];
  for (const [i, route] of city.routes.entries()) {
    const kinds = fleet[i] ?? [];
    if (!kinds.length) continue;
    const maxLength = Math.max(...kinds.map((k) => dimensions(k).rear));
    const spans = openSpans(route, maxLength + 3);
    const step = spans.reduce((sum, s) => sum + s.length, 0) / kinds.length;
    if (step * 0.72 < maxLength + Math.max(...kinds.map((k) => dimensions(k).front)) + 3)
      throw new Error('Insufficient space on ' + route.id);
    for (const [j, kind] of kinds.entries()) {
      if (route.type !== (kind === 'person' ? 'walk' : kind === 'train' ? 'rail' : 'road'))
        throw new Error('Wrong surface for ' + kind);
      let offset = (j + 0.36 + random() * 0.28) * step;
      for (const span of spans) {
        if (offset < span.length) {
          plans.push({
            id: plans.length,
            kind,
            route,
            start: LEAD,
            at: wrap(span.start + offset, route.length),
            speed: 0,
            target: route.limit,
          });
          break;
        }
        offset -= span.length;
      }
    }
  }
  return plans;
}
