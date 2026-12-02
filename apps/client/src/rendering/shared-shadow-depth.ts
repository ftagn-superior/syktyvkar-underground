import { Engine } from '@babylonjs/core/Engines/engine';
import type { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { DrawWrapper } from '@babylonjs/core/Materials/drawWrapper';
import type { Effect } from '@babylonjs/core/Materials/effect';
import type { Material } from '@babylonjs/core/Materials/material';
import { ShadowDepthWrapper } from '@babylonjs/core/Materials/shadowDepthWrapper';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import { RandomGUID } from '@babylonjs/core/Misc/guid';
import type { Observer } from '@babylonjs/core/Misc/observable';
import type { Node } from '@babylonjs/core/node';
import type { Scene } from '@babylonjs/core/scene';

export const SHARED_SHADOW_BABYLON_VERSION = '9.35.0';

type DepthEntry = {
  drawWrapper: DrawWrapper[];
  mainDrawWrapper: DrawWrapper;
  depthDefines: string;
  token: string;
};
type MakeEffect = (
  subMesh: SubMesh,
  defines: string[],
  generator: ShadowGenerator,
  passId: number,
) => Effect | null;
type BabylonDepth = {
  _makeEffect: MakeEffect;
  _deleteDepthWrapperEffect: (subMesh: SubMesh) => void;
  _subMeshToEffect: Map<SubMesh, [Effect, number]>;
  _subMeshToDepthWrapper: {
    mm: Map<SubMesh, Map<ShadowGenerator, DepthEntry>>;
    set(subMesh: SubMesh, generator: ShadowGenerator, entry: DepthEntry): void;
  };
  _meshes: Map<AbstractMesh, Observer<Node>>;
};
const babylon = (wrapper: ShadowDepthWrapper) => wrapper as unknown as BabylonDepth;
const stock = babylon(ShadowDepthWrapper.prototype);
const scenePins = new WeakMap<Scene, number>();

export function sharedShadowPinCount(scene: Scene) {
  return scenePins.get(scene) ?? 0;
}

/**
 * The miss path stays in Babylon, including its shader injection. Per-submesh draw state
 * still belongs to Babylon. A wrapper shares the resulting Effect only when its base
 * program and shadow defines match; the wrapper's injection options are fixed.
 */
export class SharedShadowDepthWrapper extends ShadowDepthWrapper {
  readonly sharingSupported: boolean;
  private readonly cache = new Map<Effect, Map<string, Effect>>();
  private readonly bound = new Map<SubMesh, Effect>();
  private readonly warming = new WeakSet<SubMesh>();
  private readonly observedMeshes = new Map<
    AbstractMesh,
    { subMeshes: Set<SubMesh>; remove: () => void }
  >();
  private readonly stopObserving?: () => void;
  private disposed = false;

  constructor(
    material: Material,
    private readonly scene: Scene,
  ) {
    super(material, scene, { standalone: true });
    const internals = babylon(this);
    this.sharingSupported =
      Engine.Version === SHARED_SHADOW_BABYLON_VERSION &&
      typeof stock._makeEffect === 'function' &&
      typeof stock._deleteDepthWrapperEffect === 'function' &&
      internals._subMeshToEffect instanceof Map &&
      internals._subMeshToDepthWrapper?.mm instanceof Map &&
      typeof internals._subMeshToDepthWrapper.set === 'function' &&
      internals._meshes instanceof Map;
    if (!this.sharingSupported) return;
    // Babylon's own observer updates its base-effect map and releases entries first.
    const changed = material.onEffectCreatedObservable.add(({ effect, subMesh }) => {
      if (!subMesh) return;
      this.observeSubMesh(subMesh);
      const previous = this.bound.get(subMesh);
      if (previous && previous !== effect) {
        this.bound.delete(subMesh);
        this.dropUnusedBase(previous);
      }
    });
    const disposed = material.onDisposeObservable.addOnce(() => this.dispose());
    this.stopObserving = () => {
      material.onEffectCreatedObservable.remove(changed);
      material.onDisposeObservable.remove(disposed);
    };
  }

  static {
    // Babylon 9.35 declares _makeEffect private but dispatches it through the prototype.
    Object.defineProperty(this.prototype, '_makeEffect', {
      configurable: true,
      writable: true,
      value: function (this: SharedShadowDepthWrapper, ...args: Parameters<MakeEffect>) {
        return this.sharingSupported
          ? this.makeSharedEffect(...args)
          : stock._makeEffect.call(this, ...args);
      },
    });
  }

  private observeSubMesh(subMesh: SubMesh) {
    const mesh = subMesh.getMesh();
    const existing = this.observedMeshes.get(mesh);
    if (existing) {
      existing.subMeshes.add(subMesh);
      return;
    }
    const changed = mesh.onMaterialChangedObservable.add(() => {
      if (mesh.material !== this.baseMaterial) this.forgetMesh(mesh, true);
    });
    const disposed = mesh.onDisposeObservable.addOnce(() => this.forgetMesh(mesh, false));
    this.observedMeshes.set(mesh, {
      subMeshes: new Set([subMesh]),
      remove: () => {
        mesh.onMaterialChangedObservable.remove(changed);
        mesh.onDisposeObservable.remove(disposed);
        this.observedMeshes.delete(mesh);
      },
    });
  }

  private forgetMesh(mesh: AbstractMesh, materialChanged: boolean) {
    const internals = babylon(this);
    const observed = this.observedMeshes.get(mesh);
    if (!observed) return;
    for (const subMesh of observed.subMeshes) {
      if (materialChanged) {
        internals._deleteDepthWrapperEffect(subMesh);
        internals._subMeshToEffect.delete(subMesh);
      }
      const base = this.bound.get(subMesh);
      this.bound.delete(subMesh);
      if (materialChanged && base) this.dropUnusedBase(base);
    }
    const stockObserver = internals._meshes.get(mesh);
    if (stockObserver) mesh.onDisposeObservable.remove(stockObserver);
    internals._meshes.delete(mesh);
    observed.remove();
  }

  private dropUnusedBase(base: Effect) {
    for (const other of this.bound.values()) if (base === other) return;
    this.dropBase(base);
  }

  private dropBase(base: Effect) {
    const variants = this.cache.get(base);
    if (!variants) return;
    this.cache.delete(base);
    for (const effect of variants.values()) effect.dispose();
    base.dispose();
    scenePins.set(this.scene, sharedShadowPinCount(this.scene) - variants.size);
  }

  private pin(base: Effect, defines: string, effect: Effect) {
    let variants = this.cache.get(base);
    if (!variants) {
      this.cache.set(base, (variants = new Map()));
      // Retain the identity of the base program when all attached batches are idle/disposed.
      base._refCount++;
    }
    if (variants.has(defines)) return;
    effect._refCount++;
    variants.set(defines, effect);
    scenePins.set(this.scene, sharedShadowPinCount(this.scene) + 1);
  }

  beginWarm(subMesh: SubMesh): void {
    this.warming.add(subMesh);
  }

  endWarm(subMesh: SubMesh, generator: ShadowGenerator, ready: boolean): void {
    this.warming.delete(subMesh);
    if (!ready || this.disposed) return;
    const internals = babylon(this);
    const base = internals._subMeshToEffect.get(subMesh)?.[0];
    const entry = internals._subMeshToDepthWrapper.mm.get(subMesh)?.get(generator);
    const effect = entry?.mainDrawWrapper.effect;
    // Until the entire template is ready it owns only temporary draw references.
    if (base && entry && effect) this.pin(base, entry.depthDefines, effect);
  }

  clearPins(): void {
    for (const base of this.cache.keys()) this.dropBase(base);
  }

  private makeSharedEffect(
    subMesh: SubMesh,
    defines: string[],
    generator: ShadowGenerator,
    passId: number,
  ) {
    const internals = babylon(this);
    const source = internals._subMeshToEffect.get(subMesh);
    if (!source || !source[0].isReady()) return null;
    const [base, basePassId] = source;
    this.bound.set(subMesh, base);
    const key = defines.join('\n');
    const entries = internals._subMeshToDepthWrapper.mm.get(subMesh);
    const entry = entries?.get(generator);
    if (entry?.mainDrawWrapper.effect && entry.depthDefines === key) {
      const effect = entry.mainDrawWrapper.effect;
      if (!this.warming.has(subMesh)) this.pin(base, key, effect);
      return effect;
    }
    if (entry) {
      // Each entry owns one reference. Its additional pass wrappers are non-owning aliases.
      for (const wrapper of entry.drawWrapper) {
        if (!wrapper || wrapper === entry.mainDrawWrapper) continue;
        wrapper.effect = null;
        wrapper.dispose(true);
      }
      entry.mainDrawWrapper.dispose(true);
      entries!.delete(generator);
    }
    const shared = this.cache.get(base)?.get(key);
    if (!shared) {
      const effect = stock._makeEffect.call(this, subMesh, defines, generator, passId);
      if (effect && !this.warming.has(subMesh)) this.pin(base, key, effect);
      return effect;
    }
    const mainDrawWrapper = new DrawWrapper(this.scene.getEngine());
    const baseDefines = subMesh._getDrawWrapper(basePassId)?.defines;
    mainDrawWrapper.setEffect(
      shared,
      typeof baseDefines === 'string' ? null : (baseDefines ?? null),
    );
    const wrappers: DrawWrapper[] = [];
    wrappers[passId] = mainDrawWrapper;
    shared._refCount++;
    internals._subMeshToDepthWrapper.set(subMesh, generator, {
      mainDrawWrapper,
      drawWrapper: wrappers,
      depthDefines: key,
      token: RandomGUID(),
    });
    return shared;
  }

  override dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopObserving?.();
    for (const observer of this.observedMeshes.values()) observer.remove();
    if (this.sharingSupported) {
      const internals = babylon(this);
      for (const subMesh of internals._subMeshToDepthWrapper.mm.keys())
        internals._deleteDepthWrapperEffect(subMesh);
      internals._subMeshToEffect.clear();
      this.bound.clear();
      this.clearPins();
    }
    super.dispose();
    if (this.sharingSupported) babylon(this)._meshes.clear();
  }
}
