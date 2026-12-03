import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import type { Scene } from '@babylonjs/core/scene';
import { coverage, type DrawingLayer, type Rect, type TerrainLod } from './metrics';

type Clear = { target: number; color: boolean; depth: boolean; stencil: boolean };
export type ShadowPass = 'static' | 'dynamic';
type Draw = {
  api: (typeof drawApis)[number];
  target: number;
  primitive: number;
  count: number;
  instances: number;
  blend: boolean;
  depthTest: boolean;
  mesh: string | null;
  meshId: number | null;
  group: number | null;
  layer: DrawingLayer;
  terrain?: TerrainLod;
  shadow?: ShadowPass;
  mainOpaque0?: boolean;
};
const drawApis = [
  'drawArrays',
  'drawElements',
  'drawArraysInstanced',
  'drawElementsInstanced',
] as const;

function terrainLod(mesh: Mesh | undefined): TerrainLod | undefined {
  if (mesh?.name.startsWith('ground-') && mesh.name.endsWith(':static')) return 'terrain-near';
  if (mesh?.metadata?.gltf?.extras?.su?.partId === 'ground') return 'terrain-far';
  return undefined;
}

function drawingLayer(mesh: Mesh | undefined, blend: boolean, lod?: TerrainLod): DrawingLayer {
  if (!mesh) return 'internal';
  if (mesh.name === 'cloud-layer') return 'cloud-deck';
  if (mesh.name.startsWith('precipitation-')) return 'precipitation';
  if (lod || mesh.name.startsWith('ground-')) return 'terrain';
  return blend ? 'transparent' : 'opaque';
}

export function boundsRect(mesh: Mesh, scene: Scene): Rect {
  const box = mesh.getBoundingInfo().boundingBox;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const corner of box.vectorsWorld) {
    const p = Vector3.TransformCoordinates(corner, scene.getTransformMatrix());
    const x = (1 + p.x) / 2;
    const y = (1 - p.y) / 2;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return { left, top, right, bottom };
}

/** One untimed camera frame. Draw callbacks and GL queries are installed only for this capture. */
export function captureFrame(
  scene: Scene,
  gl: WebGL2RenderingContext,
  render: () => void,
  shadowPasses?: ReadonlyMap<number, ShadowPass>,
  trackOrder = false,
) {
  const commands: (Clear | Draw)[] = [];
  const rectangles = new Map<number, { layer: DrawingLayer; rect: Rect }>();
  const targets = new Map<WebGLFramebuffer, number>();
  const targetId = () => {
    const target = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    if (!target) return 0;
    if (!targets.has(target)) targets.set(target, targets.size + 1);
    return targets.get(target)!;
  };
  let drawing: Mesh | undefined;
  const drawnMeshes = new Map<number, Mesh>();
  const observers = scene.meshes
    .filter((mesh): mesh is Mesh => mesh instanceof Mesh)
    .map((mesh) => ({
      mesh,
      observer: mesh.onBeforeDrawObservable.add(() => {
        drawing = mesh;
      }),
    }));
  const restore: (() => void)[] = [];
  const engine = scene.getEngine();
  let opaque0 = false;
  try {
    if (trackOrder) {
      const originalRender = SubMesh.prototype.render;
      SubMesh.prototype.render = function (enableAlphaMode) {
        const mesh = this.getMesh();
        const material = this.getMaterial();
        opaque0 =
          mesh.renderingGroupId === 0 &&
          engine.currentRenderPassId === scene.activeCamera?.renderPassId &&
          !!material &&
          !material.needAlphaBlendingForMesh(mesh) &&
          !material.needAlphaTestingForMesh(mesh) &&
          gl.getParameter(gl.COLOR_WRITEMASK).some(Boolean);
        try {
          return originalRender.call(this, enableAlphaMode);
        } finally {
          opaque0 = false;
        }
      };
      restore.push(() => {
        SubMesh.prototype.render = originalRender;
      });
    }
    for (const api of drawApis) {
      const original = gl[api] as (...args: number[]) => void;
      const indexed = api.startsWith('drawElements');
      const instanced = api.endsWith('Instanced');
      gl[api] = (...args: number[]) => {
        const mesh = drawing;
        drawing = undefined;
        const blend = gl.isEnabled(gl.BLEND);
        const terrain = terrainLod(mesh);
        const shadow = shadowPasses?.get(engine.currentRenderPassId);
        const layer = drawingLayer(mesh, blend, terrain);
        if (mesh) {
          drawnMeshes.set(mesh.uniqueId, mesh);
          // Rain/snow vertices are positioned in the shader. Their CPU bounds are not coverage.
          if (!shadow && layer !== 'precipitation' && !rectangles.has(mesh.uniqueId))
            rectangles.set(mesh.uniqueId, { layer, rect: boundsRect(mesh, scene) });
        }
        commands.push({
          api,
          primitive: args[0],
          count: args[indexed ? 1 : 2],
          instances: instanced ? args.at(-1)! : 1,
          target: targetId(),
          blend,
          depthTest: gl.isEnabled(gl.DEPTH_TEST),
          mesh: mesh?.name ?? null,
          meshId: mesh?.uniqueId ?? null,
          group: mesh?.renderingGroupId ?? null,
          layer,
          terrain,
          shadow,
          mainOpaque0: opaque0 || undefined,
        });
        original.apply(gl, args);
      };
      restore.push(() => {
        gl[api] = original;
      });
    }
    const originalClear = gl.clear;
    gl.clear = (mask) => {
      commands.push({
        target: targetId(),
        color: (mask & gl.COLOR_BUFFER_BIT) !== 0,
        depth: (mask & gl.DEPTH_BUFFER_BIT) !== 0,
        stencil: (mask & gl.STENCIL_BUFFER_BIT) !== 0,
      });
      originalClear.call(gl, mask);
    };
    restore.push(() => {
      gl.clear = originalClear;
    });
    render();
  } finally {
    for (const undo of restore) undo();
    for (const { mesh, observer } of observers) mesh.onBeforeDrawObservable.remove(observer);
  }
  const footprints = [...rectangles.values()];
  const draws = commands.filter((command): command is Draw => 'api' in command);
  const clearCalls = commands.filter((command): command is Clear => 'color' in command);
  const calls = {
    'sky-clear': clearCalls.filter((c) => c.target === 0 && c.color).length,
    terrain: 0,
    'terrain-near': 0,
    'terrain-far': 0,
    'cloud-deck': 0,
    precipitation: 0,
    transparent: 0,
    opaque: 0,
    internal: 0,
  };
  for (const draw of draws) {
    calls[draw.layer]++;
    if (draw.terrain) calls[draw.terrain]++;
  }
  const inventory = {
    commands,
    calls,
    overlap: coverage(footprints.map(({ rect }) => rect)),
    overlapByLayer: Object.fromEntries(
      ['terrain', 'opaque', 'cloud-deck', 'transparent'].map((layer) => [
        layer,
        coverage(footprints.filter((item) => item.layer === layer).map(({ rect }) => rect)),
      ]),
    ),
  };
  return { inventory, drawnMeshes, draws };
}

export type CaptureInventory = ReturnType<typeof captureFrame>['inventory'];
