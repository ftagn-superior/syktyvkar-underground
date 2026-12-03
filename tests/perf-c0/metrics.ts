export const scenarioLayers = {
  c0: ['sky-clear', 'terrain', 'cloud-deck', 'precipitation', 'transparent'],
  effects: ['cloud-deck', 'precipitation', 'transparent'],
  standard: ['terrain', 'terrain-near', 'terrain-far'],
} as const;
export const standardTarget = { x: 45, y: 0, z: 35 };
export type Scenario = keyof typeof scenarioLayers;
export type Layer = (typeof scenarioLayers)[Scenario][number];
export type Variant = 'baseline' | Layer | 'terrain-order-default';
export type TerrainLod = 'terrain-near' | 'terrain-far';
export type DrawingLayer = Exclude<Layer, 'sky-clear' | TerrainLod> | 'opaque' | 'internal';
export type Scope = 'frame' | 'default-clear' | 'cloud-group';

export function matchesLayer(
  draw: { layer: DrawingLayer; terrain?: TerrainLod },
  variant: Variant,
): boolean {
  return draw.layer === variant || draw.terrain === variant;
}

export type Rect = { left: number; top: number; right: number; bottom: number };

/** Coordinates are normalized to the viewport. This counts AABB coverage, without depth testing. */
export function coverage(rectangles: readonly Rect[], columns = 96, rows = 60) {
  const grid = new Uint32Array(columns * rows);
  const clip = (value: number, limit: number) => Math.min(limit, Math.max(0, Math.ceil(value)));
  for (const rect of rectangles) {
    // Count grid sample centers that are inside each rectangle.
    const left = clip(rect.left * columns - 0.5, columns);
    const right = clip(rect.right * columns - 0.5, columns);
    const top = clip(rect.top * rows - 0.5, rows);
    const bottom = clip(rect.bottom * rows - 0.5, rows);
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) grid[y * columns + x]++;
  }
  let covered = 0;
  let overlapping = 0;
  let sum = 0;
  for (const n of grid) {
    sum += n;
    covered += Number(n > 0);
    overlapping += Number(n > 1);
  }
  return {
    columns,
    rows,
    rectangles: rectangles.length,
    meanAabbsPerCell: sum / grid.length,
    coveredPercent: (100 * covered) / grid.length,
    overlapPercent: (100 * overlapping) / grid.length,
  };
}

export function distribution(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return {
    n: sorted.length,
    min: sorted[0] ?? null,
    p50: quantile(0.5) ?? null,
    p95: quantile(0.95) ?? null,
    max: sorted.at(-1) ?? null,
  };
}

export function bracketDelta(startMs: number | null, offMs: number | null, endMs: number | null) {
  if (startMs === null || offMs === null || endMs === null) return null;
  const baselineMs = (startMs + endMs) / 2;
  return { baselineMs, offMs, deltaMs: baselineMs - offMs, baselineDriftMs: endMs - startMs };
}

export function layerOrder(active: readonly Layer[], repeat: number): Variant[] {
  return ['baseline', ...(repeat % 2 === 0 ? active : [...active].reverse()), 'baseline'];
}
