import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { Material } from '@babylonjs/core/Materials/material';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import '@babylonjs/core/Rendering/edgesRenderer';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { BuildingViews } from '../../apps/client/src/rendering/buildings';
import { StaticViews } from '../../apps/client/src/rendering/statics';
import { StaticShadowGenerator } from '../../apps/client/src/rendering/environment/lighting';
import { applyNearTerrainOrder } from '../../apps/client/src/rendering/terrain-order';
import { applyRadialFog, type RadialState } from '../../apps/client/src/rendering/radial-fog';
import { houses, light, shadowSize, sun } from './camera';
import { createScene } from './scene';
import { json, type Backend } from './runtime';
import type { GL } from './drawing';
import type { WorldDefinition, WorldManifest } from '../../packages/contracts/src/index';

// GLB materials explicitly set OPAQUE, so mesh.visibility alone cannot fade them.
// As in BuildingViews, retain the shared source and lazily own a blended copy.
function houseFade(radial: RadialState) {
  const shared = new Map<AbstractMesh, Material>();
  const copies = new Map<Material, Material>();
  function blend(source: Material): Material {
    const cached = copies.get(source);
    if (cached) return cached;
    const copy = source.clone('house-fade-' + source.name);
    if (!copy) throw Error('Cannot clone ' + source.name);
    copies.set(source, copy);
    if (source instanceof MultiMaterial && copy instanceof MultiMaterial) {
      copy.subMaterials = source.subMaterials.map((m) => (m ? blend(m) : null));
    } else {
      copy.alpha = source.alpha * 0.22;
      copy.transparencyMode = Material.MATERIAL_ALPHABLEND;
    }
    return copy;
  }
  return (mesh: AbstractMesh, faded: boolean) => {
    const source = shared.get(mesh) ?? mesh.material;
    if (!source) throw Error('No house material on ' + mesh.name);
    shared.set(mesh, source);
    mesh.material = faded ? blend(source) : source;
    if (faded) applyRadialFog(mesh, radial, 0);
  };
}

export async function original(gl: GL): Promise<Backend> {
  const data = await json<WorldDefinition & WorldManifest>('original.json');
  const { scene, camera } = createScene(gl);
  applyNearTerrainOrder(scene);
  const ambient = new HemisphericLight('sky', Vector3.Up(), scene);
  ambient.diffuse = new Color3(0.85, 0.91, 1);
  ambient.groundColor = new Color3(0.45, 0.46, 0.5);
  ambient.intensity = 0.85;
  const direction = new Vector3(...sun).negate().normalize();
  const noon = new DirectionalLight('sun', direction, scene);
  noon.diffuse = new Color3(1, 0.95, 0.85);
  noon.intensity = 2.1;
  noon.autoCalcShadowZBounds = false;
  const shadow = new StaticShadowGenerator(shadowSize, noon);
  shadow.bias = 0.0003;
  shadow.normalBias = 0.05;
  shadow.cache(
    () => {},
    () => {},
  );
  const radial = { center: Vector3.Zero(), radius: 200, time: 1e9, appearMs: 1 };
  const views = new BuildingViews(scene, shadow, data, radial);
  const statics = new StaticViews(scene, shadow);
  const models = new Map(data.buildings.map((b) => [b.entityId, b]));
  const boxes = new Map(data.entities.map((b) => [b.entityId, b]));
  const roots = new Map<string, TransformNode>();
  let changeMaterial: ReturnType<typeof houseFade> | undefined;
  let faded = false,
    key = '';
  return {
    async stage(tiles, read) {
      const ids = new Set(
        tiles.flatMap((t) => t.layers.flatMap((l) => l.entries.map((e) => e.entityId))),
      );
      const instances = [...ids].flatMap((id) => models.get(id) ?? []);
      await views.prepareAssets(
        data,
        instances.map((b) => b.assetId),
        async (path) => new Uint8Array(await read(path)),
      );
      return () => {
        for (const b of instances) {
          const root = views.add(b, data.assets[b.assetId].version);
          if (root && houses.includes(b.entityId)) roots.set(b.entityId, root);
        }
        for (const id of ids) if (boxes.has(id)) statics.add(boxes.get(id)!, 'city');
      };
    },
    complete() {
      if (shadow.incomplete) shadow.invalidate();
      return !shadow.incomplete && scene.isReady();
    },
    draw(f, stats) {
      camera.apply(f);
      const l = light(f.p);
      if (key !== l.key) {
        key = l.key;
        noon.position = new Vector3(l.x, 0, l.z).subtract(direction.scale(l.extent));
        noon.shadowFrustumSize = l.extent;
        noon.shadowMinZ = 0.1;
        noon.shadowMaxZ = 2 * l.extent;
        shadow.resetProjection();
        shadow.invalidate();
      }
      radial.center.set(f.p.x, f.p.y, f.p.z);
      radial.radius = f.radius;
      radial.time += 17;
      const center = new Vector3(l.x, f.p.y, l.z);
      views.update(
        undefined,
        camera.position,
        Vector3.Zero(),
        0.1,
        radial.time,
        0.017,
        center,
        f.radius,
        true,
      );
      statics.updateShadows(center, f.radius);
      if (faded !== f.p.fade) {
        const t = performance.now();
        faded = f.p.fade;
        changeMaterial ??= houseFade(radial);
        for (const id of houses)
          for (const mesh of roots.get(id)!.getChildMeshes()) {
            if (!mesh.getTotalVertices()) continue;
            changeMaterial(mesh, faded);
            if (faded) shadow.removeShadowCaster(mesh);
            else shadow.addShadowCaster(mesh);
          }
        shadow.invalidate();
        stats.edit = performance.now() - t;
      }
      const before = shadow.refreshes;
      scene.render(false);
      stats.refreshed = before !== shadow.refreshes;
    },
  };
}
