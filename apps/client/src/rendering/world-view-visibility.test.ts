import { describe, expect, it, vi } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Camera } from '@babylonjs/core/Cameras/camera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Bounds, BuildingInstance, WorldManifest } from '@su/contracts';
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
    graphicsMemberBoxes: new WeakMap(),
    coverageRevision: 0,
    yaw: 0,
    placementPins: 0,
    editorPicking: false,
    editorRayUntil: 0,
  });
  return {
    view,
    camera,
    eyeCamera,
    canvas,
    scene,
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

  it('W5 uses the last ready snapshot early and publishes the updated camera even when render is deferred', () => {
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
      f.view.setRenderDeferred(true);

      f.view['runCameraFrame'](10, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(1);
      const origin = bounds(0);
      const early: boolean[] = [];
      const late: boolean[] = [];
      f.view.onFrame(() => {
        early.push(f.view.isGraphicsVisible(origin));
        if (early.length === 2) f.view['target'].set(-200, 0, 0);
      });
      f.view.onCameraFrame(() => late.push(f.view.isGraphicsVisible(origin)));
      f.view['runCameraFrame'](20, 0.01);
      expect(f.view.graphicsCoverageRevision()).toBe(1);
      f.view['lastFrame'] = 30;
      f.view['runCameraFrame'](30, 0.1);

      expect(early).toEqual([true, true]);
      expect(late).toEqual([true, false]);
      expect(f.view.graphicsCoverageRevision()).toBe(2);
      expect(f.view.isGraphicsVisible(bounds(orbit.target.x))).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it('W1 compares small matrix changes to the revision anchor instead of the previous frame', () => {
    const f = fixture();
    try {
      f.view['runCameraFrame'](10, 0);
      const start = f.view.graphicsCoverageRevision();
      f.camera.orthoRight = 10.000012;
      f.view['runCameraFrame'](20, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(start);
      f.camera.orthoRight = 10.000024;
      f.view['runCameraFrame'](30, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(start + 1);
      f.view['runCameraFrame'](40, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(start + 1);
    } finally {
      f.dispose();
    }
  });

  it('W2 advances coverage at RAF for size, mode, and accumulated sight movement', () => {
    const f = fixture();
    try {
      f.view['ownPosition'] = Vector3.Zero();
      f.view['runCameraFrame'](10, 0);
      f.view.setGraphicsManifest({ cells: [] } as unknown as WorldManifest);
      f.view.setStaticPicking(true);
      f.view['runCameraFrame'](20, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(1);
      f.view['ownPosition'].x += 0.0008;
      f.view['runCameraFrame'](30, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(1);
      f.view['ownPosition'].x += 0.0008;
      f.view['runCameraFrame'](40, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(2);

      const group = bounds(0);
      const pixels = f.view.projectGraphicsGroup(group, 'center', false, true).pixels;
      f.canvas.clientWidth *= 2;
      f.view['invalidateCameraFrame']();
      expect(f.view.projectGraphicsGroup(group, 'center', false, true).pixels).toBe(pixels);
      expect(f.view.projectGraphicsGroup(group, 'center', false).pixels).toBeCloseTo(pixels * 2);
      f.view['runCameraFrame'](50, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(3);
      f.view['sizeCamera']();
      f.view['runCameraFrame'](60, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(4);
      f.perspective(true);
      f.scene.activeCamera = f.eyeCamera;
      f.view['runCameraFrame'](70, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(5);
      f.perspective(false);
      f.scene.activeCamera = f.camera;
      f.view['runCameraFrame'](80, 0);
      expect(f.view.graphicsCoverageRevision()).toBe(6);
    } finally {
      f.dispose();
    }
  });

  it('W3 keeps editor pin identity until its membership changes', () => {
    const f = fixture();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
    try {
      const left = { groupId: 'left', memberIds: ['house'], bounds: bounds(-2) };
      const right = { groupId: 'right', memberIds: [], bounds: bounds(18) };
      const manifest = {
        cells: [],
        graphics: { groups: [left, right] },
        assets: { house: { bounds: left.bounds } },
      } as unknown as WorldManifest;
      const house: BuildingInstance = {
        entityId: 'house',
        assetId: 'house',
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      };
      f.view.setGraphicsManifest(manifest, () => [house]);
      vi.spyOn(f.view, 'pointerRay').mockImplementation(() => ({
        from: { x: f.scene.pointerX, y: 0, z: 10 },
        to: { x: f.scene.pointerX, y: 0, z: -10 },
      }));
      f.scene.pointerX = 0;
      const empty = f.view.graphicsEditorPins();
      f.view.setStaticPicking(true);
      const leftPins = f.view.graphicsEditorPins();
      expect([...leftPins]).toEqual(['left']);
      expect(f.view.projectGraphicsGroup(left.bounds).pinned).toBe(true);
      expect(f.view.projectGraphicsGroup(left.bounds, 'left', false).pinned).toBe(false);
      f.view['invalidateCameraFrame']();
      expect(f.view.graphicsEditorPins()).toBe(leftPins);
      f.view['editorProtectedIds'] = new Set(['house']);
      expect(f.view.graphicsEditorPins().size).toBe(0);
      f.view['placementPins'] = 1;
      expect([...f.view.graphicsEditorPins()]).toEqual(['left']);
      f.scene.pointerX = 20;
      expect([...f.view.graphicsEditorPins()]).toEqual(['right']);

      f.view['placementPins'] = 0;
      f.view.setStaticPicking(false);
      Object.assign(f.view, { ghost: { isEnabled: () => true } });
      expect([...f.view.graphicsEditorPins()]).toEqual(['right']);
      f.view['ghost'] = undefined;
      f.view['editorSelectedGroup'] = 'left';
      expect([...f.view.graphicsEditorPins()]).toEqual(['left']);
      f.view['editorSelectedGroup'] = undefined;
      f.view['editorRayUntil'] = 260;
      expect([...f.view.graphicsEditorPins()]).toEqual(['right']);
      clock.mockReturnValue(261);
      expect(f.view.graphicsEditorPins()).toBe(empty);
    } finally {
      clock.mockRestore();
      f.dispose();
    }
  });

  it('W4 checks the same editor readiness outside RAF without projecting any group', () => {
    const f = fixture();
    try {
      const group = { groupId: 'house', bounds: bounds(-2), memberIds: ['building'] };
      f.view.setGraphicsManifest({
        cells: [],
        graphics: { groups: [group] },
      } as unknown as WorldManifest);
      const hasMembers = vi.fn(() => false);
      Object.assign(f.view, { buildings: { hasMembers } });
      const project = vi.spyOn(f.view, 'projectGraphicsGroup');
      vi.spyOn(f.view, 'pointerRay').mockReturnValue({
        from: { x: 0, y: 0, z: 10 },
        to: { x: 0, y: 0, z: -10 },
      });
      expect(f.view.graphicsAtPointerReady()).toBe(false);
      expect(hasMembers).toHaveBeenLastCalledWith(group.memberIds);
      hasMembers.mockReturnValue(true);
      expect(f.view.graphicsAtPointerReady()).toBe(true);
      expect(project).not.toHaveBeenCalled();
    } finally {
      f.dispose();
    }
  });
});
