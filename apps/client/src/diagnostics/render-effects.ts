import type { ThinEngine } from '@babylonjs/core/Engines/thinEngine';
import type { Effect } from '@babylonjs/core/Materials/effect';
import type { Material } from '@babylonjs/core/Materials/material';
import type { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import type { Scene } from '@babylonjs/core/scene';
import type { DiagnosticFields, SessionHistory } from './session-history';

type EffectCache = { _compiledEffects: Record<string, Effect> };

export function compiledEffectCount(engine: ThinEngine): number {
  return Object.keys((engine as unknown as EffectCache)._compiledEffects).length;
}

/** Counts engine cache entries; a check of an already attached draw effect never calls createEffect. */
export class RenderEffectDiagnostics {
  caster?: SubMesh;
  private readonly detach: () => void;

  constructor(
    engine: ThinEngine,
    scene: Scene,
    readonly history: SessionHistory,
    clock = () => performance.now(),
  ) {
    const seen = new WeakSet(Object.values((engine as unknown as EffectCache)._compiledEffects));
    const slowEffects = new WeakMap<Effect, DiagnosticFields>();
    const materials = new Map<Material, () => void>();
    const observeMaterial = (material: Material) => {
      if (materials.has(material)) return;
      const handle = material.onEffectCreatedObservable.add(({ effect, subMesh }) => {
        const fields = slowEffects.get(effect);
        if (!fields) return;
        fields.material ??= material.name.slice(0, 128);
        fields.meshPrefix ??= subMesh?.getMesh().name.split(':', 1)[0].slice(0, 128);
        slowEffects.delete(effect);
      });
      const disposed = material.onDisposeObservable.addOnce(() => materials.get(material)?.());
      materials.set(material, () => {
        material.onEffectCreatedObservable.remove(handle);
        material.onDisposeObservable.remove(disposed);
        materials.delete(material);
      });
    };
    for (const material of scene.materials) observeMaterial(material);
    const added = scene.onNewMaterialAddedObservable.add(observeMaterial);
    const createEffect = engine.createEffect;
    const wrap: ThinEngine['createEffect'] = (...args) => {
      const [name, options, , , defines] = args;
      const shader = typeof name === 'string' ? name : (name.vertex ?? 'inline');
      const kind =
        shader === 'shadowMap' ||
        (defines ?? ('defines' in options ? options.defines : '') ?? '').startsWith(
          '#define SM_LIGHTTYPE_',
        )
          ? 'depth'
          : 'main';
      const phase = kind === 'depth' ? 'effect-depth' : 'effect-main';
      history.trace(phase, 'start');
      const start = clock();
      try {
        const effect = createEffect.apply(engine, args);
        const created = !seen.has(effect);
        seen.add(effect);
        const end = clock();
        const caster = this.caster;
        const fields =
          created && end - start >= 4
            ? {
                shader,
                material: caster?.getMaterial()?.name,
                meshPrefix: caster?.getMesh().name.split(':', 1)[0],
              }
            : undefined;
        const record = history.effect(kind, created, start, end, fields);
        if (record && !record.fields.material) slowEffects.set(effect, record.fields);
        return effect;
      } finally {
        history.trace(phase, 'end');
      }
    };
    engine.createEffect = wrap;
    this.detach = () => {
      if (engine.createEffect === wrap) engine.createEffect = createEffect;
      scene.onNewMaterialAddedObservable.remove(added);
      for (const remove of materials.values()) remove();
    };
  }

  dispose(): void {
    this.detach();
  }
}
