import { describe, expect, it, vi } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { WorldLighting } from './lighting';
import { shadowCasterRadius } from '../shadow-range';

describe('static shadow cache', () => {
  const fixture = () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    lighting.setQuality('standard');
    const frames = (count: number) => {
      for (let frame = 0; frame < count; frame++) scene.render();
      return lighting.staticShadow.refreshes;
    };
    return { engine, scene, lighting, frames };
  };

  it('does not publish or count prewarming as a rendered shadow map', () => {
    const { engine, scene, lighting, frames } = fixture();
    try {
      const map = lighting.staticShadow.getShadowMap()!;
      map.isReadyForRendering();
      expect(lighting.staticShadow.refreshes).toBe(0);
      frames(1);
      lighting.follow(new Vector3(200, 0, 40));
      map.isReadyForRendering();
      expect(lighting.staticShadow.refreshes).toBe(1);
      expect(lighting.shadowDiagnostics().staticDiscarded).toBe(0);
      frames(1);
      expect(lighting.staticShadow.refreshes).toBe(2);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('attributes static redraw requests to their initiator and coalesces repeats', () => {
    const { engine, scene, lighting, frames } = fixture();
    try {
      frames(1);
      const before = lighting.shadowInvalidations();
      const house = MeshBuilder.CreateBox('house', {}, scene);
      lighting.staticShadow.addShadowCaster(house);
      lighting.staticShadow.invalidate('sun-step'); // Already pending: one redraw, not two.
      expect(frames(3) - before.requested.casters).toBeGreaterThan(0);
      const after = lighting.shadowInvalidations();
      expect(after.requested.casters - before.requested.casters).toBe(1);
      expect(after.requested['sun-step']).toBe(before.requested['sun-step']);
      expect(after.coalesced - before.coalesced).toBe(1);
      expect(after.mapSize).toBe(2048);
      lighting.setQuality('economy');
      expect(lighting.shadowInvalidations().requested.quality).toBeGreaterThan(
        after.requested.quality,
      );
      expect(lighting.pipelineDiagnostics()).toMatchObject({
        enabled: false,
        samples: null,
        hdr: null,
        samplesRequested: null,
        hdrRequested: null,
      });
      lighting.setQuality('standard');
      expect(lighting.pipelineDiagnostics()).toMatchObject({
        enabled: true,
        samplesRequested: 4,
        hdrRequested: true,
      });
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('distinguishes requested HDR/MSAA from a low-capability allocated attachment', () => {
    const engine = new NullEngine();
    engine.getCaps().textureHalfFloatRender = false;
    engine.getCaps().textureFloatRender = false;
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    try {
      lighting.setTimeOfDay(0); // Night bloom allocates a post-process target even without HDR support.
      lighting.setQuality('standard');
      expect(lighting.pipelineDiagnostics()).toMatchObject({
        samplesRequested: 4,
        hdrRequested: true,
        samples: null,
        hdr: null,
      });
      scene.render();
      expect(lighting.pipelineDiagnostics()).toMatchObject({
        samplesRequested: 4,
        hdrRequested: true,
        samples: 1,
        hdr: false,
        textureType: 0,
      });
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('draws immovable casters once and again only after their set changes', () => {
    const { engine, scene, lighting, frames } = fixture();
    try {
      const house = MeshBuilder.CreateBox('house', {}, scene);
      lighting.staticShadow.addShadowCaster(house);
      expect(frames(5)).toBe(1);
      const avatar = MeshBuilder.CreateBox('avatar', {}, scene);
      lighting.shadow.addShadowCaster(avatar);
      expect(frames(5)).toBe(1);
      lighting.staticShadow.removeShadowCaster(house);
      expect(frames(5)).toBe(2);
      lighting.staticShadow.invalidate();
      lighting.staticShadow.invalidate();
      expect(frames(5)).toBe(3);
      expect(lighting.shadowDiagnostics()).toEqual({
        staticCasters: 0,
        dynamicCasters: 1,
        staticRefreshes: 3,
        staticDiscarded: 0,
        staticFallbacks: 0,
        extent: 90,
      });
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('ignores repeated adds and removals of nonmembers', () => {
    const { engine, scene, lighting, frames } = fixture();
    const shadow = lighting.staticShadow;
    try {
      const house = MeshBuilder.CreateBox('house', {}, scene);
      const other = MeshBuilder.CreateBox('other', {}, scene);
      const initial = frames(3);
      const requests = shadow.requested.casters;
      shadow.addShadowCaster(house);
      expect(frames(3)).toBe(initial + 1);
      expect(shadow.requested.casters).toBe(requests + 1);

      shadow.addShadowCaster(house);
      shadow.removeShadowCaster(other);
      expect(frames(3)).toBe(initial + 1);
      expect(shadow.requested.casters).toBe(requests + 1);

      shadow.removeShadowCaster(house);
      expect(frames(3)).toBe(initial + 2);
      expect(shadow.requested.casters).toBe(requests + 2);
      shadow.removeShadowCaster(house);
      expect(frames(3)).toBe(initial + 2);
      expect(shadow.requested.casters).toBe(requests + 2);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('ignores hidden casters and finds visible descendants through transform nodes', () => {
    const { engine, scene, lighting, frames } = fixture();
    const shadow = lighting.staticShadow;
    const map = shadow.getShadowMap()!;
    try {
      const ancestor = new TransformNode('disabled-ancestor', scene);
      ancestor.setEnabled(false);
      const disabled = MeshBuilder.CreateBox('disabled', {}, scene);
      disabled.parent = ancestor;
      const invisible = MeshBuilder.CreateBox('invisible', {}, scene);
      invisible.isVisible = false;
      const initial = frames(3);
      const requests = shadow.requested.casters;

      shadow.addShadowCaster(disabled);
      shadow.addShadowCaster(invisible);
      expect([...map.renderList!]).toEqual([disabled, invisible]);
      expect(frames(3)).toBe(initial);
      expect(shadow.requested.casters).toBe(requests);

      ancestor.setEnabled(true);
      map.resetRefreshCounter();
      expect(frames(3)).toBe(initial + 1);
      ancestor.setEnabled(false);
      map.resetRefreshCounter();
      expect(frames(3)).toBe(initial + 2);
      shadow.removeShadowCaster(disabled);
      shadow.removeShadowCaster(invisible);
      expect(map.renderList).toHaveLength(0);
      expect(frames(3)).toBe(initial + 2);
      expect(shadow.requested.casters).toBe(requests);

      const parent = MeshBuilder.CreateBox('parent', {}, scene);
      const transform = new TransformNode('nested-transform', scene);
      transform.parent = parent;
      const child = MeshBuilder.CreateBox('child', {}, scene);
      child.parent = transform;
      shadow.addShadowCaster(parent, false);
      expect([...map.renderList!]).toEqual([parent]);
      expect(frames(3)).toBe(initial + 3);
      shadow.addShadowCaster(parent);
      expect([...map.renderList!]).toEqual([parent, child]);
      expect(frames(3)).toBe(initial + 4);
      shadow.removeShadowCaster(parent, false);
      expect([...map.renderList!]).toEqual([child]);
      expect(frames(3)).toBe(initial + 5);
      // The parent is absent. Only the recursive removal of its descendant can invalidate.
      shadow.removeShadowCaster(parent);
      expect(map.renderList).toHaveLength(0);
      expect(frames(3)).toBe(initial + 6);
      expect(shadow.requested.casters).toBe(requests + 4);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('keeps the projection while the camera moves within one snap step', () => {
    const { engine, scene, lighting, frames } = fixture();
    try {
      lighting.staticShadow.addShadowCaster(MeshBuilder.CreateBox('house', {}, scene));
      const sun = lighting.shadow.getLight() as DirectionalLight;
      lighting.follow(new Vector3(100, 0, 100));
      const position = sun.position.clone();
      const drawn = frames(3);
      // Small camera motion: same projection, no redraw.
      for (const offset of [0.2, 0.6, 1]) {
        lighting.follow(new Vector3(100 + offset, 0, 100 - offset));
        expect(sun.position.equals(position)).toBe(true);
      }
      expect(frames(3)).toBe(drawn);
      // A long move crosses several steps: new projection, exactly one redraw.
      lighting.follow(new Vector3(140, 0, 60));
      expect(sun.position.equals(position)).toBe(false);
      expect(frames(3)).toBe(drawn + 1);
      // Steps are whole texels of the map, so cached edges do not shimmer between redraws.
      const texel = 90 / 2048;
      const moved = sun.position.subtract(position);
      const right = Vector3.Cross(Vector3.Up(), sun.direction).normalize();
      const texels = Vector3.Dot(moved, right) / texel;
      expect(Math.abs(texels - Math.round(texels))).toBeLessThan(1e-6);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('filters the static draw list without unregistering distant casters', () => {
    const { engine, scene, lighting } = fixture();
    try {
      const near = MeshBuilder.CreateBox('near', {}, scene);
      const distant = MeshBuilder.CreateBox('distant', {}, scene);
      distant.position.x = 400;
      distant.computeWorldMatrix(true);
      lighting.staticShadow.addShadowCaster(near);
      lighting.staticShadow.addShadowCaster(distant);
      const map = lighting.staticShadow.getShadowMap()!;
      const drawn = () =>
        (
          map.getCustomRenderList?.(0, map.renderList!, map.renderList!.length) ?? map.renderList!
        ).map((m) => m.name);
      lighting.follow(Vector3.Zero());
      expect(drawn()).toEqual(['near']);
      lighting.follow(distant.position);
      expect(drawn()).toEqual(['distant']);
      expect(map.renderList).toHaveLength(2);
    } finally {
      lighting.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it('ignores casters outside the footprint of the map', () => {
    const { engine, scene, lighting, frames } = fixture();
    try {
      const near = MeshBuilder.CreateBox('near', {}, scene);
      near.position.set(30, 0, -20);
      near.computeWorldMatrix(true);
      const far = MeshBuilder.CreateBox('far', {}, scene);
      far.position.set(400, 0, 0);
      far.computeWorldMatrix(true);
      lighting.staticShadow.addShadowCaster(near);
      expect(frames(3)).toBe(1);
      // Streaming registers and releases distant buildings all the time.
      lighting.staticShadow.addShadowCaster(far);
      expect(frames(3)).toBe(1);
      lighting.staticShadow.removeShadowCaster(far);
      expect(frames(3)).toBe(1);
      lighting.staticShadow.addShadowCaster(far);
      // Once the camera gets there, the move itself redraws the map with it included.
      lighting.follow(new Vector3(390, 0, 0));
      expect(frames(3)).toBe(2);
      lighting.staticShadow.removeShadowCaster(far);
      expect(frames(3)).toBe(3);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('redraws after shadows were switched off and on', () => {
    const { engine, scene, lighting, frames } = fixture();
    try {
      lighting.staticShadow.addShadowCaster(MeshBuilder.CreateBox('house', {}, scene));
      expect(frames(3)).toBe(1);
      lighting.setQuality('economy');
      expect(frames(3)).toBe(1);
      lighting.setQuality('standard');
      expect(frames(3)).toBe(2);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('holds a complete projection across rejected camera and sun updates, then retries it', () => {
    const { engine, scene, lighting, frames } = fixture();
    const house = MeshBuilder.CreateBox('house', {}, scene);
    house.alwaysSelectAsActiveMesh = true;
    lighting.staticShadow.addShadowCaster(house);
    frames(3);
    // NullEngine does not draw depth; exercise the pass's readiness boundary explicitly.
    const readiness = lighting.staticShadow
      .getShadowMap()!
      .onClearObservable.add(() => lighting.staticShadow.isReady(house.subMeshes[0], false, false));
    const sun = lighting.shadow.getLight() as DirectionalLight;
    const position = sun.position.clone();
    const direction = sun.direction.clone();
    const transform = lighting.shadow.getTransformMatrix().clone();
    const ready = ShadowGenerator.prototype.isReady;
    const spy = vi.spyOn(ShadowGenerator.prototype, 'isReady').mockImplementation(function (
      this: ShadowGenerator,
      ...args
    ) {
      return this === lighting.staticShadow ? false : ready.apply(this, args);
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        lighting.follow(new Vector3(150 + attempt * 20, 0, -90));
        lighting.setTimeOfDay(18 + attempt);
        frames(1);
        expect(sun.position.equals(position)).toBe(true);
        expect(sun.direction.equals(direction)).toBe(true);
        expect(lighting.shadow.getTransformMatrix().equals(transform)).toBe(true);
      }
      expect(lighting.shadowDiagnostics().staticDiscarded).toBe(2);
      spy.mockRestore();
      lighting.staticShadow.getShadowMap()!.onClearObservable.remove(readiness);
      // A fresh game update is not required: the queued projection is retried by the pass.
      frames(1);
      expect(sun.position.equals(position)).toBe(false);
      expect(sun.direction.equals(direction)).toBe(false);
      expect(lighting.shadowDiagnostics().staticFallbacks).toBe(0);
      const refreshes = lighting.staticShadow.refreshes;
      frames(3);
      expect(lighting.staticShadow.refreshes).toBe(refreshes);
    } finally {
      spy.mockRestore();
      scene.dispose();
      engine.dispose();
    }
  });

  it('bounds rejection of a permanently unready caster and recovers when it becomes ready', () => {
    const { engine, scene, lighting, frames } = fixture();
    const house = MeshBuilder.CreateBox('house', {}, scene);
    house.alwaysSelectAsActiveMesh = true;
    lighting.staticShadow.addShadowCaster(house);
    frames(3);
    const readiness = lighting.staticShadow
      .getShadowMap()!
      .onClearObservable.add(() => lighting.staticShadow.isReady(house.subMeshes[0], false, false));
    const sun = lighting.shadow.getLight() as DirectionalLight;
    const position = sun.position.clone();
    const ready = ShadowGenerator.prototype.isReady;
    const spy = vi.spyOn(ShadowGenerator.prototype, 'isReady').mockImplementation(function (
      this: ShadowGenerator,
      ...args
    ) {
      return this === lighting.staticShadow ? false : ready.apply(this, args);
    });
    try {
      lighting.follow(new Vector3(200, 0, 50));
      frames(5);
      expect(sun.position.equals(position)).toBe(true);
      expect(lighting.shadowDiagnostics().staticDiscarded).toBe(5);
      frames(1);
      expect(sun.position.equals(position)).toBe(false);
      expect(lighting.shadowDiagnostics().staticFallbacks).toBe(1);
      spy.mockRestore();
      lighting.staticShadow.getShadowMap()!.onClearObservable.remove(readiness);
      frames(1);
      const refreshes = lighting.staticShadow.refreshes;
      frames(3);
      expect(lighting.staticShadow.refreshes).toBe(refreshes);
    } finally {
      spy.mockRestore();
      scene.dispose();
      engine.dispose();
    }
  });
});

describe('time of day', () => {
  const fixture = () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    lighting.setQuality('standard');
    lighting.staticShadow.addShadowCaster(MeshBuilder.CreateBox('house', {}, scene));
    const sun = lighting.shadow.getLight() as DirectionalLight;
    const frames = (count: number) => {
      for (let frame = 0; frame < count; frame++) scene.render();
      return lighting.staticShadow.refreshes;
    };
    return { engine, scene, lighting, sun, frames };
  };

  it('starts at the reference light and follows the hour', () => {
    const { engine, scene, lighting, sun } = fixture();
    try {
      const reference = new Vector3(-0.9, -1, -0.65).normalize();
      expect(sun.direction.equalsWithEpsilon(reference, 1e-9)).toBe(true);
      expect(sun.intensity).toBe(3);
      expect(sun.diffuse.toHexString()).toBe('#FFE6BD');
      const fill = scene.lights.find((light) => light !== sun)!;
      expect(fill.intensity).toBe(0.45);

      const night = lighting.setTimeOfDay(1);
      expect(sun.intensity).toBe(night.lightIntensity);
      // The backdrop and the grade follow the hour without switching shader features.
      const backdrop = scene.clearColor;
      expect([backdrop.r, backdrop.g, backdrop.b]).toEqual([...night.backdrop]);
      const imageProcessing = scene.imageProcessingConfiguration;
      expect(imageProcessing.vignetteEnabled).toBe(true);
      expect(imageProcessing.vignetteWeight).toBeCloseTo(night.grade.vignette, 1);
      expect(imageProcessing.colorCurves?.shadowsDensity).toBe(night.grade.shadows);
      expect(sun.intensity).toBeLessThan(1);
      expect(sun.diffuse.b).toBeGreaterThan(sun.diffuse.r);
      expect(sun.direction.y).toBeLessThan(0);
      expect(scene.lights).toHaveLength(2);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('turns the light in steps, redrawing the static shadows once per step', () => {
    const { engine, scene, lighting, sun, frames } = fixture();
    try {
      lighting.setTimeOfDay(12);
      const drawn = frames(3);
      const direction = sun.direction.clone();
      const intensity = sun.intensity;
      // A few seconds of the running clock: colours move, the projection does not.
      lighting.setTimeOfDay(12 + 0.2 / 60);
      expect(sun.direction.equals(direction)).toBe(true);
      expect(frames(3)).toBe(drawn);
      // Half an hour later the sun has visibly moved: one redraw, not one per frame.
      lighting.setTimeOfDay(12.5);
      expect(sun.direction.equals(direction)).toBe(false);
      expect(sun.intensity).toBe(intensity);
      expect(frames(5)).toBe(drawn + 1);
      // The shadow map still follows the camera under the new direction.
      const target = new Vector3(60, 0, -40);
      lighting.follow(target);
      const ideal = target.subtract(sun.direction.normalizeToNew().scale(150));
      expect(Vector3.Distance(sun.position, ideal)).toBeLessThan(5);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

describe('shadow square', () => {
  it('steps with overview width, preserves the step through day changes and resets on foot', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    const sun = lighting.shadow.getLight() as DirectionalLight;
    try {
      for (const [width, extent] of [
        [50, 90],
        [100, 180],
        [200, 360],
        [400, 720],
        [2000, 720],
      ]) {
        lighting.follow(new Vector3(200, 0, 300), width);
        expect(lighting.shadowDiagnostics().extent).toBe(extent);
        expect(shadowCasterRadius(lighting.staticShadow)).toBe((80 * extent) / 90);
        expect(sun.shadowMaxZ).toBe((300 * extent) / 90);
        expect(lighting.shadow.normalBias).toBeCloseTo((0.08 * extent) / 90);
      }
      lighting.setTimeOfDay(1);
      expect(lighting.shadowDiagnostics().extent).toBe(720);
      lighting.setTimeOfDay(12);
      expect(lighting.shadowDiagnostics().extent).toBe(720);
      lighting.follow(Vector3.Zero(), 0);
      expect(lighting.shadowDiagnostics().extent).toBe(90);
      expect(sun.shadowMaxZ).toBe(300);
      expect(lighting.shadow.normalBias).toBe(0.08);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it.each([7, 17, 18, 19, 20])(
    'keeps ground and 30 m facades inside both maps at %i:00',
    (hour) => {
      const engine = new NullEngine();
      const scene = new Scene(engine);
      const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
      const lighting = new WorldLighting(scene, camera);
      const sun = lighting.shadow.getLight() as DirectionalLight;
      try {
        lighting.setQuality('standard');
        lighting.setTimeOfDay(hour);
        const along = new Vector3(sun.direction.x, 0, sun.direction.z).normalize();
        const across = Vector3.Cross(Vector3.Up(), along);
        const up = Vector3.Cross(sun.direction, across);
        for (const extent of [90, 180]) {
          for (const target of [Vector3.Zero(), new Vector3(137, 1.8, -61)]) {
            lighting.follow(target, extent / 2);
            scene.render();
            expect(sun.shadowFrustumSize).toBe(extent);
            // The original square also rounded its centre to blocks of 128 texels.
            const step = (extent * 128) / 2048;
            const oldCentre = Math.round(Vector3.Dot(target, up) / step) * step;
            for (const direction of [
              Vector3.Zero(),
              along,
              along.negate(),
              across,
              across.negate(),
            ]) {
              const base = target.add(direction.scale(extent / 2));
              base.y = 0;
              const oldHeight = (oldCentre + extent / 2 - Vector3.Dot(base, up)) / up.y;
              const roof = base.add(new Vector3(0, Math.min(30, oldHeight), 0));
              for (const generator of [lighting.staticShadow, lighting.shadow]) {
                const matrix = generator.getTransformMatrix();
                expect(Vector3.TransformCoordinates(base, matrix).y).toBeGreaterThanOrEqual(
                  -1.00001,
                );
                expect(Vector3.TransformCoordinates(roof, matrix).y).toBeLessThanOrEqual(1.00001);
              }
            }
          }
        }
      } finally {
        lighting.dispose();
        scene.dispose();
        engine.dispose();
      }
    },
  );

  it('refreshes for a rooftop inside the raised map but skips casters below its lower edge', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    try {
      lighting.setTimeOfDay(18);
      lighting.follow(Vector3.Zero());
      const refresh = vi.spyOn(lighting.staticShadow, 'invalidate');
      const caster = MeshBuilder.CreateBox('caster', {}, scene);
      caster.position.y = -25;
      caster.computeWorldMatrix(true);
      lighting.staticShadow.addShadowCaster(caster);
      expect(refresh).not.toHaveBeenCalledWith('casters');
      caster.position.set(40, 30, 0);
      caster.computeWorldMatrix(true);
      lighting.staticShadow.removeShadowCaster(caster);
      expect(refresh).toHaveBeenCalledWith('casters');
    } finally {
      lighting.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it('narrows both maps at low sun and snaps each axis in whole texels', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    const sun = lighting.shadow.getLight() as DirectionalLight;
    try {
      lighting.setQuality('standard');
      for (const hour of [8, 8.6, 13, 18, 1]) {
        lighting.setTimeOfDay(hour);
        const forward = sun.direction.clone().normalize();
        const right = Vector3.Cross(Vector3.Up(), forward).normalize();
        const up = Vector3.Cross(forward, right);
        for (const width of [0, 400]) {
          lighting.follow(new Vector3(137, 0, 61), width);
          scene.render();
          const extent = sun.shadowFrustumSize;
          const height =
            2 / Vector3.TransformNormal(up, lighting.shadow.getTransformMatrix()).length();
          if (hour === 18) expect(height).toBeLessThan(extent);
          if (hour === 13) expect(height).toBeCloseTo(extent);
          for (const axis of [right, up]) {
            const size = axis === right ? extent : height;
            for (const generator of [lighting.staticShadow, lighting.shadow]) {
              const projected = Vector3.TransformNormal(axis, generator.getTransformMatrix());
              expect(projected.length()).toBeCloseTo(2 / size, 6);
            }
            const texels = Vector3.Dot(sun.position, axis) / ((128 * size) / 2048);
            expect(Math.abs(texels - Math.round(texels))).toBeLessThan(1e-4);
          }
        }
      }
    } finally {
      lighting.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it('uses hysteresis and whole texels when changing an expanded projection', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    const sun = lighting.shadow.getLight() as DirectionalLight;
    try {
      lighting.follow(Vector3.Zero(), 80);
      expect(sun.shadowFrustumSize).toBe(180);
      for (const width of [78, 79, 78, 77]) {
        lighting.follow(Vector3.Zero(), width);
        expect(sun.shadowFrustumSize).toBe(180);
      }
      lighting.follow(Vector3.Zero(), 65);
      expect(sun.shadowFrustumSize).toBe(90);
      lighting.follow(Vector3.Zero(), 400);
      const before = sun.position.clone();
      lighting.follow(new Vector3(100, 0, -150), 400);
      const moved = sun.position.subtract(before);
      const right = Vector3.Cross(Vector3.Up(), sun.direction).normalize();
      const texels = Vector3.Dot(moved, right) / (720 / 2048);
      expect(Math.abs(texels - Math.round(texels))).toBeLessThan(1e-6);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

describe('shadow bias', () => {
  it('lets a porch step cast its shadow at any hour', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 20, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    const sun = lighting.shadow.getLight() as DirectionalLight;
    try {
      for (let hour = 0; hour < 24; hour += 0.5) {
        lighting.setTimeOfDay(hour);
        const sine = -sun.direction.y / sun.direction.length();
        // Bias is added to a depth of −1…1; the normal bias lowers a level top by its cosine.
        const along = (lighting.shadow.bias * (sun.shadowMaxZ - sun.shadowMinZ)) / 2;
        const lowest = along * sine + lighting.shadow.normalBias * Math.sqrt(1 - sine * sine);
        // Even the lowest riser in the simulation fixtures should cast a shadow.
        expect(lowest, `${hour} h`).toBeLessThan(0.15);
        // At grazing angles a smaller normal offset leaves stripes on flat walls.
        expect(lighting.shadow.normalBias).toBeGreaterThanOrEqual(0.08);
        expect(lighting.staticShadow.bias).toBe(lighting.shadow.bias);
        expect(lighting.staticShadow.normalBias).toBe(lighting.shadow.normalBias);
      }
    } finally {
      lighting.dispose();
      scene.dispose();
      engine.dispose();
    }
  });
});

describe('night bloom', () => {
  it('glows only in the dark, grows with darkness and survives quality switches', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    try {
      lighting.setQuality('standard');
      lighting.setTimeOfDay(12);
      expect(lighting.bloomDiagnostics()).toMatchObject({
        enabled: false,
        weight: 0,
        glowMask: false,
      });

      lighting.setTimeOfDay(1);
      const night = lighting.bloomDiagnostics();
      expect(night.enabled).toBe(true);
      expect(night.weight).toBeGreaterThan(0);
      // Only the night lights bloom: they mark themselves while bloom is on.
      expect(night.glowMask).toBe(true);

      // Economy has no post-processing; returning at night restores the glow.
      lighting.setQuality('economy');
      expect(lighting.bloomDiagnostics()).toMatchObject({
        enabled: false,
        weight: 0,
        glowMask: false,
      });
      lighting.setQuality('standard');
      expect(lighting.bloomDiagnostics()).toEqual(night);

      // Dawn fades it out before the day switches it off.
      const weights = [4, 5, 5.5, 6, 6.5, 7, 8, 9].map((hour) => {
        lighting.setTimeOfDay(hour);
        return lighting.bloomDiagnostics().weight;
      });
      for (let i = 1; i < weights.length; i++)
        expect(weights[i]).toBeLessThanOrEqual(weights[i - 1]);
      expect(weights.at(-1)).toBe(0);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

describe('world lighting ownership', () => {
  it('shares composed shadows with the first-person camera without rendering a duplicate map', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const eyeCamera = new FreeCamera('eyes', new Vector3(0, 2, -5), scene);
    const lighting = new WorldLighting(scene, camera, [eyeCamera]);
    try {
      lighting.staticShadow.addShadowCaster(MeshBuilder.CreateBox('house', {}, scene));
      const avatar = MeshBuilder.CreateBox('avatar', {}, scene);
      lighting.shadow.addShadowCaster(avatar);
      const sun = lighting.shadow.getLight();
      const composed = lighting.shadow.getShadowMap()!;
      const cached = lighting.staticShadow.getShadowMap()!;
      let dynamicRefreshes = 0;
      composed.onAfterRenderObservable.add(() => dynamicRefreshes++);
      for (const active of [camera, eyeCamera, camera, eyeCamera]) {
        scene.activeCamera = active;
        expect(sun.getShadowGenerator(active)).toBe(lighting.shadow);
        expect(sun.getShadowGenerator()).toBe(lighting.staticShadow);
        expect([...sun.getShadowGenerators()!.values()]).toEqual([
          lighting.staticShadow,
          lighting.shadow,
        ]);
        const before = dynamicRefreshes;
        scene.render();
        expect(dynamicRefreshes - before).toBe(1);
        expect(composed.renderList).toContain(avatar);
        expect(lighting.shadow.getShadowMap()).toBe(composed);
        expect(lighting.staticShadow.getShadowMap()).toBe(cached);
      }
      expect(lighting.staticShadow.refreshes).toBe(1);
      lighting.dispose();
      expect(sun.getShadowGenerators()).toBeNull();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('keeps the palette, lights and shadow casters across quality switches and camera movement', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const eyeCamera = new FreeCamera('eyes', Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera, [eyeCamera]);
    try {
      const caster = MeshBuilder.CreateBox('caster', {}, scene);
      lighting.shadow.addShadowCaster(caster);
      const shadowMap = lighting.shadow.getShadowMap();
      const sun = lighting.shadow.getLight();
      const direction = sun.direction.clone();
      const lights = [...scene.lights];
      const palette = () => {
        const imageProcessing = scene.imageProcessingConfiguration;
        return {
          toneMappingEnabled: imageProcessing.toneMappingEnabled,
          toneMappingType: imageProcessing.toneMappingType,
          exposure: imageProcessing.exposure,
          contrast: imageProcessing.contrast,
          colorCurvesEnabled: imageProcessing.colorCurvesEnabled,
          saturation: imageProcessing.colorCurves?.globalSaturation,
          vignetteEnabled: imageProcessing.vignetteEnabled,
        };
      };
      const initialPalette = palette();
      for (const quality of ['standard', 'standard', 'economy', 'economy', 'standard'] as const) {
        lighting.setQuality(quality);
        expect(palette()).toEqual(initialPalette);
        expect(scene.shadowsEnabled).toBe(quality === 'standard');
        expect(scene.lights).toEqual(lights);
        if (quality === 'standard') {
          const pipelines = scene.postProcessRenderPipelineManager.supportedPipelines;
          expect(pipelines).toHaveLength(1);
          expect(pipelines[0].cameras).toEqual([camera, eyeCamera]);
        }
        expect(lighting.shadow.getShadowMap()).toBe(shadowMap);
        expect(shadowMap?.renderList).toHaveLength(1);
        expect(shadowMap?.renderList?.[0]).toBe(caster);
      }

      // The sun trails the target by at most half a snap step along each of its axes.
      const ideal = (target: Vector3) => target.subtract(direction.normalizeToNew().scale(150));
      for (const target of [new Vector3(15, 0, -22), new Vector3(-400, 5, 600)]) {
        lighting.follow(target);
        expect(sun.direction.equals(direction)).toBe(true);
        expect(Vector3.Distance(sun.position, ideal(target))).toBeLessThan(5);
      }

      lighting.dispose();
      expect(scene.lights).toHaveLength(0);
      expect(lighting.shadow.getShadowMap()).toBeNull();
      expect(lighting.staticShadow.getShadowMap()).toBeNull();
      expect(scene.imageProcessingConfiguration.applyByPostProcess).toBe(false);
      expect(caster.isDisposed()).toBe(false);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});
