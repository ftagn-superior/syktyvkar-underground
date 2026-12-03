import { expect, it, vi } from 'vitest';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { Material } from '@babylonjs/core/Materials/material';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBox } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import { RenderingGroup } from '@babylonjs/core/Rendering/renderingGroup';
import { Scene } from '@babylonjs/core/scene';
import { applyNearTerrainOrder, markNearTerrain, nearTerrainLast } from './terrain-order';

it('partitions marked meshes and preserves painter order and ties inside each partition', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  try {
    const first = new StandardMaterial('first', scene);
    const second = new StandardMaterial('second', scene);
    const groundA = CreateBox('ground-11_6:static', {}, scene);
    const groundB = CreateBox('ground-11_6-x0:static', {}, scene);
    const building = CreateBox('osm-way-1258973447', {}, scene);
    const far = CreateBox('ground', {}, scene);
    groundA.material = far.material = first;
    groundB.material = building.material = second;
    markNearTerrain(groundA);
    markNearTerrain(groundB);

    const [a, b, c, d] = [groundA, groundB, building, far].map((mesh) => mesh.subMeshes[0]);
    expect(nearTerrainLast(a, c)).toBeGreaterThan(0);
    expect(nearTerrainLast(d, b)).toBeLessThan(0);
    expect(nearTerrainLast(a, b)).toBe(RenderingGroup.PainterSortCompare(a, b));
    expect(nearTerrainLast(c, d)).toBe(RenderingGroup.PainterSortCompare(c, d));
    groundB.material = first;
    expect(nearTerrainLast(b, a)).toBe(0);
    expect([b, a].sort(nearTerrainLast)).toEqual([b, a]);
  } finally {
    scene.dispose();
    engine.dispose();
  }
});

it('installs the sort for main group 0, keeping alpha queues and the shadow renderer independent', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const order: string[] = [];
  const render = vi.spyOn(SubMesh.prototype, 'render').mockImplementation(function (this: SubMesh) {
    order.push(this.getMesh().name);
    return this;
  });
  try {
    const camera = new FreeCamera('view', new Vector3(0, 0, -8), scene);
    camera.setTarget(Vector3.Zero());
    const sun = new DirectionalLight('sun', new Vector3(0, -1, 0), scene);
    const shadow = new ShadowGenerator(32, sun).getShadowMap()!;
    const terrain = CreateBox('near-ground', {}, scene);
    terrain.material = new StandardMaterial('ground-first-by-material', scene);
    markNearTerrain(terrain);
    const far = CreateBox('far-ground', {}, scene);
    far.material = new StandardMaterial('far', scene);
    const building = CreateBox('building', {}, scene);
    building.material = new StandardMaterial('building', scene);
    const fence = CreateBox('alpha-test', {}, scene);
    fence.material = new StandardMaterial('alpha-test', scene);
    fence.material.transparencyMode = Material.MATERIAL_ALPHATEST;
    const glass = CreateBox('transparent', {}, scene);
    glass.material = new StandardMaterial('transparent', scene);
    glass.material.transparencyMode = Material.MATERIAL_ALPHABLEND;
    const clouds = CreateBox('group-1', {}, scene);
    clouds.renderingGroupId = 1;
    clouds.material = new StandardMaterial('group-1', scene);

    scene.setRenderingOrder(0, null);
    scene.render();
    expect(order.splice(0)).toEqual([
      'near-ground',
      'far-ground',
      'building',
      'alpha-test',
      'transparent',
      'group-1',
    ]);
    applyNearTerrainOrder(scene);
    scene.render();
    expect(order).toEqual([
      'far-ground',
      'building',
      'near-ground',
      'alpha-test',
      'transparent',
      'group-1',
    ]);
    const shadowManager = Reflect.get(Reflect.get(shadow, '_objectRenderer'), '_renderingManager');
    expect(Reflect.get(shadowManager, '_customOpaqueSortCompareFn')[0]).toBeUndefined();
  } finally {
    render.mockRestore();
    scene.dispose();
    engine.dispose();
  }
});
