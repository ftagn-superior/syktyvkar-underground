import type { Box } from './format';

export const routes = ['run', 'zoom3', 'zoom30', 'turn', 'houses'] as const;
export type Route = (typeof routes)[number];
export type Pose = { x: number; y: number; z: number; angle: number; zoom: number; fade: boolean };
export type Tracks = Record<Route, Pose[]>;
export const duration = 30;
export const houses = ['1532257419', '56438161', '56438162', '117389703', '85585795'].map(
  (id) => 'osm-way-' + id,
);
export const aspect = 1920 / 1080;
export const sky = [0.74, 0.84, 0.91] as const;
export const sun = [-0.48, 1, 0.36] as const;
export const shadowSize = 2048;
export type Mat = Float32Array<ArrayBuffer>;

// Column-major right-handed view. The camera looks along local -Z.
function viewAt(x: number, y: number, z: number, angle: number, beta: number): Mat {
  const c = Math.cos(angle),
    s = Math.sin(angle),
    h = Math.cos(beta),
    r = Math.sin(beta);
  return new Float32Array([
    s,
    -c * h,
    c * r,
    0,
    0,
    r,
    h,
    0,
    -c,
    -s * h,
    s * r,
    0,
    z * c - x * s,
    (x * c + z * s) * h - y * r,
    -(x * c + z * s) * r - y * h,
    1,
  ]);
}
export function multiply(a: Mat, b: Mat): Mat {
  const result = new Float32Array(16);
  for (let i = 0; i < 16; i++) {
    const row = i % 4,
      col = i - row;
    result[i] =
      a[row] * b[col] +
      a[row + 4] * b[col + 1] +
      a[row + 8] * b[col + 2] +
      a[row + 12] * b[col + 3];
  }
  return result;
}
export function frame(p: Pose) {
  const { x, y, z, angle, zoom } = p;
  const beta = zoom ? Math.PI / 3.15 : Math.PI / 2 + 0.015,
    distance = zoom * 120;
  const eye = [
    x + distance * Math.cos(angle) * Math.sin(beta),
    y + distance * Math.cos(beta),
    z + distance * Math.sin(angle) * Math.sin(beta),
  ] as const;
  const view = viewAt(...eye, angle, beta);
  const n = zoom ? 0.1 : 0.05,
    f = 300 * (zoom || 1),
    scale = zoom ? 1 / (15 * zoom) : 1 / Math.tan(Math.PI / 6);
  const projection = new Float32Array([
    scale / aspect,
    0,
    0,
    0,
    0,
    scale,
    0,
    0,
    0,
    0,
    -(zoom ? 2 : f + n) / (f - n),
    zoom ? 0 : -1,
    0,
    0,
    -(zoom ? f + n : 2 * f * n) / (f - n),
    zoom ? 1 : 0,
  ]);
  const clip = multiply(projection, view);
  const radius = zoom ? Math.hypot(15 * zoom * aspect, (15 * zoom) / Math.cos(beta)) + 75 : 200;
  return { eye, view, projection, clip, radius, p };
}
export type Frame = ReturnType<typeof frame>;

// A fixed light-space grid avoids swimming when only the view rotates.
// Project along the sun onto y=0. Higher surfaces have smaller depth.
export function light(p: Pose) {
  const wide = p.zoom === 30,
    step = wide ? 256 : 32,
    extent = wide ? 2560 : 448;
  const x = Math.round(p.x / step) * step,
    z = Math.round(p.z / step) * step,
    k = 2 / extent;
  const matrix = new Float32Array([
    k,
    0,
    0,
    0,
    -sun[0] * k,
    -sun[2] * k,
    -1 / 128,
    0,
    0,
    k,
    0,
    0,
    -x * k,
    -z * k,
    0,
    1,
  ]);
  return { key: [x, z, extent].join('/'), matrix, x, z, extent };
}
export function planes(m: Mat) {
  const result = [];
  for (let i = 0; i < 3; i++)
    for (const sign of [-1, 1]) {
      result.push([
        m[3] + sign * m[i],
        m[7] + sign * m[i + 4],
        m[11] + sign * m[i + 8],
        m[15] + sign * m[i + 12],
      ]);
    }
  return result;
}
export function visible(box: Box, frustum: number[][]) {
  for (const p of frustum)
    if (
      p[0] * box[p[0] < 0 ? 0 : 3] +
        p[1] * box[p[1] < 0 ? 1 : 4] +
        p[2] * box[p[2] < 0 ? 2 : 5] +
        p[3] <
      0
    )
      return false;
  return true;
}
