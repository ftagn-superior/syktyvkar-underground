import { Engine } from '@babylonjs/core/Engines/engine';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import '@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Scene } from '@babylonjs/core/scene';
import { describe, expect, it, vi } from 'vitest';
import { RenderEffectDiagnostics } from '../diagnostics/render-effects';
import { SessionHistory } from '../diagnostics/session-history';
import {
  SHARED_SHADOW_BABYLON_VERSION,
  SharedShadowDepthWrapper,
  sharedShadowPinCount,
} from './shared-shadow-depth';

function fixture() {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const history = new SessionHistory();
  const diagnostics = new RenderEffectDiagnostics(engine, scene, history);
  const material = new StandardMaterial('opaque', scene);
  const wrapper = new SharedShadowDepthWrapper(material, scene);
  material.shadowDepthWrapper = wrapper;
  const shadow = new ShadowGenerator(32, new DirectionalLight('sun', new Vector3(0, -1, 0), scene));
  const mesh = (name: string) => {
    const instance = MeshBuilder.CreateBox(name, {}, scene);
    instance.material = material;
    return instance;
  };
  const depth = async (mesh: Mesh) => {
    const subMesh = mesh.subMeshes[0];
    await vi.waitFor(() => expect(shadow.isReady(subMesh, false, false)).toBe(true));
    return wrapper.getEffect(subMesh, shadow, engine.currentRenderPassId)!.effect!;
  };
  return {
    engine,
    scene,
    material,
    wrapper,
    shadow,
    history,
    mesh,
    depth,
    dispose() {
      diagnostics.dispose();
      scene.dispose();
      engine.dispose();
    },
  };
}

describe('shared Babylon shadow depth programs', () => {
  it('guards the Babylon 9.35 private contract and shares only the program across draw wrappers', async () => {
    expect(
      Engine.Version,
      'Re-check the private ShadowDepthWrapper contract before upgrading Babylon',
    ).toBe(SHARED_SHADOW_BABYLON_VERSION);
    const f = fixture();
    try {
      expect(f.wrapper.sharingSupported).toBe(true);
      const a = f.mesh('batch-a'),
        b = f.mesh('batch-b');
      const effect = await f.depth(a);
      expect(await f.depth(b)).toBe(effect);
      expect(f.wrapper.getEffect(a.subMeshes[0], f.shadow, 0)).not.toBe(
        f.wrapper.getEffect(b.subMeshes[0], f.shadow, 0),
      );
      expect(f.wrapper.getEffect(a.subMeshes[0], f.shadow, 17)?.effect).toBe(effect);
      expect(f.history.snapshot().effects.prepare.depth.created).toBe(1);
      expect(effect._refCount).toBe(3);
      f.shadow.useExponentialShadowMap = true;
      const separate = await f.depth(b);
      expect(separate).not.toBe(effect);
      expect(f.history.snapshot().effects.prepare.depth.created).toBe(2);
      expect(effect._refCount).toBe(2);
      expect(separate._refCount).toBe(2);
      expect(sharedShadowPinCount(f.scene)).toBe(2);
      a.dispose();
      b.dispose();
      expect(effect._refCount).toBe(1);
      expect(separate._refCount).toBe(1);
      const next = f.mesh('batch-after-disposal');
      expect(await f.depth(next)).toBe(separate);
      f.wrapper.dispose();
      expect(sharedShadowPinCount(f.scene)).toBe(0);
      expect(effect.isDisposed).toBe(true);
      expect(separate.isDisposed).toBe(true);
      expect(Object.values((f.engine as any)._compiledEffects)).not.toContain(separate);
    } finally {
      f.dispose();
    }
  });

  it('releases the previous variant on base recompilation and releases replaced material bindings', async () => {
    const f = fixture();
    try {
      const a = f.mesh('batch');
      a.receiveShadows = true;
      const old = await f.depth(a);
      f.material.disableLighting = true;
      f.scene.incrementRenderId();
      const updated = await f.depth(a);
      expect(updated).not.toBe(old);
      expect(old.isDisposed).toBe(true);
      expect(sharedShadowPinCount(f.scene)).toBe(1);
      a.material = new StandardMaterial('replacement', f.scene);
      expect(updated.isDisposed).toBe(true);
      expect(sharedShadowPinCount(f.scene)).toBe(0);
    } finally {
      f.dispose();
    }
  });

  it('retains the pinned effect through an engine effect rebuild and frees it with the material', async () => {
    const f = fixture();
    try {
      const mesh = f.mesh('batch');
      const effect = await f.depth(mesh);
      mesh.dispose();
      const rebuild = vi.spyOn(effect, '_prepareEffect');
      (f.engine as any)._rebuildEffects();
      expect(rebuild).toHaveBeenCalledOnce();
      expect(await f.depth(f.mesh('batch-after-restore'))).toBe(effect);
      f.material.dispose();
      expect(effect.isDisposed).toBe(true);
      expect(sharedShadowPinCount(f.scene)).toBe(0);
    } finally {
      f.dispose();
    }
  });
});
