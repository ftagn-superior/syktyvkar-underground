import { abortablePreparation } from '../streaming/preparation';
import type { PreparationTrace } from '../diagnostics/preparation-trace';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import '@babylonjs/core/Meshes/thinInstanceMesh';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { BoundingInfo } from '@babylonjs/core/Culling/boundingInfo';
import { Ray } from '@babylonjs/core/Culling/ray';
import { Material } from '@babylonjs/core/Materials/material';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { SharedShadowDepthWrapper } from './shared-shadow-depth';
import { StaticShadowGenerator } from './environment/lighting';
import type { Scene } from '@babylonjs/core/scene';
import type { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import {
  buildingBounds,
  type BuildingInstance,
  type BuildingAssetManifest,
  type TreeRenderRecipe,
} from '@su/contracts';
import { applyRadialFog, type RadialState } from './radial-fog';
import { OcclusionFade } from './occlusion';
import { SpatialIndex } from './spatial-index';
import { treeIntersectsRay, treeRayDistance, treeTemplate } from './tree-geometry';
import { TreeMaterial, TREE_ATTRIBUTES } from './tree-material';
import { GraphicsResidency } from './gpu-bytes';
import { shadowCasterRadius } from './shadow-range';
import { withoutShadowInvalidation } from './shadow-casters';
import {
  staticHitVisible,
  staticObjectSelection,
  staticRayBounds,
  type StaticObjectHit,
} from './static-selection';

type Tree = {
  definition: BuildingInstance;
  recipe: TreeRenderRecipe;
  signature: string;
  references: number;
  matrix: Matrix;
  inverse: Matrix;
  minimum: Vector3;
  maximum: Vector3;
  born: number;
  fade: OcclusionFade;
  batch: Batch;
  hidden: boolean;
};
type Batch = {
  key: string;
  variant: string;
  mesh: Mesh;
  trees: Set<Tree>;
  waiting: number;
  capacity: number;
  matrices: Float32Array;
  attributes: Float32Array[];
  geometryBytes: number;
};
const vector = (v: { x: number; y: number; z: number }) => new Vector3(v.x, v.y, v.z);
const MAX_IDLE_PER_VARIANT = 24;
const MAX_IDLE_BATCHES = 96;
const MAX_IDLE_BYTES = 8 * 1024 * 1024;
const bufferBytes = (batch: Batch) => batch.capacity * (16 + 4 * TREE_ATTRIBUTES.length) * 4;
// Count both the CPU arrays and GPU copies, including each batch's unique geometry.
const retainedBytes = (batch: Batch) => 2 * (batch.geometryBytes + bufferBytes(batch));

/** Dense GPU batches by 125 m chunk, palette and render pass; no per-tree Babylon nodes. */
export class TreeViews {
  readonly supported: boolean;
  private readonly trees = new Map<string, Tree>();
  private readonly batches = new Map<string, Batch>();
  private readonly idle = new Set<Batch>();
  private readonly templates = new Map<string, Mesh>();
  private readonly materials = new Map<string, PBRMaterial>();
  private readonly dirty = new Set<Batch>();
  private readonly fading = new Set<string>();
  private readonly shadowed = new Set<string>();
  private shadowDirty = false;
  private readonly index = new SpatialIndex();

  constructor(
    private readonly scene: Scene,
    private readonly shadows: ShadowGenerator,
    private readonly radial?: RadialState,
    private readonly residency = new GraphicsResidency(),
  ) {
    const caps = scene.getEngine().getCaps();
    // Position/normal/color/part, four matrix columns and four recipe/state attributes.
    this.supported = !!caps.instancedArrays && caps.maxVertexAttribs >= 12;
  }
  has(id: string) {
    return this.trees.has(id);
  }
  isVisible(id: string): boolean {
    const tree = this.trees.get(id);
    return !!tree && !tree.hidden && tree.batch.mesh.isEnabled();
  }
  selection(id: string) {
    const tree = this.trees.get(id);
    if (!tree || tree.hidden) return;
    return staticObjectSelection(tree.definition, tree.minimum, tree.maximum);
  }
  pick(ray: Ray, protectedIds: ReadonlySet<string>): StaticObjectHit | undefined {
    let nearest: StaticObjectHit | undefined;
    for (const id of this.index.query(staticRayBounds(ray))) {
      const tree = this.trees.get(id)!;
      if (
        tree.hidden ||
        protectedIds.has(id) ||
        !ray.intersectsBoxMinMax(tree.minimum, tree.maximum)
      )
        continue;
      const distance = treeRayDistance(tree.recipe, Ray.Transform(ray, tree.inverse));
      if (
        distance !== undefined &&
        (!nearest || distance < nearest.distance) &&
        staticHitVisible(this.radial, ray, distance, tree.born)
      )
        nearest = {
          ...staticObjectSelection(tree.definition, tree.minimum, tree.maximum),
          distance,
        };
    }
    return nearest;
  }
  add(
    definition: BuildingInstance,
    descriptor: BuildingAssetManifest,
    recipe: TreeRenderRecipe,
    signature: string,
    hidden = false,
  ) {
    const previous = this.trees.get(definition.entityId);
    if (previous) {
      if (previous.signature !== signature)
        throw new Error(`Conflicting building/version: ${definition.entityId}`);
      previous.references++;
      return;
    }
    const bounds = buildingBounds(definition, descriptor.bounds);
    const matrix = Matrix.Compose(
      Vector3.One(),
      new Quaternion(
        definition.rotation.x,
        definition.rotation.y,
        definition.rotation.z,
        definition.rotation.w,
      ),
      vector(definition.position),
    );
    const tree: Tree = {
      definition,
      recipe,
      signature,
      references: 1,
      matrix,
      inverse: Matrix.Invert(matrix),
      minimum: vector(bounds.min),
      maximum: vector(bounds.max),
      born: this.radial
        ? hidden
          ? this.radial.time - this.radial.appearMs
          : performance.now()
        : 0,
      fade: new OcclusionFade(),
      batch: this.batch(definition, recipe, false, false),
      hidden,
    };
    this.attach(tree);
    this.trees.set(definition.entityId, tree);
    this.index.add(definition.entityId, bounds);
  }
  reveal(id: string): void {
    const tree = this.trees.get(id);
    if (!tree?.hidden) return;
    tree.batch.waiting--;
    tree.hidden = false;
    this.attach(tree);
    if (this.shadowed.has(id)) this.shadowDirty = true;
  }
  private attach(tree: Tree) {
    if (tree.hidden) tree.batch.waiting++;
    else {
      tree.batch.trees.add(tree);
      this.dirty.add(tree.batch);
    }
  }
  private detach(tree: Tree) {
    const batch = tree.batch;
    if (tree.hidden) {
      batch.waiting--;
      if (!batch.waiting && !batch.trees.size) this.dirty.add(batch);
    } else {
      batch.trees.delete(tree);
      this.dirty.add(batch);
    }
  }
  remove(id: string, force = false) {
    const tree = this.trees.get(id);
    if (!tree || (!force && --tree.references > 0)) return;
    this.trees.delete(id);
    this.index.remove(id);
    this.fading.delete(id);
    if (this.shadowed.has(id)) this.shadowDirty = true;
    this.shadowed.delete(id);
    this.detach(tree);
  }
  private warming = new Map<
    string,
    {
      recipe: TreeRenderRecipe;
      promise: Promise<void>;
      controller: AbortController;
      ready: boolean;
    }
  >();
  private recipeOwners = new Map<string, Set<object>>();
  prepareRecipe(recipe: TreeRenderRecipe, owner: object, trace?: PreparationTrace): Promise<void> {
    const palette = `${recipe.crownColor}:${recipe.trunkColor}:${recipe.foliage}`;
    let owners = this.recipeOwners.get(palette);
    if (!owners) this.recipeOwners.set(palette, (owners = new Set()));
    owners.add(owner);
    let record = this.warming.get(palette);
    if (!record) {
      const controller = new AbortController();
      const promise = this.prepareRecipeShaders(recipe, controller.signal, false, trace);
      record = { recipe, promise, controller, ready: false };
      const entry = record;
      this.warming.set(palette, record);
      void promise.then(
        () => {
          entry.ready = true;
        },
        () => {
          if (this.warming.get(palette) === entry) this.warming.delete(palette);
        },
      );
    } else if (!record.ready) {
      const finish = trace?.begin('sharedWaitMs');
      if (finish) void record.promise.then(finish, finish);
    }
    return record.promise;
  }
  private async prepareRecipeShaders(
    recipe: TreeRenderRecipe,
    signal: AbortSignal,
    shadowOnly = false,
    trace?: PreparationTrace,
  ) {
    signal.throwIfAborted();
    const batch = this.batch(
      {
        entityId: 'shader-preparation',
        assetId: 'tree',
        position: { x: -1e9, y: 0, z: -1e9 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
      recipe,
      false,
      false,
    );
    this.batches.delete(batch.key);
    const mesh = batch.mesh;
    mesh.setEnabled(false);
    try {
      mesh.thinInstanceSetBuffer(
        'matrix',
        Float32Array.from(Matrix.Identity().asArray()),
        16,
        false,
      );
      const attributes = [
        recipe.crowns[0],
        recipe.crowns[1],
        recipe.trunk,
        [0, 1, recipe.trunkBase, 0],
      ];
      for (let i = 0; i < TREE_ATTRIBUTES.length; i++)
        mesh.thinInstanceSetBuffer(TREE_ATTRIBUTES[i], Float32Array.from(attributes[i]), 4, false);
      mesh.thinInstanceCount = 1;
      this.residency.track(mesh, [mesh]);
      if (mesh.material && !shadowOnly) {
        const finish = trace?.begin('compileMs');
        try {
          await abortablePreparation(
            mesh.material.forceCompilationAsync(mesh, { useInstances: true }),
            signal,
            () => {},
          );
        } finally {
          finish?.();
        }
      }
      if (this.shadows instanceof StaticShadowGenerator)
        await this.shadows.warmCaster(mesh, true, signal, trace);
    } finally {
      this.disposeBatch(batch);
    }
  }
  async warmPreparedShadows(profile: AbortSignal): Promise<void> {
    for (const { recipe, promise, controller } of [...this.warming.values()]) {
      if (profile.aborted) return;
      const signal = AbortSignal.any([profile, controller.signal]);
      try {
        await abortablePreparation(promise, signal, () => {});
        await this.prepareRecipeShaders(recipe, signal, true);
      } catch {
        // A palette can disappear while switching quality; the next draw has its normal path.
      }
    }
  }
  clearShadowPins(): void {
    for (const material of this.materials.values())
      if (material.shadowDepthWrapper instanceof SharedShadowDepthWrapper)
        material.shadowDepthWrapper.clearPins();
  }
  releaseRecipe(recipe: TreeRenderRecipe, owner: object): void {
    const palette = `${recipe.crownColor}:${recipe.trunkColor}:${recipe.foliage}`;
    const owners = this.recipeOwners.get(palette);
    owners?.delete(owner);
    if (owners?.size) return;
    this.recipeOwners.delete(palette);
    if (
      [...this.trees.values()].some(
        (t) => `${t.recipe.crownColor}:${t.recipe.trunkColor}:${t.recipe.foliage}` === palette,
      )
    )
      return;
    for (const batch of [...this.batches.values(), ...this.idle]) {
      if (!batch.variant.startsWith(palette + ':')) continue;
      this.dirty.delete(batch);
      this.batches.delete(batch.key);
      this.disposeBatch(batch);
    }
    this.warming.get(palette)?.controller.abort();
    this.warming.delete(palette);
    const template = this.templates.get(palette);
    if (template) {
      this.residency.release(template);
      template.dispose(false, false);
    }
    this.templates.delete(palette);
    for (const [key, material] of this.materials)
      if (key.startsWith(palette + ':')) {
        material.shadowDepthWrapper?.dispose();
        material.dispose(false, false);
        this.materials.delete(key);
      }
  }
  private batch(
    definition: BuildingInstance,
    recipe: TreeRenderRecipe,
    shadow: boolean,
    transparent: boolean,
  ): Batch {
    const palette = `${recipe.crownColor}:${recipe.trunkColor}:${recipe.foliage}`;
    // Give the few translucent occluders individual sorting bounds, preserving alpha blending.
    const key = `${Math.floor(definition.position.x / 125)},${Math.floor(definition.position.z / 125)}:${palette}:${shadow}:${transparent ? definition.entityId : ''}`;
    let batch = this.batches.get(key);
    if (batch) return batch;
    const variant = `${palette}:${shadow}:${transparent}`;
    batch = [...this.idle].find((candidate) => candidate.variant === variant);
    if (batch) {
      this.idle.delete(batch);
      batch.key = key;
      batch.mesh.name = `tree-batch:${key}`;
      this.batches.set(key, batch);
      return batch;
    }
    let template = this.templates.get(palette);
    if (!template) {
      template = new Mesh(`tree-template:${palette}`, this.scene);
      template.sideOrientation = Material.CounterClockWiseSideOrientation;
      const data = treeTemplate(recipe.crownColor, recipe.trunkColor, recipe.foliage);
      const vertices = new VertexData();
      Object.assign(vertices, {
        positions: data.positions,
        normals: data.normals,
        indices: data.indices,
        colors: data.colors,
      });
      vertices.applyToMesh(template);
      template.setVerticesData('suTreePart', data.parts, false, 1);
      template.setEnabled(false);
      this.residency.track(template, [template]);
      this.templates.set(palette, template);
    }
    const materialKey = `${palette}:${transparent}`;
    let material = this.materials.get(materialKey);
    if (!material) {
      material = new PBRMaterial(`tree-material:${materialKey}`, this.scene);
      material.metallic = 0;
      material.roughness = 0.9;
      material.transparencyMode = transparent
        ? Material.MATERIAL_ALPHABLEND
        : Material.MATERIAL_OPAQUE;
      new TreeMaterial(material, this.radial, recipe.foliage);
      // Standalone: the depth shader must not wait for the batch to be drawn on screen first.
      // A chunk beside the view still casts into it, and may never enter the main pass.
      material.shadowDepthWrapper = new SharedShadowDepthWrapper(material, this.scene);
      this.materials.set(materialKey, material);
    }
    const mesh = template.clone(`tree-batch:${key}`, null, true)!;
    // Babylon attaches thin-instance buffers to Geometry; chunks must not overwrite each other.
    mesh.makeGeometryUnique();
    mesh.doNotSyncBoundingInfo = true;
    mesh.material = material;
    mesh.isPickable = false;
    mesh.setEnabled(false);
    mesh.receiveShadows = true;
    mesh.freezeWorldMatrix();
    if (this.radial) applyRadialFog(mesh, this.radial, 0);
    if (shadow) withoutShadowInvalidation(this.shadows, () => this.shadows.addShadowCaster(mesh));
    batch = {
      key,
      variant,
      mesh,
      trees: new Set(),
      waiting: 0,
      capacity: 0,
      matrices: new Float32Array(0),
      attributes: [],
      geometryBytes: template.getTotalVertices() * 11 * 4 + template.getTotalIndices() * 4,
    };
    this.residency.track(mesh, [mesh]);
    this.batches.set(key, batch);
    return batch;
  }
  update(
    rays: Ray[],
    center: Vector3 | undefined,
    visibleRadius: number,
    now: number,
    seconds: number,
    opaque = false,
  ) {
    const selected = new Set(this.fading);
    for (const ray of rays) {
      const end = ray.origin.add(ray.direction.scale(ray.length));
      for (const id of this.index.query({
        min: Vector3.Minimize(ray.origin, end),
        max: Vector3.Maximize(ray.origin, end),
      }))
        selected.add(id);
    }
    const radius = Math.min(320, shadowCasterRadius(this.shadows), visibleRadius);
    const candidates =
      visibleRadius <= 0
        ? new Set<string>()
        : center
          ? this.index.query({
              min: center.subtract(new Vector3(radius, 0, radius)),
              max: center.add(new Vector3(radius, 0, radius)),
            })
          : new Set(this.trees.keys());
    for (const id of new Set([...this.shadowed, ...candidates])) {
      if (candidates.has(id) === this.shadowed.has(id)) continue;
      this.shadowDirty = true;
      if (candidates.has(id)) this.shadowed.add(id);
      else this.shadowed.delete(id);
      selected.add(id);
    }
    for (const id of selected) {
      const tree = this.trees.get(id);
      if (!tree) continue;
      const blocked =
        !tree.hidden &&
        rays.some(
          (ray) =>
            ray.length > 0 &&
            ray.intersectsBoxMinMax(tree.minimum, tree.maximum) &&
            treeIntersectsRay(tree.recipe, Ray.Transform(ray, tree.inverse)),
        );
      const previousOpacity = tree.fade.opacity;
      if (opaque) tree.fade.clear();
      const opacity = tree.fade.update(blocked, now, seconds);
      const shadow = this.shadowed.has(id);
      const transparent = opacity < 1;
      const batch = this.batch(tree.definition, tree.recipe, shadow, transparent);
      if (batch !== tree.batch) {
        this.detach(tree);
        tree.batch = batch;
        this.attach(tree);
      } else if (opacity !== previousOpacity) this.dirty.add(batch);
      if (transparent || tree.fade.blocked) this.fading.add(id);
      else this.fading.delete(id);
    }
    this.flush();
  }
  private disposeBatch(batch: Batch): void {
    this.residency.release(batch.mesh);
    withoutShadowInvalidation(this.shadows, () => this.shadows.removeShadowCaster(batch.mesh));
    batch.mesh.dispose(false, false);
    this.idle.delete(batch);
  }
  private retire(batch: Batch): void {
    this.batches.delete(batch.key);
    batch.mesh.setEnabled(false);
    batch.mesh.thinInstanceCount = 0;
    if (!batch.capacity || retainedBytes(batch) > MAX_IDLE_BYTES) {
      this.disposeBatch(batch);
      return;
    }
    // Disabled casters stay registered: retaining their mesh also retains the depth shader.
    this.idle.add(batch);
    let bytes = [...this.idle].reduce((sum, candidate) => sum + retainedBytes(candidate), 0);
    for (const candidate of this.idle) {
      const sameVariant = [...this.idle].filter((idle) => idle.variant === batch.variant).length;
      if (
        this.idle.size <= MAX_IDLE_BATCHES &&
        bytes <= MAX_IDLE_BYTES &&
        sameVariant <= MAX_IDLE_PER_VARIANT
      )
        break;
      if (
        this.idle.size <= MAX_IDLE_BATCHES &&
        bytes <= MAX_IDLE_BYTES &&
        candidate.variant !== batch.variant
      )
        continue;
      bytes -= retainedBytes(candidate);
      this.disposeBatch(candidate);
    }
  }
  /** Upload changed chunks in place; allocation and shader invalidation happen only on growth. */
  flush() {
    for (const batch of this.dirty) {
      const { mesh, trees } = batch;
      if (!trees.size) {
        if (batch.waiting) {
          mesh.setEnabled(false);
          mesh.thinInstanceCount = 0;
        } else this.retire(batch);
        continue;
      }
      const grew = trees.size > batch.capacity;
      if (grew) {
        batch.capacity = Math.max(8, 2 ** Math.ceil(Math.log2(trees.size)));
        batch.matrices = new Float32Array(batch.capacity * 16);
        batch.attributes = TREE_ATTRIBUTES.map(() => new Float32Array(batch.capacity * 4));
      }
      const { matrices, attributes } = batch;
      const minimum = new Vector3(Infinity, Infinity, Infinity),
        maximum = minimum.negate();
      let slot = 0;
      for (const tree of trees) {
        tree.matrix.copyToArray(matrices, slot * 16);
        attributes[0].set(tree.recipe.crowns[0], slot * 4);
        attributes[1].set(tree.recipe.crowns[1], slot * 4);
        attributes[2].set(tree.recipe.trunk, slot * 4);
        attributes[3].set([tree.born, tree.fade.opacity, tree.recipe.trunkBase, 0], slot * 4);
        Vector3.CheckExtends(tree.minimum, minimum, maximum);
        Vector3.CheckExtends(tree.maximum, minimum, maximum);
        slot++;
      }
      if (grew) {
        try {
          mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
          for (let i = 0; i < TREE_ATTRIBUTES.length; i++)
            mesh.thinInstanceSetBuffer(TREE_ATTRIBUTES[i], attributes[i], 4, false);
        } finally {
          this.residency.track(mesh, [mesh]);
        }
      }
      // Babylon uploads only this many matrices: set the new count before updating the buffer.
      mesh.thinInstanceCount = trees.size;
      if (!grew) {
        mesh.thinInstanceBufferUpdated('matrix');
        for (const attribute of TREE_ATTRIBUTES) mesh.thinInstanceBufferUpdated(attribute);
        // Direct array writes bypass Babylon's optional CPU matrix cache used by diagnostics.
        mesh._thinInstanceDataStorage.worldMatrices = null;
      }
      // Babylon cannot infer shader-deformed bounds from the unit template.
      mesh.setBoundingInfo(new BoundingInfo(minimum, maximum));
      mesh.setEnabled(true);
    }
    // Alpha and regrouping preserve the same silhouettes. Only membership changes redraw depth.
    if (this.shadowDirty) this.shadows.getShadowMap()?.resetRefreshCounter();
    this.shadowDirty = false;
    this.dirty.clear();
  }
  aggregateDiagnostics() {
    let fadedTrees = 0;
    for (const id of this.fading) if (this.trees.get(id)!.fade.opacity < 0.99) fadedTrees++;
    return {
      treeInstances: this.trees.size,
      treeBatches: this.batches.size,
      treePooledBatches: this.idle.size,
      treeInstanceBufferBytes: [...this.batches.values(), ...this.idle].reduce(
        (bytes, batch) => bytes + bufferBytes(batch),
        0,
      ),
      treePoolBytes: [...this.idle].reduce((bytes, batch) => bytes + retainedBytes(batch), 0),
      treeTemplates: this.templates.size,
      fadedTrees,
    };
  }
  diagnostics() {
    return [...this.trees.values()].map((tree) => ({
      entityId: tree.definition.entityId,
      assetId: tree.definition.assetId,
      position: { ...tree.definition.position },
      rotation: { ...tree.definition.rotation },
      bounds: {
        min: { x: tree.minimum.x, y: tree.minimum.y, z: tree.minimum.z },
        max: { x: tree.maximum.x, y: tree.maximum.y, z: tree.maximum.z },
      },
      opacity: tree.fade.opacity,
      occluded: tree.fade.blocked,
      groups: [{ id: 'shell', opacity: tree.fade.opacity, occluded: tree.fade.blocked }],
    }));
  }
  dispose() {
    for (const record of this.warming.values()) record.controller.abort();
    this.warming.clear();
    this.recipeOwners.clear();
    for (const id of this.trees.keys()) this.remove(id, true);
    this.flush();
    for (const batch of this.idle) this.disposeBatch(batch);
    for (const mesh of this.templates.values()) {
      this.residency.release(mesh);
      mesh.dispose(false, false);
    }
    for (const material of this.materials.values()) {
      material.shadowDepthWrapper?.dispose();
      material.dispose(false, false);
    }
    this.templates.clear();
    this.materials.clear();
  }
}
