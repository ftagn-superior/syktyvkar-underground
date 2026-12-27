import { Engine } from '@babylonjs/core/Engines/engine';
import { Scene } from '@babylonjs/core/scene';
import { Camera } from '@babylonjs/core/Cameras/camera';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Color4 } from '@babylonjs/core/Maths/math.color';
import { sky, type Frame } from './camera';
import type { GL } from './drawing';

class ReplayCamera extends Camera {
  view = Matrix.Identity();
  override _getViewMatrix() {
    return this.view;
  }
  apply(f: Frame) {
    this.position.set(...f.eye);
    Matrix.FromArrayToRef(f.view, 0, this.view);
    this.freezeProjectionMatrix(Matrix.FromArray(f.projection));
    this.getViewMatrix(true);
  }
}
export function createScene(gl: GL) {
  const engine = new Engine(gl, false, {
    doNotHandleContextLost: true,
    preserveDrawingBuffer: true,
  });
  engine.setSize(1920, 1080);
  const scene = new Scene(engine);
  scene.useRightHandedSystem = true;
  scene.skipPointerMovePicking = true;
  scene.clearColor = new Color4(...sky, 1);
  const camera = new ReplayCamera('track', Vector3.Zero(), scene);
  scene.activeCamera = camera;
  return { scene, engine, camera };
}
