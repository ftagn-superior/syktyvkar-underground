import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import { RenderingGroup } from '@babylonjs/core/Rendering/renderingGroup';
import type { Scene } from '@babylonjs/core/scene';

const nearTerrain = new WeakSet<AbstractMesh>();

export function markNearTerrain(mesh: AbstractMesh): void {
  nearTerrain.add(mesh);
}

export function nearTerrainLast(a: SubMesh, b: SubMesh): number {
  const groundA = nearTerrain.has(a.getMesh());
  const groundB = nearTerrain.has(b.getMesh());
  if (groundA === groundB) return RenderingGroup.PainterSortCompare(a, b);
  return groundA ? 1 : -1;
}

export function applyNearTerrainOrder(scene: Scene): void {
  scene.setRenderingOrder(0, nearTerrainLast);
}
