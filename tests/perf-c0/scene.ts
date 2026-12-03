import type { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Material } from '@babylonjs/core/Materials/material';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import type { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { loadWorldHeader, validateWorldManifest } from '../../packages/contracts/src/index';
import { GpuRenderTimer } from '../../apps/client/src/diagnostics/gpu-timer';
import { StaticShadowGenerator } from '../../apps/client/src/rendering/environment/lighting';
import { applyNearTerrainOrder } from '../../apps/client/src/rendering/terrain-order';
import { WorldView } from '../../apps/client/src/rendering/world-view';
import { CellStreamer } from '../../apps/client/src/streaming/cells';
import { VerifiedResources } from '../../apps/client/src/streaming/resources';
import { boundsRect, captureFrame, type ShadowPass } from './capture';
import { FrameQueryPool, type GpuSample } from './frame-queries';
import { comparePixels } from './terrain-order-check';
import {
  matchesLayer,
  scenarioLayers,
  standardTarget,
  type Scenario,
  type Scope,
  type Variant,
} from './metrics';

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
const fixedEpoch = Date.UTC(2026, 10, 16, 12);
const neutralPhysics = { retainStatic() {}, releaseStatic() {} };

function disableLightingAndPlugins(view: WorldView) {
  let disabledPlugins = 0;
  view.scene.lightsEnabled = false;
  view.scene.shadowsEnabled = false;
  view.scene.postProcessesEnabled = false;
  for (const material of view.scene.materials) {
    if (material instanceof PBRMaterial) material.unlit = true;
    if (material instanceof StandardMaterial) material.disableLighting = true;
    if (material.pluginManager) {
      // The pinned Babylon exposes no public deactivation API. Keep registrations for
      // disposal while excluding active plugins from shader injection and material binding.
      const manager = material.pluginManager as unknown as {
        _activePlugins: unknown[];
        _activePluginsForExtraEvents: unknown[];
      };
      if (
        !Array.isArray(manager._activePlugins) ||
        !Array.isArray(manager._activePluginsForExtraEvents)
      )
        throw new Error('Unsupported Babylon material plugin layout');
      disabledPlugins += manager._activePlugins.length;
      manager._activePlugins.length = 0;
      manager._activePluginsForExtraEvents.length = 0;
    }
    material.markAsDirty(Material.AllDirtyFlag);
    material.resetDrawCache();
  }
  return disabledPlugins;
}

async function start() {
  const params = new URLSearchParams(location.search);
  const requested = params.get('scenario');
  const scenario: Scenario = requested === 'standard' || requested === 'effects' ? requested : 'c0';
  const orderMode = scenario === 'standard' && params.get('terrainOrder') === '1';
  const world = await fetch('/world/manifest.json');
  if (!world.ok) throw new Error('Cannot read the benchmark world');
  const manifest = validateWorldManifest(await world.json());
  const resources = new VerifiedResources(manifest, new URL('/world/', location.href).href);
  const header = await loadWorldHeader(manifest, (path) => resources.read(path));
  const canvas = document.querySelector<HTMLCanvasElement>('#bench')!;
  const labels = document.querySelector<HTMLElement>('#labels')!;
  const view = new WorldView(canvas, labels, header, scenario === 'c0' ? 'economy' : 'standard');
  const { engine, scene } = view;
  const context = canvas.getContext('webgl2');
  if (!context) throw new Error('WebGL2 is required');
  const gl = context;
  engine.setHardwareScalingLevel(1);
  engine.resize();
  if (scenario === 'standard') {
    // Keep the game camera and streaming center fixed without adding a player or forcing LOD.
    const target = (view as unknown as { target: Vector3 }).target;
    target.set(standardTarget.x, standardTarget.y, standardTarget.z);
    (scene.activeCamera as ArcRotateCamera).setTarget(target, false, false, true);
  }
  if (scenario !== 'standard') scene.shadowsEnabled = false;
  view.setTimeOfDay(params.get('time') === '0' ? 0 : 12);
  view.setWorldTimeSource(() => fixedEpoch);
  view.setWeatherOverride({
    clouds: scenario === 'effects',
    precipitation: scenario === 'effects' ? 'rain' : 'none',
    fog: false,
  });
  const streamer = new CellStreamer(manifest, resources, neutralPhysics, view);
  view.onFrame((_, delta) => streamer.pumpFrame(delta));
  let drawRadius = 0;
  let readyRadius = 0;
  view.onCameraFrame(() => {
    const area = view.graphicalArea();
    streamer.setPreview(area.center, area.drawRadius);
    drawRadius = area.drawRadius;
    readyRadius = streamer.graphicsReadyRadius(area.center, area.drawRadius);
    view.setStreamingRadius(readyRadius);
  });
  const began = performance.now();
  let readySince: number | undefined;
  while (true) {
    const now = await frame();
    if (streamer.problem) throw new Error(String(streamer.problem));
    if (now - began > Number(params.get('timeout') ?? 180_000))
      throw new Error(
        `Preview did not settle (visible radius ${readyRadius}/${drawRadius}, near/far ${JSON.stringify(streamer.groupResidency())})`,
      );
    if (streamer.backgroundReady && drawRadius > 0 && readyRadius >= drawRadius - 0.01) {
      readySince ??= now;
      if (now - readySince >= 1200) break;
    } else readySince = undefined;
  }
  const readySeconds = (performance.now() - began) / 1000;

  // Keep the resident city, camera, fixed weather phase and fades while sampling only render work.
  engine.stopRenderLoop();
  const disabledPlugins = scenario === 'c0' ? disableLightingAndPlugins(view) : 0;
  const render = () => {
    engine.beginFrame();
    try {
      scene.render();
    } finally {
      engine.endFrame();
    }
  };
  const warm = async (ms: number) => {
    const started = await frame();
    let now = started;
    do {
      render();
      now = await frame();
    } while (now - started < ms);
  };
  const shadowPasses = new Map<number, ShadowPass>();
  const sun = scene.getLightByName('sun');
  const staticShadow = scenario === 'standard' ? sun?.getShadowGenerator() : null;
  if (scenario === 'standard') {
    const staticMap = staticShadow?.getShadowMap();
    const dynamicMap = sun?.getShadowGenerator(scene.activeCamera)?.getShadowMap();
    if (!(staticShadow instanceof StaticShadowGenerator) || !staticMap || !dynamicMap)
      throw new Error('The standard preview requires both game shadow maps');
    shadowPasses.set(staticMap.renderPassId, 'static');
    shadowPasses.set(dynamicMap.renderPassId, 'dynamic');
  }
  const takeCapture = () => captureFrame(scene, gl, render, shadowPasses, orderMode);
  const captureStaticRefresh = () => {
    if (!(staticShadow instanceof StaticShadowGenerator)) return null;
    const before = staticShadow.refreshes;
    staticShadow.invalidate();
    const capture = takeCapture();
    if (staticShadow.refreshes !== before + 1 || staticShadow.incomplete)
      throw new Error('Static shadow map did not complete its untimed refresh');
    return capture;
  };
  await warm(1800);
  const shadowSample = captureStaticRefresh();
  let sample = takeCapture();
  let fadedMesh: string | null = null;
  if (scenario === 'effects' && sample.inventory.calls.transparent === 0) {
    // When the stationary preview has no natural occlusion fade, exercise one real
    // drawn city surface. Keep that same material and opacity throughout the effects suite.
    const ids = [...new Set(sample.draws.filter((d) => d.layer === 'opaque').map((d) => d.meshId))];
    const meshes = ids.flatMap((id) => {
      const mesh = id === null ? undefined : sample.drawnMeshes.get(id);
      return mesh ? [mesh] : [];
    });
    const clip = (value: number) => Math.min(1, Math.max(0, value));
    const candidates = meshes
      .filter(
        (mesh) =>
          !mesh.hasThinInstances &&
          !mesh.hasInstances &&
          (mesh.material instanceof PBRMaterial || mesh.material instanceof StandardMaterial),
      )
      .map((mesh) => {
        const { left, top, right, bottom } = boundsRect(mesh, scene);
        const area = (clip(right) - clip(left)) * (clip(bottom) - clip(top));
        return { mesh, area };
      })
      .filter(({ area }) => area > 0)
      .sort((a, b) => b.area - a.area || a.mesh.name.localeCompare(b.mesh.name, 'en'));
    const mesh = candidates[0]?.mesh;
    const material = mesh?.material?.clone('s66-faded-surface');
    if (!mesh || !material) throw new Error('No drawn city mesh for the transparent test');
    material.alpha = 0.5;
    material.transparencyMode = Material.MATERIAL_ALPHABLEND;
    material.disableDepthWrite = true;
    mesh.material = material;
    fadedMesh = mesh.name;
    await warm(1800);
    sample = takeCapture();
  }
  const enabled = new Map<Mesh, boolean>();
  const layers = new Map<Variant, Set<Mesh>>();
  for (const variant of scenarioLayers[scenario]) {
    const meshes = new Set<Mesh>();
    for (const capture of shadowSample ? [sample, shadowSample] : [sample]) {
      for (const draw of capture.draws) {
        if (draw.meshId === null || !matchesLayer(draw, variant)) continue;
        const mesh = capture.drawnMeshes.get(draw.meshId)!;
        enabled.set(mesh, mesh.isVisible);
        meshes.add(mesh);
      }
    }
    layers.set(variant, meshes);
  }
  const baselineAutoClear = scene.autoClear;
  const setVariant = (variant: Variant) => {
    if (orderMode) {
      if (variant === 'terrain-order-default') scene.setRenderingOrder(0, null);
      else applyNearTerrainOrder(scene);
      return;
    }
    scene.autoClear = variant === 'sky-clear' ? false : baselineAutoClear;
    for (const [mesh, wasVisible] of enabled)
      mesh.isVisible = wasVisible && !layers.get(variant)?.has(mesh);
  };

  const diagnostics = view.renderingDiagnostics();
  const rendererInfo = gl.getExtension('WEBGL_debug_renderer_info');
  const selectedGroups = () =>
    streamer
      .diagnostics()
      .groups.filter((g) => g.current)
      .map(({ id, current, version }) => ({ id, current, version }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
  const passport = {
    scenario,
    quality: diagnostics.quality,
    mapVersion: manifest.mapVersion,
    worldId: manifest.worldId,
    framebuffer: { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight },
    devicePixelRatio,
    hardwareScaling: engine.getHardwareScalingLevel(),
    context: gl.getContextAttributes(),
    renderer: {
      ...diagnostics.renderer,
      unmasked: rendererInfo
        ? (gl.getParameter(rendererInfo.UNMASKED_RENDERER_WEBGL) as string)
        : null,
    },
    timerSupported: !!gl.getExtension('EXT_disjoint_timer_query_webgl2'),
    camera: diagnostics.camera,
    viewMatrix: scene.activeCamera?.getViewMatrix().asArray() ?? null,
    projectionMatrix: scene.activeCamera?.getProjectionMatrix().asArray() ?? null,
    time: view.hour,
    weather: diagnostics.weather,
    fixedEpoch,
    pipeline: diagnostics.pipeline,
    lights: scene.lightsEnabled,
    shadows: scene.shadowsEnabled,
    shadowMaps: diagnostics.shadowMaps,
    disabledPlugins,
    fades: fadedMesh === null ? null : { mesh: fadedMesh, alpha: 0.5 },
    ready: {
      drawRadius,
      readyRadius,
      backgroundReady: streamer.backgroundReady,
      seconds: readySeconds,
      ...streamer.groupResidency(),
      activeCells: streamer.diagnostics().graphicsActive.sort(),
      groups: selectedGroups(),
    },
  };
  const cloudDraws = sample.draws.filter((draw) => draw.group === 1);
  const canTimeCloud = cloudDraws.length === 1 && cloudDraws[0].layer === 'cloud-deck';
  const canTimeClear = scenario === 'c0' && sample.inventory.calls['sky-clear'] === 1;
  const staticRefreshes = () =>
    staticShadow instanceof StaticShadowGenerator ? staticShadow.refreshes : 0;

  function captureOrderVisual() {
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const active = scene.activeCamera!;
    const state = () =>
      JSON.stringify({
        groups: selectedGroups(),
        view: active.getViewMatrix().asArray(),
        projection: active.getProjectionMatrix().asArray(),
      });
    const readFrame = () => {
      const { inventory } = takeCapture();
      if (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) !== null)
        throw new Error('Expected the composed frame on the default framebuffer');
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return { inventory, pixels, png: canvas.toDataURL('image/png') };
    };
    const before = staticRefreshes();
    const fixedState = state();
    const on = readFrame();
    try {
      setVariant('terrain-order-default');
      const off = readFrame();
      return {
        on: on.inventory,
        off: off.inventory,
        onPng: on.png,
        offPng: off.png,
        ...comparePixels(on.pixels, off.pixels, width, height),
        staticRefreshes: staticRefreshes() - before,
        sameLodAndCamera: fixedState === state(),
      };
    } finally {
      setVariant('baseline');
    }
  }

  async function measure(variant: Variant, scope: Scope, warmMs: number, sampleMs: number) {
    setVariant(variant);
    // Rebuild the cached map after changing caster visibility. Only the steady frame is timed.
    const shadowRefresh = orderMode ? null : captureStaticRefresh();
    const capture = takeCapture();
    await warm(warmMs);
    const beforeTimed = staticRefreshes();
    const timer = scope === 'frame' ? new FrameQueryPool(gl) : new GpuRenderTimer(gl, 1);
    const onContextLost = () => timer.contextLost();
    canvas.addEventListener('webglcontextlost', onContextLost);
    const originalClear = engine.clear;
    const beforeGroup =
      scope === 'cloud-group' && canTimeCloud
        ? scene.onBeforeRenderingGroupObservable.add(() => beginScope(), 1 << 1)
        : null;
    const afterGroup = beforeGroup
      ? scene.onAfterRenderingGroupObservable.add(() => timer.end(), 1 << 1)
      : null;
    let currentFrame = 0;
    let starts = 0;
    let hidden = false;
    const timestamps: { id: number; atMs: number; drawCalls: number; activeIndices: number }[] = [];
    const gpu: GpuSample[] = [];
    function poll() {
      if (timer instanceof FrameQueryPool) timer.poll(gpu);
      else {
        const sample = timer.poll();
        if (sample) gpu.push(sample);
      }
    }
    function beginScope() {
      starts++;
      timer.begin(currentFrame);
    }
    if (scope === 'default-clear' && canTimeClear) {
      engine.clear = (color, backBuffer, depth, stencil) => {
        if (!backBuffer || engine._currentFramebuffer)
          return originalClear.call(engine, color, backBuffer, depth, stencil);
        beginScope();
        try {
          return originalClear.call(engine, color, backBuffer, depth, stencil);
        } finally {
          timer.end();
        }
      };
    }
    let status;
    try {
      let now = await frame();
      const started = now;
      do {
        poll();
        if (gl.isContextLost() || timer.status === 'context-lost') {
          onContextLost();
          break;
        }
        hidden ||= document.hidden;
        currentFrame++;
        if (scope === 'frame') beginScope();
        try {
          render();
        } finally {
          if (scope === 'frame') timer.end();
        }
        timestamps.push({
          id: currentFrame,
          atMs: now - started,
          drawCalls: engine._drawCalls.current,
          activeIndices: scene.getActiveIndices(),
        });
        now = await frame();
      } while (now - started < sampleMs);
      // Drain submitted queries without drawing extra frames. Pending pool entries expire.
      if (timer instanceof FrameQueryPool) {
        while (timer.pending) {
          poll();
          if (timer.pending) await new Promise((resolve) => setTimeout(resolve, 16));
        }
      } else {
        const n = gpu.length;
        for (let attempt = 0; attempt < 12 && timer.status === 'collecting'; attempt++) {
          poll();
          if (gpu.length > n) break;
          await frame();
        }
      }
      if (gl.isContextLost()) onContextLost();
    } finally {
      status = timer.status;
      timer.dispose();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      engine.clear = originalClear;
      scene.onBeforeRenderingGroupObservable.remove(beforeGroup);
      scene.onAfterRenderingGroupObservable.remove(afterGroup);
    }
    return {
      variant,
      scope,
      hidden,
      requestedIntervals: starts,
      gpu,
      timestamps,
      inventory: capture.inventory,
      shadowRefresh: shadowRefresh?.inventory ?? null,
      staticRefreshes: staticRefreshes(),
      timedStaticRefreshes: staticRefreshes() - beforeTimed,
      queries: {
        status,
        busySkips: timer.busySkips,
        disjoint: timer.disjoint,
        expired: timer.expired,
        lost: timer.lostQueries,
        errors: timer.errors,
        conflicts: timer.conflicts,
        invalidResults: timer.invalidResults,
      },
      framebuffer: { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight },
    };
  }

  const bench = {
    passport,
    baseline: sample.inventory,
    baselineShadowRefresh: shadowSample?.inventory ?? null,
    canTimeClear,
    canTimeCloud,
    captureOrderVisual,
    measure,
    dispose() {
      streamer.dispose();
      view.dispose();
    },
  };
  window.s66Passes = bench;
  document.title = 'S-66 ' + scenario + ' ready';
  if (params.get('capture') === '1') engine.runRenderLoop(() => scene.render());
  return bench;
}

export type PassBench = Awaited<ReturnType<typeof start>>;
declare global {
  interface Window {
    s66Passes?: PassBench;
    s66PassesError?: string;
  }
}

void start().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  window.s66PassesError = message;
  console.error(error);
});
