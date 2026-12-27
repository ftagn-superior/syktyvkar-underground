import streets from '../../../content/worlds/ring-block/street-details.json' with { type: 'json' };
import network from '../../../content/worlds/ring-block/bus-network/network.json' with { type: 'json' };
import { compileCity, project, type CityFile, type Point, type Surface } from '../src/graph.js';

// Rotate XZ into the street's local axes. All distances are still in metres.
export function local([x, z]: number[]): Point {
  return [(2 * x - z) / Math.sqrt(5), (x + 2 * z) / Math.sqrt(5)];
}

const spine = streets.ways
  .flatMap((w) => w.line.map(local))
  .filter(([x]) => x < 0 || x > 65)
  .sort((a, b) => a[0] - b[0]);
// Opposite carriageways are drawn separately east of the ring.
function axis(x: number) {
  const close = spine.filter((p) => Math.abs(p[0] - x) < 18);
  if (!close.length) return 0;
  const z = close.map((p) => p[1]);
  return (Math.min(...z) + Math.max(...z)) / 2;
}
const xs = [...new Set(spine.map((p) => Math.round(p[0])))];
const west = xs[0],
  east = xs.at(-1)!;
const along = (x: number, d: number): Point => [x, axis(x) + d];

function arc(x: number, z: number, r: number, from: number, to: number, n = 8) {
  const points: Point[] = [];
  for (let i = 0; i <= n; i++) {
    const a = from + ((to - from) * i) / n;
    // Node and Chrome can differ in the last bits of trigonometric
    // functions. Store synthetic vertices at micrometre precision so the
    // two generated input files are identical before compiling any lengths.
    points.push([
      Math.round((x + r * Math.cos(a)) * 1e6) / 1e6,
      Math.round((z + r * Math.sin(a)) * 1e6) / 1e6,
    ]);
  }
  return points;
}

function avenue(d: number): Point[] {
  return [
    ...xs.slice(0, -1).map((x) => along(x, d)),
    ...arc(east, axis(east), d, Math.PI / 2, -Math.PI / 2, 16),
    ...xs
      .slice(1, -1)
      .reverse()
      .map((x) => along(x, -d)),
    ...arc(west, axis(west), d, -Math.PI / 2, (-3 * Math.PI) / 2, 16).slice(0, -1),
  ];
}

function block(l: number, r: number, height: number, radius: number, follow = false): Point[] {
  const a = radius,
    b = height - a,
    t = Math.PI / 2;
  const line: Point[] = [
    [(l + r) / 2, -height],
    ...arc(l + a, -b, a, -t, -2 * t),
    ...arc(l + a, b, a, 2 * t, t),
    [(l + r) / 2, height],
    ...arc(r - a, b, a, t, 0),
    ...arc(r - a, -b, a, 0, -t),
  ];
  return follow ? line.map(([x, z]) => along(x, z)) : line;
}

export function ringFile(): CityFile {
  const file: CityFile = { lanes: [], routes: [], junctions: [], stops: [] };
  function circuit(id: string, type: Surface, limit: number, line: Point[]) {
    const mid = Math.floor(line.length / 2);
    const names = [id + '-a', id + '-b'];
    file.lanes.push(
      { id: names[0], line: line.slice(0, mid + 1), limit, next: [names[1]], type },
      { id: names[1], line: line.slice(mid).concat([line[0]]), limit, next: [names[0]], type },
    );
    file.routes.push({ id, lanes: names });
  }
  const [left, right] = [2, 3].map((i) => local(streets.junctions[i].at)[0]);
  circuit('express', 'road', 10, avenue(9));
  circuit('local', 'road', 8, avenue(14));
  circuit('out', 'road', 8, block(left - 4, right + 4, 170, 32));
  circuit('in', 'road', 8, block(left + 4, right - 4, 162, 24).reverse());
  const [a, b, c, d] = [16, 17, 9, 13].map((i) => local(streets.crossings[i].at)[0]);
  const walks: [number, number][] = [
    [a, b],
    [-485, 360],
    [c, d],
  ];
  for (const [i, [l, r]] of walks.entries())
    circuit('walk' + i, 'walk', 1.45, block(l, r, 26, 4, true));
  circuit(
    'rail',
    'rail',
    15,
    block(west - 50, east, 45, 43).map(([x, z]) => [x, z - 278]),
  );
  const { routes } = compileCity(file);
  const main = routes.slice(0, 2);
  for (const stop of network.stops)
    for (const platform of stop.platforms) {
      const point = local(platform.position);
      const { at, distance } = project(main[1], point);
      if (distance <= 12) file.stops.push({ route: 'local', at, name: stop.name, dwell: 6 });
    }

  function conflict(x: number, walk: number | undefined, signal: boolean) {
    const crossing = walk !== undefined;
    const approaches = [];
    for (const road of main)
      for (const side of [-1, 1]) {
        const { at } = project(road, along(x, side * (road === main[0] ? 9 : 14)));
        const half = crossing ? 4 : 9;
        approaches.push({
          route: road.id,
          entry: at - half,
          exit: at + half,
          flow: 0,
          priority: crossing ? 0 : 4,
          green: signal ? ([0, crossing ? 31 : 26] as Point) : undefined,
        });
      }
    for (const other of walk === undefined ? routes.slice(2, 4) : [routes[4 + walk]]) {
      const { at } = project(other, along(x, 0));
      approaches.push({
        route: other.id,
        entry: at - 18,
        exit: at + 18,
        flow: 1,
        priority: crossing ? 6 : 0,
        green: signal ? ([crossing ? 34 : 29, crossing ? 61 : 49] as Point) : undefined,
      });
    }
    file.junctions.push({
      id: 'x' + Math.round(x),
      type: crossing ? 'crossing' : 'junction',
      cycle: signal ? (crossing ? 64 : 52) : undefined,
      offset: Math.round(Math.abs(x) / 23),
      approaches,
    });
  }
  conflict(left, undefined, true);
  conflict(right, undefined, false);
  for (const [i, pair] of walks.entries()) for (const x of pair) conflict(x, i, i !== 1);
  return file;
}
