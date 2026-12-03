import { expect, it } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import { GraphicsResidency } from './gpu-bytes';

it('keeps a shared GPU texture in the residency totals until the final owner is released', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  try {
    const texture = RawTexture.CreateRGBATexture(new Uint8Array(64), 4, 4, scene, false);
    const shared = texture.clone();
    expect(shared.getInternalTexture()).toBe(texture.getInternalTexture());
    const residency = new GraphicsResidency();
    const old = {},
      staged = {};
    residency.track(old, [], [texture, texture]);
    residency.track(staged, [], [shared]);
    expect(residency.bytes()).toMatchObject({ textureBytes: 64, totalBytes: 64, peakBytes: 64 });
    residency.release(old);
    residency.release(old);
    expect(residency.bytes().textureBytes).toBe(64);
    residency.release(staged);
    expect(residency.bytes()).toMatchObject({ textureBytes: 0, totalBytes: 0, peakBytes: 64 });
  } finally {
    scene.dispose();
    engine.dispose();
  }
});
