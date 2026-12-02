import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { describe, expect, it } from 'vitest';
import { compiledEffectCount, RenderEffectDiagnostics } from './render-effects';
import { SessionHistory } from './session-history';

describe('engine effect diagnostics', () => {
  it('distinguishes existing/cache-hit effects, recreations and shadow variants', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    let ms = 0;
    const clock = () => (ms += 5);
    const history = new SessionHistory({ clock });
    const source = { vertexSource: 'void main() {}', fragmentSource: 'void main() {}' };
    const create = (defines: string) =>
      engine.createEffect(
        source,
        {
          attributes: [],
          defines,
          uniformsNames: [],
          samplers: [],
          fallbacks: null,
          onCompiled: null,
          onError: null,
        },
        engine,
      );
    const original = engine.createEffect;
    const existing = create('');
    const diagnostics = new RenderEffectDiagnostics(engine, scene, history, clock);
    try {
      expect(create('')).toBe(existing);
      history.beginFrame(20, 10, true);
      const depth = create('#define SM_LIGHTTYPE_DIRECTIONALLIGHT');
      expect(create('#define SM_LIGHTTYPE_DIRECTIONALLIGHT')).toBe(depth);
      depth.dispose();
      depth.dispose();
      expect(create('#define SM_LIGHTTYPE_DIRECTIONALLIGHT')).not.toBe(depth);
      expect(compiledEffectCount(engine)).toBe(2);
      history.endFrame('rendered');
      const snapshot = history.snapshot();
      expect(snapshot.effects.prepare.main).toMatchObject({ hits: 1, created: 0 });
      expect(snapshot.effects.frame.depth).toMatchObject({ hits: 1, created: 2 });
      expect(snapshot.events.records).toMatchObject([
        {
          name: 'render.effect',
          frameId: 1,
          fields: { effectKind: 'depth', effectPhase: 'frame' },
        },
        {
          name: 'render.effect',
          frameId: 1,
          fields: { effectKind: 'depth', effectPhase: 'frame' },
        },
      ]);
    } finally {
      diagnostics.dispose();
      expect(engine.createEffect).toBe(original);
      scene.dispose();
      engine.dispose();
    }
  });
});
