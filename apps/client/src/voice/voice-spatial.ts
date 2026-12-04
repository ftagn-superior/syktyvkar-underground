import type { Vec3 } from '@su/contracts';
import { validPosition } from '../audio/policy';

export const VOICE_SPATIAL = {
  centerRadius: 0.35,
  fullRadius: 1,
  minDirection: 0.01,
  hemisphereThreshold: 0.1,
  pannerRadius: 10,
} as const;

export type Hemisphere = -1 | 1;
export type VoiceListenerFrame = { listener: Vec3; cameraAngle: number; ramp: number };

/** Horizontal direction in the camera basis, anchored to the listener's character. */
export function voiceDirection(
  listener: Vec3,
  cameraAngle: number,
  speaker: Vec3,
  previous: Hemisphere = 1,
):
  | { position: Vec3; azimuthDeg: number; horizontalDistance: number; hemisphere: Hemisphere }
  | undefined {
  if (!validPosition(listener) || !validPosition(speaker) || !Number.isFinite(cameraAngle)) return;
  const dx = speaker.x - listener.x;
  const dz = speaker.z - listener.z;
  const radius = Math.hypot(dx, dz);
  const cos = Math.cos(cameraAngle);
  const sin = Math.sin(cameraAngle);
  const { centerRadius, fullRadius, minDirection, hemisphereThreshold, pannerRadius } =
    VOICE_SPATIAL;
  let hemisphere = previous;
  let side = 0;
  let front: number = hemisphere;
  let x = dx / (radius || 1);
  let z = dz / (radius || 1);
  if (radius >= minDirection) {
    side = x * sin - z * cos;
    front = -x * cos - z * sin;
    if (radius >= fullRadius || Math.abs(front) > hemisphereThreshold)
      hemisphere = front < 0 ? -1 : 1;
  }
  if (radius < fullRadius) {
    const t = Math.max(0, (radius - centerRadius) / (fullRadius - centerRadius));
    side *= t * t * (3 - 2 * t);
    front = hemisphere * Math.sqrt(Math.max(0, 1 - side * side));
    x = side * sin - front * cos;
    z = -side * cos - front * sin;
  }
  // Beyond the near field the virtual source stays put even during a camera turn.
  return {
    position: { x: listener.x + pannerRadius * x, y: listener.y, z: listener.z + pannerRadius * z },
    azimuthDeg: (Math.atan2(side, front) * 180) / Math.PI,
    horizontalDistance: radius,
    hemisphere,
  };
}
