import { describe, expect, it, vi } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Camera } from '@babylonjs/core/Cameras/camera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Bounds, WorldManifest } from '@su/contracts';
import { SessionHistory } from '../diagnostics/session-history';
import { CameraOrbit } from './camera-controller';
import { WorldView } from './world-view';

const bounds = (x: number, y = 0, z = 0): Bounds => ({
  min: { x, y: y - 1, z: z - 1 },
  max: { x: x + 4, y: y + 1, z: z + 1 },
});

function fixture() {
  const engine = new NullEngine(),
    scene = new Scene(engine);
  scene.useRightHandedSystem = true;
  const camera = new FreeCamera('overview', new Vector3(0, 0, 10), scene),
    eyeCamera = new FreeCamera('first-person', new Vector3(0, 0, 10), scene);
  camera.mode = Camera.ORTHOGRAPHIC_CAMERA;
  camera.orthoLeft = camera.orthoBottom = -10;
  camera.orthoRight = camera.orthoTop = 10;
  for (const c of [camera, eyeCamera]) {
    c.setTarget(Vector3.Zero());
    c.minZ = 0.1;
    c.maxZ = 500;
  }
  eyeCamera.fov = Math.PI / 2;
  scene.activeCamera = camera;
  const canvas = { clientWidth: 800, clientHeight: 600 };
  const view = Object.create(WorldView.prototype) as WorldView;
  Object.assign(view, {
    camera,
    eyeCamera,
    cameraOrbit: new CameraOrbit(),
    canvas,
    scene,
    target: Vector3.Zero(),
    firstPerson: false,
    lastFrame: 1,
    zoom: 1,
    graphicsBoxes: new WeakMap(),
    graphicsIds: new WeakMap(),
    placementPins: 0,
    editorPicking: false,
    editorRayUntil: 0,
  });
  return {
    view,
    camera,
    eyeCamera,
    canvas,
    perspective: (enabled: boolean) => Object.assign(view, { firstPerson: enabled }),
    dispose: () => {
      scene.dispose();
      engine.dispose();
    },
  };
}

describe('camera coverage for graphical streaming', () => {
  it('uses complete bounds and fixed world X/Z guards without inflating the vertical extent', () => {
    const f = fixture();
    try {
      expect(f.view.isGraphicsVisible(bounds(8))).toBe(true);
      expect(f.view.isGraphicsVisible(bounds(134))).toBe(false);
      expect(f.view.isGraphicsVisible(bounds(134), 125)).toBe(true);
      expect(f.view.isGraphicsVisible(bounds(136), 125)).toBe(false);
      expect(f.view.isGraphicsVisible(bounds(259), 250)).toBe(true);
      expect(f.view.isGraphicsVisible(bounds(261), 250)).toBe(false);
      expect(f.view.isGraphicsVisible(bounds(0, 136), 250)).toBe(false);
      const partlyVisible = bounds(-30);
      partlyVisible.max.x = -8;
      expect(f.view.isGraphicsVisible(partlyVisible)).toBe(true);
      expect(f.view.projectGraphicsGroup(partlyVisible).visible).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it('reads the matrices and viewport once across repeated lookups inside and outside the callback', () => {
    const f = fixture();
    try {
      const history = new SessionHistory();
      const counts = { lookups: 0, builds: 0, matrixReads: 0, viewportReads: 0 };
      Object.assign(f.view, { diagnosticHistory: history, cameraFrameCounts: counts });
      const viewMatrix = vi.spyOn(f.camera, 'getViewMatrix');
      const projection = vi.spyOn(f.camera, 'getProjectionMatrix');
      const width = vi.fn(() => 800);
      const height = vi.fn(() => 600);
      Object.defineProperties(f.canvas, {
        clientWidth: { get: width },
        clientHeight: { get: height },
      });

      const origin = bounds(0);
      expect(f.view.isGraphicsVisible(origin)).toBe(true);
      history.beginFrame(10, 10, true);
      for (let i = 0; i < 5; i++) {
        expect(f.view.isGraphicsVisible(origin)).toBe(true);
        expect(f.view.projectGraphicsGroup(origin).visible).toBe(true);
      }
      history.endFrame('rendered');

      for (const get of [viewMatrix, projection, width, height])
        expect(get).toHaveBeenCalledTimes(1);
      expect(counts).toEqual({ lookups: 11, builds: 1, matrixReads: 2, viewportReads: 2 });
      const { columns, samples } = history.snapshot().frames;
      expect(samples[0][columns.indexOf('graphicsFrameCalls')]).toBe(10);
      expect(samples[0][columns.indexOf('projectionRebuilds')]).toBe(0);
      expect(samples[0][columns.indexOf('cameraMatrixReads')]).toBe(0);
      expect(samples[0][columns.indexOf('viewportReads')]).toBe(0);
    } finally {
      f.dispose();
    }
  });

  it('refreshes the snapshot after explicit pose, projection and viewport invalidation', () => {
    const f = fixture();
    try {
      const origin = bounds(0),
        west = bounds(-200);
      expect(f.view.isGraphicsVisible(origin)).toBe(true);
      expect(f.view.isGraphicsVisible(west)).toBe(false);
      f.camera.position.x = -200;
      f.camera.setTarget(new Vector3(-200, 0, 0));
      expect(f.view.isGraphicsVisible(origin)).toBe(true);
      expect(f.view.isGraphicsVisible(west)).toBe(false);
      f.view['invalidateCameraFrame']();
      expect(f.view.isGraphicsVisible(origin)).toBe(false);
      expect(f.view.isGraphicsVisible(west)).toBe(true);
      f.camera.orthoRight = 250;
      expect(f.view.isGraphicsVisible(origin)).toBe(false);
      f.view['invalidateCameraFrame']();
      expect(f.view.isGraphicsVisible(origin)).toBe(true);

      const wide = bounds(-200);
      wide.max.x = -160;
      const initialPixels = f.view.projectGraphicsGroup(wide).pixels;
      f.canvas.clientWidth *= 2;
      expect(f.view.projectGraphicsGroup(wide).pixels).toBe(initialPixels);
      f.view['invalidateCameraFrame']();
      expect(f.view.projectGraphicsGroup(wide).pixels).toBeCloseTo(initialPixels * 2);
    } finally {
      f.dispose();
    }
  });

  it('rebuilds for a different active camera even without explicit invalidation', () => {
    const f = fixture();
    try {
      const distant = bounds(50, 0, -90);
      expect(f.view.isGraphicsVisible(distant)).toBe(false);
      f.perspective(true);
      expect(f.view.isGraphicsVisible(distant)).toBe(true);
      f.perspective(false);
      expect(f.view.isGraphicsVisible(distant)).toBe(false);
    } finally {
      f.dispose();
    }
  });

  it('invalidates lazily on sizing, manifest replacement and editor mode changes', () => {
    const f = fixture();
    try {
      const readView = vi.spyOn(f.camera, 'getViewMatrix');
      const origin = bounds(0);
      f.view.isGraphicsVisible(origin);

      f.view['sizeCamera']();
      expect(readView).toHaveBeenCalledTimes(1);
      f.view.isGraphicsVisible(origin);
      expect(readView).toHaveBeenCalledTimes(2);

      const manifest = { cells: [] } as unknown as WorldManifest;
      f.view.setGraphicsManifest(manifest);
      expect(readView).toHaveBeenCalledTimes(2);
      f.view.isGraphicsVisible(origin);
      f.view.setGraphicsManifest(manifest);
      f.view.isGraphicsVisible(origin);
      expect(readView).toHaveBeenCalledTimes(3);

      f.view.setStaticPicking(true);
      expect(readView).toHaveBeenCalledTimes(3);
      f.view.isGraphicsVisible(origin);
      expect(readView).toHaveBeenCalledTimes(4);
    } finally {
      f.dispose();
    }
  });

  it('uses the last ready snapshot in the early frame hook and the updated camera in the late hook', () => {
    const f = fixture();
    try {
      const scene = f.camera.getScene();
      const orbit = new ArcRotateCamera(
        'orbit',
        Math.PI / 4,
        Math.PI / 3,
        120,
        Vector3.Zero(),
        scene,
      );
      orbit.mode = Camera.ORTHOGRAPHIC_CAMERA;
      orbit.orthoLeft = orbit.orthoBottom = -10;
      orbit.orthoRight = orbit.orthoTop = 10;
      scene.activeCamera = orbit;
      Object.assign(f.view, { camera: orbit });

      f.view['runCameraFrame'](10, 0);
      expect(f.view['graphicsProjectionFrame']).toBeUndefined();
      const origin = bounds(0);
      const early: boolean[] = [];
      const late: boolean[] = [];
      f.view.onFrame(() => {
        early.push(f.view.isGraphicsVisible(origin));
        if (early.length === 2) f.view['target'].set(-200, 0, 0);
      });
      f.view.onCameraFrame(() => late.push(f.view.isGraphicsVisible(origin)));
      f.view['runCameraFrame'](20, 0.01);
      f.view['lastFrame'] = 30;
      f.view['runCameraFrame'](30, 0.1);

      expect(early).toEqual([true, true]);
      expect(late).toEqual([true, false]);
      expect(f.view.isGraphicsVisible(bounds(orbit.target.x))).toBe(true);
    } finally {
      f.dispose();
    }
  });
});
