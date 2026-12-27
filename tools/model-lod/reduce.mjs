import { add, axes, bounds, check, cross, dot, normal, scale, sub, unit } from './math.mjs';
import { shells } from './topology.mjs';
import { visibility } from './raster.mjs';

const triangles = (vertices, part) =>
  vertices.slice(2).map((q, i) => ({ v: [vertices[0], vertices[i + 1], q], part }));
const moved = (q, p) => ({ ...q, p: p.map(Math.fround), n: undefined });

// Detect rings by geometry, independent of authoring names. For an axial
// bevel retain the outer radius and the end planes. Small polygons split
// their radial error between vertices and edges.
function revolved({ faces, part }) {
  const vertices = faces.flatMap((f) => f.v);
  const { center, size } = bounds(vertices.map((q) => q.p));
  for (const axis of axes) {
    const u = (axis + 1) % 3,
      v = (axis + 2) % 3;
    if (Math.abs(size[u] - size[v]) > size[u] * 0.001) continue;
    const levels = [...Map.groupBy(vertices, (q) => q.p[axis])].sort(([a], [b]) => a - b);
    const rings = levels.map(([h, row]) => {
      const unique = [...new Map(row.map((q) => [q.p.join(), q])).values()];
      const radii = unique.map((q) => Math.hypot(q.p[u] - center[u], q.p[v] - center[v]));
      if (unique.length < 6 || Math.max(...radii) - Math.min(...radii) > size[u] * 0.0001)
        return null;
      return { h, row: unique, r: radii[0] };
    });
    if (rings.length < 2 || rings.some((r) => !r || r.row.length !== rings[0].row.length)) continue;
    const n = rings[0].row.length;
    if (n > 256 || faces.length !== n * rings.length * 2 - 4) continue;
    const largest = Math.max(...rings.map((r) => r.r));
    if (rings.length > 2 && rings.some((r) => r.r < largest * 0.7)) continue;
    const results = [];
    for (const count of [32, 24, 16, 12, 10, 8, 6]) {
      if (count > n || (count === n && rings.length === 2)) continue;
      const ring = ({ h, row, r }) => {
        const radius =
          (rings.length === 2 ? r : largest) * (1 + 1.12 * (1 / count ** 2 - 1 / n ** 2));
        return Array.from({ length: count }, (_, i) => {
          const a = (i * Math.PI * 2) / count + Math.PI / 2;
          const p = [...center];
          p[axis] = h;
          p[u] += Math.cos(a) * radius;
          p[v] += Math.sin(a) * radius;
          const nearest = row.reduce((best, q) =>
            dot(sub(q.p, p), sub(q.p, p)) < dot(sub(best.p, p), sub(best.p, p)) ? q : best,
          );
          return moved(nearest, p);
        });
      };
      const a = ring(rings[0]),
        b = ring(rings.at(-1));
      const mesh = [...triangles([...a].reverse(), part), ...triangles(b, part)];
      for (let i = 0; i < count; i++) {
        const j = (i + 1) % count;
        mesh.push(...triangles([a[i], a[j], b[j], b[i]], part));
      }
      results.push({ faces: mesh, loss: (rings.length > 2 ? 0.015 : 0) + 2.5 / count ** 2 });
    }
    if (results.length) return results;
  }
}

// A wall band with recessed panes has two identical horizontal borders.
// Stitch those exact borders. Project the closest parallel surface colour
// (including the pane's light data) onto each segment. At smaller scales
// coalesce straight runs, length-weighting their linear colour.
function band({ faces, part }) {
  const vertices = faces.flatMap((f) => f.v);
  const heights = [...new Set(vertices.map((q) => q.p[1]))].sort((a, b) => a - b);
  if (heights.length !== 2) return;
  const [low, high] = heights;
  const edges = new Map();
  for (const { v } of faces)
    for (let i = 0; i < 3; i++) {
      const a = v[i].p,
        b = v[(i + 1) % 3].p;
      if (!edges.delete(b + ' ' + a)) edges.set(a + ' ' + b, [a, b]);
    }
  const up = (p) => [p[0], high, p[2]];
  const starts = new Map();
  for (const [a, b] of edges.values()) {
    if (a[1] !== b[1]) return;
    if (a[1] !== low) continue;
    if (!edges.has(up(b) + ' ' + up(a)) || starts.has(a.join())) return;
    starts.set(a.join(), [a, b]);
  }
  if (starts.size < 3 || starts.size * 2 !== edges.size) return;
  const panels = [];
  for (const { v } of faces) {
    const [a, b, c] = v.map((q) => q.p);
    const n = unit(normal(a, b, c));
    if (Math.abs(n[1]) > 0.001) continue;
    panels.push({ n, center: scale(add(add(a, b), c), 1 / 3), sample: v[0] });
  }
  const segments = [];
  let pair = starts.values().next().value;
  while (pair) {
    const [a, b] = pair;
    starts.delete(a.join());
    const n = unit(normal(a, b, up(b))),
      mid = scale(add(a, b), 0.5);
    let best = Infinity,
      sample;
    for (const panel of panels)
      if (dot(n, panel.n) > 0.999) {
        const offset = sub(panel.center, mid);
        const distance = dot(offset, offset);
        if (distance < best) {
          sample = panel.sample;
          best = distance;
        }
      }
    if (!sample) return;
    segments.push({ a, b, n, sample, len: Math.hypot(...sub(a, b)) });
    pair = starts.get(b.join());
  }
  if (starts.size || segments.at(-1).b.join() !== segments[0].a.join()) return;
  const stitch = (list) =>
    list.flatMap(({ a, b, sample }) =>
      triangles(
        [a, b, up(b), up(a)].map((p) => moved(sample, p)),
        part,
      ),
    );
  const flat = stitch(segments);
  const runs = [];
  for (const next of segments) {
    const last = runs.at(-1);
    if (last && dot(last.n, next.n) > 0.99999999) {
      const length = last.len + next.len;
      const average = (field) =>
        last.sample[field].map(
          (x, i) => (x * last.len + next.sample[field][i] * next.len) / length,
        );
      last.sample = {
        ...last.sample,
        c: average('c'),
        light: average('light'),
        glow: next.len > last.len ? next.sample.glow : last.sample.glow,
      };
      last.b = next.b;
      last.len = length;
    } else runs.push({ ...next });
  }
  return [
    { faces: flat, loss: 0.04 },
    { faces: stitch(runs), loss: 0.25 },
  ].filter((o, i) => o.faces.length < (i ? flat.length : faces.length));
}

// General fallback. Collapse only manifold edges satisfying the link
// condition. Keep boundary points fixed, preserve winding and never leave
// an isolated half of a closed volume. Rebuild local plane costs per pass.
function collapse({ faces, part, closed }) {
  const points = [],
    byPosition = new Map();
  let tris = faces.map((f) => ({
    corners: f.v,
    ids: f.v.map(({ p }) => {
      if (!byPosition.has(p.join())) byPosition.set(p.join(), points.push(p) - 1);
      return byPosition.get(p.join());
    }),
  }));
  const options = [];
  const volume = (ts) =>
    ts.reduce((sum, t) => {
      const [a, b, c] = t.ids.map((i) => sub(points[i], points[0]));
      return sum + dot(a, cross(b, c));
    }, 0);
  const original = volume(tris);
  const tolerance = Math.max(...bounds(points).size) * 0.003;
  let previous = faces.length;
  while (tris.length > (closed ? 6 : 2)) {
    const incident = points.map(() => []),
      links = points.map(() => new Set()),
      edges = new Map();
    for (const t of tris) {
      t.n = normal(...t.ids.map((i) => points[i]));
      t.plane = unit(t.n);
      for (let i = 0; i < 3; i++) {
        const a = t.ids[i],
          b = t.ids[(i + 1) % 3];
        incident[a].push(t);
        links[a].add(b);
        links[b].add(a);
        const key = Math.min(a, b) * points.length + Math.max(a, b);
        if (edges.has(key)) edges.get(key).count++;
        else edges.set(key, { a, b, count: 1 });
      }
    }
    const locked = new Set();
    for (const { a, b, count } of edges.values())
      if (count !== 2) {
        locked.add(a);
        locked.add(b);
      }
    const candidates = [];
    for (const { a, b, count } of edges.values())
      if (count === 2) {
        if ([...links[a]].filter((i) => links[b].has(i)).length !== 2) continue;
        for (const [from, to] of [
          [a, b],
          [b, a],
        ]) {
          if (locked.has(from)) continue;
          const d = sub(points[to], points[from]);
          if (!closed && incident[from].some((t) => Math.abs(dot(d, t.plane)) > tolerance))
            continue;
          const cost =
            incident[from].reduce((sum, t) => sum + dot(d, t.plane) ** 2, 0) + 0.0001 * dot(d, d);
          candidates.push({ from, to, cost });
        }
      }
    const busy = new Set(),
      merged = new Map();
    for (const { from, to } of candidates.sort((a, b) => a.cost - b.cost)) {
      if (busy.has(from) || busy.has(to) || tris.length - merged.size * 2 <= 6) continue;
      const valid = incident[from].every((t) => {
        if (t.ids.includes(to)) return true;
        const after = normal(...t.ids.map((i) => points[i === from ? to : i]));
        return dot(t.plane, after) > 0.05 * Math.hypot(...after);
      });
      if (!valid) continue;
      merged.set(from, to);
      for (const i of [from, to, ...links[from], ...links[to]]) busy.add(i);
    }
    if (!merged.size) break;
    tris = tris
      .map((t) => ({ ...t, ids: t.ids.map((i) => merged.get(i) ?? i) }))
      .filter((t) => new Set(t.ids).size === 3);
    if (closed && volume(tris) < original * 0.95) break;
    if (tris.length <= previous * 0.8 || tris.length <= 8) {
      const mesh = tris.map((t) => ({
        v: t.corners.map((q, i) => moved(q, points[t.ids[i]])),
        part,
      }));
      options.push({ faces: mesh, loss: Math.min(0.85, 0.02 * (faces.length / tris.length - 1)) });
      previous = tris.length;
    }
  }
  return options;
}

// Reduce small emissive boxes to their exposed lens before sacrificing
// them altogether. Do not use the lens as a closed cover in trimJoints.
function choices(s) {
  if (s.lamp && !s.required && s.closed && s.faces.length === 12) {
    const lens = s.faces[s.exposure.indexOf(Math.max(...s.exposure))];
    const direction = (f) => unit(normal(...f.v.map((q) => q.p)));
    const plane = direction(lens);
    const faces = s.faces.filter((f) => dot(direction(f), plane) > 0.99999);
    if (faces.length === 2) return [{ faces, loss: 0.012 }];
  }
  if (s.faces.length <= 12) return [];
  const specific = s.closed ? revolved(s) : band(s);
  return specific?.length ? specific : collapse(s);
}

// A triangle strictly inside all the half-spaces of a retained convex
// solid cannot be seen. Test after reduction, only within a rigid group,
// and never use glass as a cover. This keeps the visible union sealed.
function trimJoints(items) {
  const covers = [];
  for (const item of items) {
    const { faces } = item.options[0];
    if (
      !item.closed ||
      faces.length < 4 ||
      !faces.length ||
      faces.length > 128 ||
      faces.some((f) => f.v.some((q) => q.c[3] < 1))
    )
      continue;
    const points = faces.flatMap((f) => f.v.map((q) => q.p));
    const { min, max, size } = bounds(points);
    const eps = Math.max(...size) * 1e-6;
    const planes = faces.map((f) => {
      const n = unit(normal(...f.v.map((q) => q.p)));
      return { n, d: dot(n, f.v[0].p) };
    });
    if (planes.some(({ n, d }) => points.some((p) => dot(p, n) > d + eps))) continue;
    covers.push({
      item,
      inside: (p) =>
        axes.every((i) => p[i] > min[i] + eps && p[i] < max[i] - eps) &&
        planes.every(({ n, d }) => dot(n, p) < d - eps),
    });
  }
  return items.flatMap((item) => {
    const others = covers.filter((c) => c.item !== item && c.item.part === item.part);
    return item.options[0].faces.filter(
      (f) => !others.some((c) => f.v.every((q) => c.inside(q.p))),
    );
  });
}

export function simplify(faces, limits) {
  const groups = shells(faces);
  const scores = visibility(groups);
  const items = groups.map((s, i) => {
    const { area, rim, exposure } = scores[i];
    const lamp = s.faces.every((f) => f.v.every((q) => q.light[0] + q.light[1] + q.light[2] > 0));
    const score = area * (lamp ? 9 : 1) + rim * 45;
    return {
      ...s,
      score,
      lamp,
      exposure,
      required: !s.closed && s.faces.length > 12,
      options: [{ faces: s.faces, loss: 0 }],
    };
  });
  // Keep the main shell of each movable part, even in its occluded rest pose.
  for (const [part, set] of Map.groupBy(items, (s) => s.part)) {
    const largest = set.reduce((a, b) => (a.score > b.score ? a : b));
    if (part || largest.score) largest.required = true;
  }
  const visible = items.filter((s) => s.required || s.score);
  let total = visible.reduce((sum, s) => sum + s.faces.length, 0);
  const levels = [faces];
  if (total > Math.min(...limits)) {
    for (const s of visible) {
      s.options.push(...choices(s));
      if (!s.required) s.options.push({ faces: [], loss: 1 });
    }
  }
  for (const limit of limits) {
    while (total > limit) {
      let step,
        best = Infinity;
      for (const item of visible) {
        const [current, next] = item.options;
        if (!next) continue;
        const gain = current.faces.length - next.faces.length;
        check(gain > 0, 'Нарушен порядок упрощения');
        const cost = ((next.loss - current.loss) * Math.max(1, item.score)) / gain;
        if (cost < best) {
          step = item;
          best = cost;
        }
      }
      check(step, 'Бюджет ' + limit + ' слишком мал для основных оболочек и подвижных частей');
      const previous = step.options.shift();
      total += step.options[0].faces.length - previous.faces.length;
    }
    const result = trimJoints(visible);
    check(result.length > 0, 'Пустая сетка после упрощения');
    shells(result);
    levels.push(result);
  }
  return { levels, hidden: faces.length - visible.reduce((sum, s) => sum + s.faces.length, 0) };
}
