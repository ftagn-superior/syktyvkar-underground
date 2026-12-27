import { project } from '../src/graph.js';
import type { Planner } from '../src/planner.js';
import { city } from './scenario.js';

// Try the closest safe point upstream of the central junction.
export function putObstacle(planner: Planner) {
  const route = city.routes[0];
  const base = project(route, [-810, 9]).at;
  for (let i = 0; i < 100; i++) {
    if (planner.setObstacle({ route, at: base + i })) return true;
  }
  return false;
}
