import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { describe, expect, it } from 'vitest';
import { listenerYaw } from '../audio/policy';
import { voiceDirection, type Hemisphere } from './voice-spatial';

const origin = new Vector3(13, 4, -27);
const angles = Array.from({ length: 36 }, (_, i) => (i * Math.PI) / 18);
function axes(angle: number) {
  const rotation = Matrix.FromQuaternionToRef(
    Quaternion.FromEulerAngles(0, listenerYaw(angle), 0),
    Matrix.Identity(),
  );
  return {
    right: Vector3.TransformNormal(new Vector3(1, 0, 0), rotation),
    forward: Vector3.TransformNormal(new Vector3(0, 0, -1), rotation),
  };
}
describe('spatial voice', () => {
  it('uses the right-hand and forward axes of the actual Babylon listener', () => {
    for (const angle of angles) {
      const { right, forward } = axes(angle);
      for (const [axis, distance, degrees] of [
        [right, 4, 90],
        [right, -4, -90],
        [forward, 4, 0],
        [forward, -4, 180],
      ] as const) {
        const result = voiceDirection(origin, angle, origin.add(axis.scale(distance)))!;
        expect(Math.cos(((result.azimuthDeg - degrees) * Math.PI) / 180)).toBeCloseTo(1, 8);
        expect(
          Vector3.Distance(
            origin,
            new Vector3(result.position.x, result.position.y, result.position.z),
          ),
        ).toBeCloseTo(10);
      }
    }
  });

  it('places a source in front of the avatar, between avatar and camera, or behind the camera', () => {
    for (const angle of angles) {
      const { forward } = axes(angle);
      for (const distance of [2, 10, 100]) {
        for (const cameraScale of [0.2, 0.4, 0.8, 1.2, 2]) {
          const camera = origin.subtract(forward.scale(distance * cameraScale));
          const towardCamera = camera.subtract(origin).normalize();
          for (const yaw of [0, 1, 2, 3, 4]) {
            // Different model headings and camera boom lengths can give the same listener frame.
            const avatar = { position: origin, yaw };
            for (const sign of [-1, 1]) {
              const speaker = origin.add(towardCamera.scale(sign * distance));
              expect(
                Math.abs(voiceDirection(avatar.position, angle, speaker)!.azimuthDeg),
              ).toBeCloseTo(sign === 1 ? 180 : 0);
            }
          }
        }
      }
    }
  });

  it('changes azimuth with camera yaw without moving the far panner; ignores elevation', () => {
    const s = origin.add(new Vector3(4, -32, 0));
    const front = voiceDirection(origin, Math.PI, s)!;
    const right = voiceDirection(origin, Math.PI / 2, s)!;
    expect(front.position).toEqual(right.position);
    expect(right.azimuthDeg).toBeCloseTo(90);
    expect(
      voiceDirection({ x: origin.x, y: -100, z: origin.z }, Math.PI / 2, {
        x: s.x,
        y: 120,
        z: s.z,
      })!.azimuthDeg,
    ).toBe(right.azimuthDeg);
  });

  it('centres coincident/vertical sources, preserves hemisphere and rejects invalid poses', () => {
    for (const y of [origin.y, -120, 55]) {
      const speaker = new Vector3(origin.x, y, origin.z);
      expect(voiceDirection(origin, 0, speaker)!.azimuthDeg).toBe(0);
      expect(Math.abs(voiceDirection(origin, 0, speaker, -1)!.azimuthDeg)).toBe(180);
    }
    expect(voiceDirection(origin, NaN, origin)).toBeUndefined();
    expect(voiceDirection(origin, 0, new Vector3(NaN, 0, 0))).toBeUndefined();
  });

  it('smooths the side at millimetre steps and rejects near-lateral hemisphere chatter', () => {
    let last = -1;
    let hemi: Hemisphere = -1;
    for (let mm = -1200; mm <= 1200; mm++) {
      const s = origin.add(new Vector3(mm / 1000, 0, 0));
      const d: NonNullable<ReturnType<typeof voiceDirection>> = voiceDirection(
        origin,
        Math.PI / 2,
        s,
        hemi,
      )!;
      const side = Math.sin((d.azimuthDeg * Math.PI) / 180);
      expect(Math.abs(side - last)).toBeLessThan(0.01);
      if (Math.abs(mm) <= 350) expect(side).toBeCloseTo(0, 8);
      last = side;
      hemi = d.hemisphere;
    }
    for (const noise of [-0.02, 0.02, -0.02, 0.02]) {
      const s = origin.add(new Vector3(0.7, 0, noise));
      expect(voiceDirection(origin, Math.PI / 2, s, -1)!.hemisphere).toBe(-1);
    }
  });
});
