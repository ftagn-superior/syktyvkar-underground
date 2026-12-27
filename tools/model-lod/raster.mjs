// Orthographic CPU z-buffer. All LODs share the bounds and sampling grid of
// the detailed input. No vendor-dependent multisample locations or readbacks.
import { axes, bounds, cross, dot, normal, srgb, sub, unit } from './math.mjs';
export const directions = Array.from({ length: 8 }, (_, i) => (i * Math.PI) / 4);
export const views = [...directions.map((a) => [a, 0]), [0, Math.PI / 2]];
export const sizes = [168, 96, 32];
const sun = unit([0.46, 0.86, 0.27]);
export function lighting(f) {
  const n = unit(normal(...f.v.map((v) => v.p)));
  return f.v.map((q) => {
    const power = 0.53 + 0.57 * Math.max(0, dot(q.n ?? n, sun)) + 0.095 * (q.n ?? n)[1];
    return [...axes.map((i) => srgb(q.c[i] * power + q.light[i])), q.c[3]];
  });
}
export function camera(faces, [a, h]) {
  const right = [Math.cos(a), 0, -Math.sin(a)];
  const eye = [Math.sin(a) * Math.cos(h), Math.sin(h), Math.cos(a) * Math.cos(h)];
  const up = cross(eye, right);
  const project = (p) => [dot(p, right), dot(p, up), dot(p, eye)];
  const { size, center } = bounds(faces.flatMap((f) => f.v.map((q) => project(q.p))));
  const span = Math.max(size[0], size[1]);
  return (p, n) => {
    const [x, y, z] = sub(project(p), center);
    return [n * (0.5 + x / span), n * (0.5 + y / span), z];
  };
}

function raster(faces, project, n, shaded) {
  const depth = new Float64Array(n * n).fill(-Infinity);
  const owner = new Int32Array(n * n).fill(-1);
  const rgb = shaded ? new Uint8Array(3 * n * n).fill(242) : null;
  const glass = [];
  function draw(f, id, blend) {
    const [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] = f.v.map((q) => project(q.p, n));
    const dx = bx - ax,
      dy = by - ay,
      ex = cx - ax,
      ey = cy - ay;
    const area = dx * ey - dy * ex;
    if (area < 1e-10) return;
    if (!blend && f.v.every((q) => q.c[3] === 0)) return;
    if (shaded && !blend && f.v.some((q) => q.c[3] < 1)) {
      glass.push(id);
      return;
    }
    const l = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)),
      r = Math.min(n - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    const b = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)),
      t = Math.min(n - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    if (l > r || b > t) return;
    const colors = shaded ? lighting(f) : null;
    for (let y = b; y <= t; y++)
      for (let x = l; x <= r; x++) {
        const u = ((x + 0.5 - ax) * ey - (y + 0.5 - ay) * ex) / area;
        const v = ((y + 0.5 - ay) * dx - (x + 0.5 - ax) * dy) / area;
        const w = 1 - u - v;
        if (u < -1e-9 || v < -1e-9 || w < -1e-9) continue;
        const z = az * w + bz * u + cz * v,
          i = (n - y - 1) * n + x;
        if (z <= depth[i]) continue;
        if (colors) {
          const [p, q, s] = colors;
          const alpha = blend ? p[3] * w + q[3] * u + s[3] * v : 1;
          if (alpha <= 0) continue;
          for (let j = 0; j < 3; j++) {
            const k = 3 * i + j;
            rgb[k] = Math.round((p[j] * w + q[j] * u + s[j] * v) * alpha + rgb[k] * (1 - alpha));
          }
        }
        depth[i] = z;
        owner[i] = id;
      }
  }
  faces.forEach((f, i) => draw(f, i, false));
  for (const id of glass) draw(faces[id], id, true);
  return { owner, rgb };
}

// Visibility is deliberately independent of the comparison buffer. Count
// projected area and exposed contour, treating the first pane as the exterior.
export function visibility(shells) {
  const faces = shells.flatMap((s) => s.faces);
  const ids = shells.flatMap((s, id) => s.faces.map(() => id));
  const hits = new Uint32Array(faces.length);
  const area = new Uint32Array(shells.length),
    rim = new Uint32Array(shells.length);
  const n = 384;
  const probes = [...views, ...directions.map((a) => [a + Math.PI / 8, 0.54])];
  for (const view of probes) {
    const { owner } = raster(faces, camera(faces, view), n, false);
    for (let i = 0; i < owner.length; i++) {
      const id = ids[owner[i]];
      if (id === undefined) continue;
      hits[owner[i]]++;
      area[id]++;
      if (
        i % n === 0 ||
        i % n === n - 1 ||
        i < n ||
        i >= n * (n - 1) ||
        owner[i - 1] < 0 ||
        owner[i + 1] < 0 ||
        owner[i + n] < 0 ||
        owner[i - n] < 0
      )
        rim[id]++;
    }
  }
  let start = 0;
  return shells.map((s, i) => {
    const exposure = hits.subarray(start, start + s.faces.length);
    start += s.faces.length;
    return { area: area[i], rim: rim[i], exposure };
  });
}

export function render(faces, project, size, aa = 4) {
  // Leave room for simplifications that extend beyond the reference.
  const pad = Math.ceil(size * 0.06);
  const pixels = size * aa;
  size += 2 * pad;
  const n = size * aa;
  const padded = (p) => {
    const [x, y, z] = project(p, pixels);
    return [x + pad * aa, y + pad * aa, z];
  };
  const { owner, rgb } = raster(faces, padded, n, true);
  const data = new Uint8Array(size * size * 3),
    mask = new Float32Array(size * size);
  const samples = aa * aa;
  for (let i = 0; i < size * size; i++) {
    const left = (i % size) * aa,
      top = Math.floor(i / size) * aa;
    let r = 0,
      g = 0,
      b = 0,
      count = 0;
    for (let dy = 0; dy < aa; dy++)
      for (let dx = 0; dx < aa; dx++) {
        const j = (top + dy) * n + left + dx;
        r += rgb[j * 3];
        g += rgb[j * 3 + 1];
        b += rgb[j * 3 + 2];
        count += Number(owner[j] >= 0);
      }
    mask[i] = count / samples;
    data[i * 3] = Math.round(r / samples);
    data[i * 3 + 1] = Math.round(g / samples);
    data[i * 3 + 2] = Math.round(b / samples);
  }
  return { size, data, mask };
}

export function difference(a, b) {
  let area = 0,
    delta = 0,
    union = 0,
    color = 0;
  for (let i = 0; i < a.mask.length; i++) {
    area += a.mask[i];
    union += Math.max(a.mask[i], b.mask[i]);
    delta += Math.abs(a.mask[i] - b.mask[i]);
    for (let j = 3 * i; j < 3 * i + 3; j++) color += Math.abs(a.data[j] - b.data[j]);
  }
  return {
    area,
    delta,
    union,
    color,
    silhouette: area ? (100 * delta) / area : delta ? 100 : 0,
    rgb: union ? (100 * color) / (3 * 255 * union) : 0,
  };
}
