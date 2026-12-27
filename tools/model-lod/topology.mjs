import { cross, dot, sub, check } from './math.mjs';

// Group by shared geometric edges, including across hard normals and colour
// seams. Coincident edges of touching objects can have >2 incident faces.
export function shells(faces) {
  const result = [];
  for (const [part, group] of Map.groupBy(faces, (f) => f.part)) {
    const ids = new Map(),
      edges = new Map();
    const neighbours = group.map(() => []);
    const open = new Set();
    for (const [i, { v }] of group.entries()) {
      const tri = v.map((q) => {
        const key = q.p.join();
        if (!ids.has(key)) ids.set(key, ids.size);
        return ids.get(key);
      });
      for (let j = 0; j < 3; j++) {
        const a = tri[j],
          b = tri[(j + 1) % 3];
        const key = Math.min(a, b) + ',' + Math.max(a, b);
        if (!edges.has(key)) edges.set(key, []);
        edges.get(key).push({ i, forward: a < b });
      }
    }
    for (const edge of edges.values()) {
      if (edge.length !== 2) {
        for (const { i } of edge) open.add(i);
        continue;
      }
      const [a, b] = edge;
      check(a.forward !== b.forward, 'Вывернутая грань на общем ребре у треугольника ' + a.i);
      neighbours[a.i].push(b.i);
      neighbours[b.i].push(a.i);
    }
    const seen = new Set();
    for (let start = 0; start < group.length; start++) {
      if (seen.has(start)) continue;
      const component = [],
        stack = [start];
      let closed = true,
        volume = 0;
      const origin = group[start].v[0].p;
      while (stack.length) {
        const i = stack.pop();
        if (seen.has(i)) continue;
        seen.add(i);
        if (open.has(i)) closed = false;
        const face = group[i];
        component.push(face);
        const [a, b, c] = face.v.map((q) => sub(q.p, origin));
        volume += dot(a, cross(b, c));
        stack.push(...neighbours[i]);
      }
      check(
        !closed || volume > 0,
        'Вывернутая или плоская замкнутая оболочка у треугольника ' + start,
      );
      result.push({ faces: component, closed, part });
    }
  }
  return result;
}
