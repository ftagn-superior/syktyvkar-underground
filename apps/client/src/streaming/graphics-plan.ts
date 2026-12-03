import { distanceToBoundsXZ, type Bounds, type GraphicsLevel, type Vec3 } from '@su/contracts';
import type { GroupLevelCause } from '../diagnostics/session-history';
export const GRAPHICS_LOD_POLICY = Object.freeze({
  playerRadius: 60,
  promotePixels: 320,
  demotePixels: 240,
});
export const GRAPHICS_STREAMING_POLICY = Object.freeze({
  nearFrameMs: 3,
  nearGateFrameMs: 6,
  nearPauseFrameMs: 12,
  preloadMargin: 125,
  retainMargin: 250,
  releaseMs: 5000,
});
export interface GraphicsArea {
  center: Vec3;
  radius: number;
}
export interface GraphicsVisibility {
  isGraphicsVisible?(bounds: Bounds, margin?: number, atCoverageRevision?: boolean): boolean;
}
/** Camera-backed clients use the complete AABB. Headless callers supply a circular area. */
export function inGraphicsArea(
  bounds: Bounds,
  area: GraphicsArea,
  margin: number,
  graphics: GraphicsVisibility,
  atCoverageRevision = false,
): boolean {
  return graphics.isGraphicsVisible
    ? graphics.isGraphicsVisible(bounds, margin, atCoverageRevision)
    : distanceToBoundsXZ(area.center, bounds) <= area.radius + margin;
}
export interface GraphicsProjection {
  pixels: number;
  visible: boolean;
  nearPlane: boolean;
  pinned?: boolean;
}
/** Forward distance to a complete AABB; input direction is normalized. */
export function rayBoundsDistance(
  origin: Vec3,
  direction: Vec3,
  bounds: Bounds,
  length: number,
): number | undefined {
  let enter = 0,
    leave = length;
  for (const axis of ['x', 'y', 'z'] as const) {
    const d = direction[axis],
      p = origin[axis],
      min = bounds.min[axis],
      max = bounds.max[axis];
    if (Math.abs(d) < 1e-12) {
      if (p < min || p > max) return;
      continue;
    }
    const a = (min - p) / d,
      b = (max - p) / d;
    enter = Math.max(enter, Math.min(a, b));
    leave = Math.min(leave, Math.max(a, b));
    if (enter > leave) return;
  }
  return enter;
}
export function graphicsLevel(
  projection: GraphicsProjection,
  previous?: GraphicsLevel,
): { level: GraphicsLevel; cause: GroupLevelCause } {
  if (!projection.visible) return { level: 'far', cause: 'invisible' };
  if (projection.nearPlane) return { level: 'near', cause: 'near-plane' };
  if (projection.pixels > GRAPHICS_LOD_POLICY.promotePixels)
    return { level: 'near', cause: 'pixels-promote' };
  if (projection.pixels < GRAPHICS_LOD_POLICY.demotePixels)
    return { level: 'far', cause: 'pixels-demote' };
  return { level: previous ?? 'far', cause: 'pixels-hold' };
}
