import type { AudioEngineV2 } from '@babylonjs/core/AudioV2/abstractAudio/audioEngineV2';
import type { Vec3 } from '@su/contracts';
import { listenerYaw } from './policy';

export function applyListenerPose(
  engine: AudioEngineV2,
  position: Vec3,
  cameraAngle: number,
  interpolated: boolean,
) {
  const listener = engine.listener;
  listener.position.set(position.x, position.y, position.z);
  const yaw = listenerYaw(cameraAngle);
  const delta = Math.atan2(
    Math.sin(yaw - listener.rotation.y),
    Math.cos(yaw - listener.rotation.y),
  );
  // Babylon linearly ramps the forward vector. Split abrupt turns across game frames so
  // opposing vectors never interpolate through zero. The legacy listener updates immediately.
  const reversing = interpolated && Math.abs(delta) > Math.PI / 2 + 1e-6;
  listener.rotation.set(
    0,
    reversing ? listener.rotation.y + (Math.sign(delta) * Math.PI) / 2 : yaw,
    0,
  );
  listener.update();
  return reversing;
}
