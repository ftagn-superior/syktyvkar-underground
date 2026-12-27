export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a, t) => [a[0] * t, a[1] * t, a[2] * t];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const unit = (a) => scale(a, 1 / Math.hypot(...a));
export const normal = (a, b, c) => cross(sub(b, a), sub(c, a));
export const axes = [0, 1, 2];
export function bounds(points) {
  const min = [Infinity, Infinity, Infinity],
    max = min.map((x) => -x);
  for (const p of points)
    for (const i of axes) {
      min[i] = Math.min(min[i], p[i]);
      max[i] = Math.max(max[i], p[i]);
    }
  return { min, max, center: scale(add(min, max), 0.5), size: sub(max, min) };
}
export const linear = (hex) =>
  [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
export const srgb = (v) =>
  Math.round(255 * Math.min(1, v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
export function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
