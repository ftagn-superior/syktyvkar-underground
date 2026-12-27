export type Point = [x: number, z: number];
export type Surface = 'road' | 'walk' | 'rail';
export interface Lane {
  id: string;
  type: Surface;
  line: Point[];
  limit: number;
  next: string[];
}

export interface Approach {
  route: string;
  entry: number;
  exit: number;
  flow: number;
  priority: number;
  green?: [number, number];
}

export interface Junction {
  id: string;
  type: 'junction' | 'crossing';
  cycle?: number;
  offset?: number;
  approaches: Approach[];
}

export interface Stop {
  route: string;
  at: number;
  name: string;
  dwell: number;
}

export interface CityFile {
  lanes: Lane[];
  routes: { id: string; lanes: string[] }[];
  junctions: Junction[];
  stops: Stop[];
}

export interface Segment {
  at: number;
  end: number;
  x: number;
  z: number;
  dx: number;
  dz: number;
}

export interface Route {
  id: string;
  type: Surface;
  length: number;
  limit: number;
  segments: Segment[];
  stride: number;
  firstSegment: Uint32Array;
  gates: (Approach & { junction: Junction })[];
  stops: Stop[];
}

export interface City {
  routes: Route[];
  lanes: Map<string, Lane & { length: number }>;
  junctions: Junction[];
}

export function wrap(s: number, length: number) {
  return s >= 0 && s < length ? s : s - Math.floor(s / length) * length;
}

export function green(junction: Junction, approach: Approach, seconds: number) {
  if (!junction.cycle || !approach.green) return true;
  const phase = wrap(seconds + (junction.offset ?? 0), junction.cycle);
  return phase >= approach.green[0] && phase < approach.green[1];
}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error('Invalid traffic graph: ' + reason);
}

function lengthOf({ line, id }: Lane) {
  check(line.length >= 2 && line.every((p) => p.length === 2 && p.every(Number.isFinite)), id);
  let length = 0;
  for (let i = 1; i < line.length; i++) {
    const d = Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
    check(Number.isFinite(d) && d > 0, id);
    length += d;
  }
  return length;
}

// Arc lengths are indexed once. A route is a closed walk in the directed lane graph.
export function compileCity(file: CityFile): City {
  const lanes: City['lanes'] = new Map();
  for (const lane of file.lanes) {
    check(
      !lanes.has(lane.id) &&
        ['road', 'walk', 'rail'].includes(lane.type) &&
        Number.isFinite(lane.limit) &&
        lane.limit > 0,
      lane.id,
    );
    lanes.set(lane.id, { ...lane, length: lengthOf(lane) });
  }
  for (const lane of lanes.values()) {
    for (const id of lane.next) {
      const next = lanes.get(id);
      const end = lane.line.at(-1)!;
      check(
        next && next.type === lane.type && end[0] === next.line[0][0] && end[1] === next.line[0][1],
        lane.id + ' -> ' + id,
      );
    }
  }

  const used = new Set<string>();
  const byId = new Map<string, Route>();
  check(file.routes.length > 0 && file.routes.length <= 256, 'routes');
  for (const { id, lanes: path } of file.routes) {
    check(!byId.has(id) && path.length, id);
    const segments: Segment[] = [];
    let length = 0,
      limit = Infinity;
    for (let i = 0; i < path.length; i++) {
      const lane = lanes.get(path[i]);
      check(
        lane && !used.has(lane.id) && lane.next.includes(path[(i + 1) % path.length]),
        id + ' / ' + path[i],
      );
      used.add(lane.id);
      limit = Math.min(limit, lane.limit);
      for (let j = 1; j < lane.line.length; j++) {
        const [x, z] = lane.line[j - 1];
        const dx = lane.line[j][0] - x,
          dz = lane.line[j][1] - z;
        const d = Math.hypot(dx, dz);
        segments.push({ at: length, end: length + d, x, z, dx: dx / d, dz: dz / d });
        length += d;
      }
    }
    // Bound the lookup table even for long rail lines. Each entry points at
    // the first segment intersecting the bucket, never a rounded position.
    const stride = Math.max(2, Math.ceil(length / 65536));
    const firstSegment = new Uint32Array(Math.ceil(length / stride));
    for (let bin = 0, index = 0; bin < firstSegment.length; bin++) {
      while (segments[index].end <= bin * stride) index++;
      firstSegment[bin] = index;
    }
    byId.set(id, {
      id,
      type: lanes.get(path[0])!.type,
      length,
      limit,
      segments,
      stride,
      firstSegment,
      gates: [],
      stops: [],
    });
  }
  const ids = new Set<string>();
  for (const junction of file.junctions) {
    const { id, cycle, approaches } = junction;
    check(!ids.has(id) && approaches.length >= 2 && Number.isFinite(junction.offset ?? 0), id);
    ids.add(id);
    for (const a of approaches) {
      const r = byId.get(a.route);
      check(
        r &&
          a.entry >= 0 &&
          a.entry < a.exit &&
          a.exit < r.length &&
          Number.isInteger(a.flow) &&
          Number.isFinite(a.priority),
        id + ' / ' + a.route,
      );
      if (cycle !== undefined) {
        check(
          Number.isFinite(cycle) &&
            a.green &&
            a.green[0] >= 0 &&
            a.green[0] < a.green[1] &&
            a.green[1] <= cycle,
          id + ' phase',
        );
        for (const b of approaches)
          if (a.flow !== b.flow && b.green)
            check(a.green[1] <= b.green[0] || b.green[1] <= a.green[0], id + ' conflicting green');
      } else check(!a.green, id + ' missing cycle');
      r.gates.push({ ...a, junction });
    }
  }
  for (const stop of file.stops) {
    const r = byId.get(stop.route);
    check(
      r &&
        r.type === 'road' &&
        stop.at >= 0 &&
        stop.at < r.length &&
        Number.isFinite(stop.dwell) &&
        stop.dwell > 0,
      stop.name,
    );
    r.stops.push(stop);
  }
  for (const route of byId.values()) {
    route.gates.sort((a, b) => a.entry - b.entry);
    route.stops.sort((a, b) => a.at - b.at);
    for (let i = 0; i < route.gates.length; i++) {
      const g = route.gates[i];
      check(!i || route.gates[i - 1].exit < g.entry, route.id + ' overlapping zones');
      check(
        !route.stops.some((s) => s.at >= g.entry && s.at <= g.exit),
        route.id + ' stop in junction',
      );
    }
  }
  return { lanes, routes: [...byId.values()], junctions: file.junctions };
}

export function project(route: Route, [x, z]: Point) {
  let nearest = Infinity,
    at = 0;
  for (const s of route.segments) {
    const d = Math.max(0, Math.min(s.end - s.at, (x - s.x) * s.dx + (z - s.z) * s.dz));
    const distance = Math.hypot(x - s.x - d * s.dx, z - s.z - d * s.dz);
    if (distance < nearest) {
      nearest = distance;
      at = s.at + d;
    }
  }
  return { at: wrap(at, route.length), distance: nearest };
}
