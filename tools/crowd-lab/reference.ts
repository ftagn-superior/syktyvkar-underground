import type { Scene } from '@babylonjs/core/scene';
import type { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Quaternion } from '@babylonjs/core/Maths/math.vector';
import { AvatarView } from '../../apps/client/src/rendering/avatars/avatar-view';
import type { DisplayPlayer } from '../../apps/client/src/presentation/display-state';
import type { Pedestrian } from './batches';
import { look } from './figure';
import type { Routes } from './routes';

const config = { height: 1.8, radius: 0.35, speed: 4, sprintSpeed: 14, mass: 70 };
export function reference(scene: Scene, shadow: ShadowGenerator, routes: Routes) {
  const players = Array.from({ length: 50 }, (_, i) => {
    const root = new TransformNode('avatar-' + i, scene);
    root.rotationQuaternion = Quaternion.Identity();
    const skinId = i % 2 ? 'guy' : 'girl';
    const avatar = new AvatarView(root, scene, shadow, config, skinId);
    const player: DisplayPlayer = {
      entityId: root.name,
      kind: 'player',
      skinId,
      color: '#' + look(i, false).coat,
      position: root.position,
      rotation: root.rotationQuaternion,
      velocity: { x: 0, y: 0, z: routes.velocity(i) },
      angularVelocity: { x: 0, y: 0, z: 0 },
      revision: 0,
      grounded: true,
      motionRevision: 0,
      motionEnabled: true,
    };
    return { root, avatar, player };
  });
  return {
    enable(on: boolean) {
      for (const { root } of players) root.setEnabled(on);
    },
    update(people: readonly Pedestrian[], dt: number) {
      for (let i = 0; i < 50; i++) {
        const { root, avatar, player } = players[i],
          p = people[i];
        root.position.set(p.x, p.y + config.height / 2, p.z);
        Quaternion.RotationYawPitchRollToRef(p.yaw, 0, 0, root.rotationQuaternion!);
        avatar.update(player, dt, false, false);
      }
    },
    dispose() {
      for (const { root, avatar } of players) {
        avatar.dispose();
        root.dispose();
      }
    },
  };
}
