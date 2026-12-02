import { describe, expect, it, vi } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { SharedShadowDepthWrapper, sharedShadowPinCount } from '../shared-shadow-depth';
import { WorldLighting } from './lighting';

describe('static shadow preparation', () => {
  const fixture = () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera('camera', 0, 1, 120, Vector3.Zero(), scene);
    const lighting = new WorldLighting(scene, camera);
    lighting.setQuality('standard');
    return { engine, scene, lighting };
  };

  it('only warms the active static pass and returns to the caller render pass', async () => {
    const { engine, scene, lighting } = fixture();
    const generator = lighting.staticShadow;
    const owner = new AbortController();
    const mesh = MeshBuilder.CreateBox('template', {}, scene);
    const material = new StandardMaterial('caster', scene);
    mesh.material = material;
    material.shadowDepthWrapper = new SharedShadowDepthWrapper(material, scene);
    try {
      expect(await generator.warmCaster(mesh, false, owner.signal)).toBe(false); // No KHR support.
      engine.getCaps().parallelShaderCompile = { COMPLETION_STATUS_KHR: 0x91b1 };
      lighting.setQuality('economy');
      expect(await generator.warmCaster(mesh, false, owner.signal)).toBe(false);
      lighting.setQuality('standard');
      const passId = engine.currentRenderPassId;
      expect(await generator.warmCaster(mesh, false, owner.signal)).toBe(true);
      expect(engine.currentRenderPassId).toBe(passId);
      expect(generator.incomplete).toBe(false);
      expect(generator.refreshes).toBe(0);
      expect(sharedShadowPinCount(scene)).toBe(1);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it.each(['owner', 'quality', 'context', 'timeout', 'error'] as const)(
    'falls back after %s without pinning a partially warmed effect',
    async (reason) => {
      const { engine, scene, lighting } = fixture();
      engine.getCaps().parallelShaderCompile = { COMPLETION_STATUS_KHR: 0x91b1 };
      const generator = lighting.staticShadow;
      const mesh = MeshBuilder.CreateBox('template', {}, scene);
      const material = new StandardMaterial('caster', scene);
      mesh.material = material;
      material.shadowDepthWrapper = new SharedShadowDepthWrapper(material, scene);
      const owner = new AbortController();
      // Produce a depth entry but hold readiness false to exercise the in-flight path.
      const original = ShadowGenerator.prototype.isReady;
      let generated = false;
      const mock = vi.spyOn(ShadowGenerator.prototype, 'isReady').mockImplementation(function (
        this: ShadowGenerator,
        ...args
      ) {
        if (!original.apply(this, args)) return false;
        if (reason === 'error') throw new Error('forced shader failure');
        if (!generated) {
          generated = true;
          if (reason === 'owner') owner.abort();
          else if (reason === 'quality') lighting.setQuality('economy');
          else if (reason === 'context') engine.onContextLostObservable.notifyObservers(engine);
        }
        return false;
      });
      try {
        expect(await generator.warmCaster(mesh, false, owner.signal)).toBe(false);
        expect(mock).toHaveBeenCalled();
        const depth = material.shadowDepthWrapper.getEffect(
          mesh.subMeshes[0],
          generator,
          generator.getShadowMap()!.renderPassId,
        )?.effect;
        expect(depth).toBeDefined();
        expect(sharedShadowPinCount(scene)).toBe(0);
        expect(generator.incomplete).toBe(false);
        expect(generator.refreshes).toBe(0);
        expect(engine.currentRenderPassId).toBe(0);
        mesh.dispose();
        expect(depth!.isDisposed).toBe(true);
      } finally {
        mock.mockRestore();
        scene.dispose();
        engine.dispose();
      }
    },
  );
});
