import { FarGroups } from './far-groups';
import type { CameraFrameCounts, SessionHistory } from '../diagnostics/session-history';
import type { PreparationTrace } from '../diagnostics/preparation-trace';
import { GpuRenderTimer } from '../diagnostics/gpu-timer';
import { compiledEffectCount, RenderEffectDiagnostics } from '../diagnostics/render-effects';
import { sharedShadowPinCount } from './shared-shadow-depth';
import { rayBoundsDistance, type GraphicsProjection } from '../streaming/graphics-plan';
import type { GraphicsGroup, Bounds } from '@su/contracts';
import { Ray } from '@babylonjs/core/Culling/ray';
import { Engine } from '@babylonjs/core/Engines/engine';
import { Constants } from '@babylonjs/core/Engines/constants';
import { Scene } from '@babylonjs/core/scene';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Camera } from '@babylonjs/core/Cameras/camera';
import { Vector3, Quaternion, Matrix } from '@babylonjs/core/Maths/math.vector';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { createModelVisual, type ModelResourceReader } from './model-visual';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { LinesMesh } from '@babylonjs/core/Meshes/linesMesh';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { SceneInstrumentation } from '@babylonjs/core/Instrumentation/sceneInstrumentation';
import '@babylonjs/core/Rendering/edgesRenderer';
import {
  findReaction,
  buildingBounds,
  normalizeYaw,
  type ItemPose,
  type Vec3,
  type WorldDefinition,
  type WorldHeader,
  type WorldCell,
  type StaticEntityDefinition,
  type BuildingInstance,
  type BuildingAssetManifest,
  type WorldManifest,
} from '@su/contracts';
import { decorateWorld } from './world-decoration';
import { StaticViews } from './statics';
import { applyRadialFog, radialOpacity, type RadialState } from './radial-fog';
import { Frustum } from '@babylonjs/core/Maths/math.frustum';
import { BoundingInfo } from '@babylonjs/core/Culling/boundingInfo';
import { renderQualitySettings, type RenderQuality } from './render-quality';
import { WorldEnvironment } from './environment/world-environment';
import type { DayClock, WorldWeather } from '@su/contracts';
import { BuildingViews } from './buildings';
import {
  CameraOrbit,
  INITIAL_CAMERA_ANGLE,
  FIRST_PERSON,
  yawFromOrbit,
  orbitFromYaw,
} from './camera-controller';
import type { DisplayEntity, DisplayPlayer } from '../presentation/display-state';
import { ReactionSoundGate } from '../presentation/reaction-sounds';
import { reactionAssetUrl } from '../presentation/reaction-release';
import { createSign } from '../ui/player-sign';
import type { GameAudio } from '../audio/game-audio';
import { AvatarView } from './avatars/avatar-view';
import { createItemMesh } from './items';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import type { StaticObjectSelection } from './static-selection';

type EntityView = {
  root: TransformNode;
  label?: HTMLElement;
  material?: StandardMaterial;
  avatar?: AvatarView;
  labelText?: string;
  labelTransform?: string;
  reaction?: HTMLElement;
  reactionImage?: HTMLImageElement;
  reactionSequence?: number;
  reactionShownAt?: number;
  expiredReactionSequence?: number;
  chat?: HTMLElement;
  occlusion?: { at: number; blocked: boolean };
  chatSequence?: number;
  expiredChatSequence?: number;
};
type LabelAnchor = {
  label: HTMLElement;
  labelTransform?: string;
  reaction?: HTMLElement;
  chat?: HTMLElement;
};
const vector = (p: Vec3) => new Vector3(p.x, p.y, p.z);
/** Пределы масштаба колёсиком мыши относительно исходного кадра. */
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 30;
const NO_EDITOR_PINS: ReadonlySet<string> = new Set();
const COVERAGE_MATRIX_EPSILON = 1e-6;
const COVERAGE_SIGHT_EPSILON_SQUARED = 0.001 ** 2;

function sameCoverageMatrix(anchor: Matrix, current: Matrix): boolean {
  for (let i = 0; i < 16; i++) {
    const value = anchor.m[i];
    if (Math.abs(value - current.m[i]) > COVERAGE_MATRIX_EPSILON * Math.max(1, Math.abs(value)))
      return false;
  }
  return true;
}

type CameraFrame = {
  camera: Camera;
  matrix: Matrix;
  view: Matrix;
  planes: ReturnType<typeof Frustum.GetPlanes>;
  width: number;
  height: number;
  minZ: number;
  maxZ: number;
  ownPosition?: Vector3;
  sight?: Ray;
  editor?: {
    x: number;
    y: number;
    protectedIds?: ReadonlySet<string>;
    placement: boolean;
    candidates: ReadonlySet<string>;
  };
};

export class WorldView {
  readonly engine: Engine;
  readonly scene: Scene;
  private readonly camera: ArcRotateCamera;
  private readonly eyeCamera: FreeCamera;
  private firstPerson = false;
  private yaw = 0;
  private pitch = 0;
  private eyePosition?: Vec3;
  private overlayTest?: (from: Vec3, to: Vec3, targetId?: string) => boolean;
  private readonly environment: WorldEnvironment;
  private readonly shadow: ShadowGenerator;
  private readonly buildings: BuildingViews;
  private readonly statics: StaticViews;
  private manifest?: WorldManifest;
  private graphicsDefinitions?: () => Iterable<BuildingInstance>;
  private graphicsOwners = new Map<string, string>();
  private graphicsMemberBoxes = new WeakMap<BuildingInstance, Bounds>();
  private editorProtectedIds?: ReadonlySet<string>;
  private editorPicking = false;
  private cellBounds: BoundingInfo[] = [];
  private graphicalFrame?: { matrix: Matrix; x: number; z: number; radius: number };
  private readonly cellPreparations = new Set<Promise<unknown>>();
  private readonly radial: RadialState = {
    center: { x: 0, y: 0, z: 0 },
    radius: 0,
    time: 0,
    appearMs: 300,
  };
  private readonly dynamicRadial: RadialState = {
    center: { x: 0, y: 0, z: 0 },
    radius: 500,
    dynamic: true,
    time: 0,
    appearMs: 300,
  };
  private streamingRadius = 0;
  private readonly cameraOrbit = new CameraOrbit();
  private readonly instrumentation: SceneInstrumentation;
  private readonly entities = new Map<string, EntityView>();
  private audio?: GameAudio;
  private readonly reactionSounds = new ReactionSoundGate();
  private ring?: { mesh: Mesh; material: StandardMaterial; target?: string };
  private staticHighlight?: { mesh: LinesMesh; target?: string };
  private readonly landmarks: (LabelAnchor & { position: Vector3 })[] = [];
  private readonly target = Vector3.Zero();
  private readonly projection = Matrix.Identity();
  private readonly labelPosition = Vector3.Zero();
  private readonly projectedLabel = Vector3.Zero();
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private quality: RenderQuality;
  private zoom = Math.min(
    MAX_ZOOM,
    Math.max(MIN_ZOOM, Number(new URLSearchParams(location.search).get('initialZoom')) || 1),
  );
  private readonly farGroups: FarGroups;
  private editorRayUntil = 0;
  private editorSelectedGroup?: string;
  private readonly graphicsBoxes = new WeakMap<Bounds, BoundingInfo>();
  private readonly graphicsIds = new WeakMap<Bounds, string>();
  private readonly cameraFrameCounts: CameraFrameCounts = {
    lookups: 0,
    builds: 0,
    matrixReads: 0,
    viewportReads: 0,
  };
  private graphicsProjectionFrame?: CameraFrame;
  private coverageAnchor?: CameraFrame;
  private coverageRevision = 0;
  private editorPinSelection?: {
    candidates: ReadonlySet<string>;
    selected?: string;
    pins: ReadonlySet<string>;
  };
  private placementPins = 0;
  private touchMode = false;
  private readonly resize = () => {
    this.applyQuality();
    this.sizeCamera();
  };
  private frameHook?: (now: number, delta: number) => void;
  private diagnosticHistory?: SessionHistory;
  private effectDiagnostics?: RenderEffectDiagnostics;
  private gpuTimer?: GpuRenderTimer;
  private cameraFrameHook?: (now: number, delta: number) => void;
  private worldTimeSource: () => number = () => performance.now();
  private renderDeferred = false;
  private deferredFrames = 0;
  private lastFrame = performance.now();
  private readonly visibilityChanged = () => {
    // A suspended background tab is not a rendered frame. Keep visible slow frames intact.
    this.lastFrame = performance.now();
    this.diagnosticHistory?.visibility(!document.hidden);
    for (const view of this.entities.values()) view.avatar?.resetMotion();
    this.reactionSounds.suspend();
    if (document.hidden) {
      this.audio?.setListener(undefined);
      this.audio?.stopWorld();
    }
  };
  private followed?: string;
  private ownPosition?: Vector3;
  private disposed = false;
  private preparation?: Promise<void>;
  private ghost?: Mesh;
  private ghostType?: string;
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly labels: HTMLElement,
    private readonly definition: WorldDefinition | WorldHeader,
    quality: RenderQuality = 'standard',
  ) {
    this.quality = quality;
    this.engine = new Engine(canvas, true, {
      preserveDrawingBuffer: false,
      stencil: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.scene = new Scene(this.engine);
    // Игра не использует события указателя Babylon над мешами: без этого каждое движение
    // мыши запускало бы поиск по всем мешам города.
    this.scene.skipPointerMovePicking = true;
    this.instrumentation = new SceneInstrumentation(this.scene);
    this.scene.useRightHandedSystem = true;
    this.camera = new ArcRotateCamera(
      'isometric',
      INITIAL_CAMERA_ANGLE,
      Math.PI / 3.15,
      // Исходное удаление камеры: выше 10-этажных домов.
      120,
      Vector3.Zero(),
      this.scene,
    );
    this.camera.mode = Camera.ORTHOGRAPHIC_CAMERA;
    this.camera.minZ = 0.1;
    this.camera.maxZ = 300;
    this.camera.inputs.clear();
    this.eyeCamera = new FreeCamera('first-person', Vector3.Zero(), this.scene);
    this.eyeCamera.inputs.clear();
    this.eyeCamera.fov = FIRST_PERSON.fov;
    this.eyeCamera.fovMode = Camera.FOVMODE_VERTICAL_FIXED;
    this.eyeCamera.minZ = FIRST_PERSON.minZ;
    this.eyeCamera.maxZ = FIRST_PERSON.maxZ;
    this.scene.activeCamera = this.camera;
    this.environment = new WorldEnvironment(this.scene, this.camera, [this.eyeCamera]);
    this.shadow = this.environment.shadow;
    this.scene.onBeforeRenderObservable.add(() => {
      this.shadowSubmittedIndices = 0;
    });
    for (const shadow of [this.shadow, this.environment.staticShadow]) {
      let before = 0;
      shadow.onBeforeShadowMapRenderMeshObservable.add(() => {
        before = this.scene.getActiveIndices();
      });
      shadow.onAfterShadowMapRenderMeshObservable.add(() => {
        this.shadowSubmittedIndices += this.scene.getActiveIndices() - before;
      });
    }
    this.applyQuality();
    this.sizeCamera();
    // Неподвижный мир отбрасывает тени в кэшируемую карту; аватары и предметы — в покадровую.
    this.buildings = new BuildingViews(
      this.scene,
      this.environment.staticShadow,
      definition,
      this.radial,
      this.environment.nightLights,
    );
    this.farGroups = new FarGroups(
      this.scene,
      this.environment.staticShadow,
      this.radial,
      this.environment.nightLights,
    );
    this.statics = new StaticViews(this.scene, this.environment.staticShadow);
    this.sizeCamera();
    if ('entities' in definition) {
      for (const entity of definition.entities)
        if (entity.kind === 'obstacle')
          this.statics.add(entity as StaticEntityDefinition, 'initial');
      decorateWorld(this.scene, definition);
      this.streamingRadius = this.radial.radius = Infinity;
    }
    if (!(
      definition.bounds.min.x <= 0 &&
      definition.bounds.max.x >= 0 &&
      definition.bounds.min.z <= 0 &&
      definition.bounds.max.z >= 0
    )) {
      this.target.copyFrom(vector(definition.spawnPoints[0]));
      this.camera.setTarget(this.target);
    }
    for (const landmark of definition.landmarks ?? []) {
      const label = document.createElement('div');
      label.className = 'landmark-label';
      label.textContent = landmark.name;
      label.hidden = true;
      this.labels.append(label);
      this.landmarks.push({ label, position: vector(landmark.position) });
    }
    window.addEventListener('resize', this.resize);
    canvas.addEventListener('wheel', this.wheel, { passive: false });
    document.addEventListener('visibilitychange', this.visibilityChanged);
    this.engine.runRenderLoop(() => {
      const now = performance.now();
      const delta = (now - this.lastFrame) / 1000;
      this.lastFrame = now;
      this.diagnosticHistory?.beginFrame(now, delta * 1000, !document.hidden);
      const gpu = this.gpuTimer?.poll();
      if (gpu) this.diagnosticHistory?.gpuSample(gpu.frameId, gpu.ms);
      this.inputFrameHook?.(now, delta);
      const active = this.runCameraFrame(now, delta);
      this.sampleDiagnosticState(now);
      // Keep RAF, streaming and UI active while local preparation owns the frame budget.
      if (this.renderDeferred) {
        this.deferredFrames++;
        this.diagnosticHistory?.endFrame('deferred');
        return;
      }
      this.environment.update(
        {
          target: this.ownPosition ?? this.target,
          // On foot the cloud shadows remain, while the overhead layer is hidden.
          zoom: this.firstPerson ? 0 : this.zoom,
          visible: this.radial,
          camera: this.firstPerson ? this.eyeCamera : this.camera,
          firstPerson: this.firstPerson,
        },
        this.worldTimeSource(),
        delta,
      );

      const desiredRadius = this.firstPerson
        ? Math.min(FIRST_PERSON.radius, this.streamingRadius)
        : this.streamingRadius;
      this.radial.radius =
        desiredRadius < this.radial.radius
          ? desiredRadius
          : Math.min(
              desiredRadius,
              this.radial.radius + (Math.max(1, desiredRadius) * delta) / 0.3,
            );
      this.dynamicRadial.radius = this.firstPerson ? this.radial.radius : 500;
      this.diagnosticHistory?.renderCoverage(this.radial.radius, this.streamingRadius);
      this.diagnosticHistory?.trace('buildings-update', 'start');
      try {
        this.buildings.update(
          this.ownPosition,
          active.globalPosition,
          active.getForwardRay().direction,
          active.minZ,
          now,
          delta,
          this.ownPosition ?? this.target,
          this.radial.radius,
          this.firstPerson,
        );
      } finally {
        this.diagnosticHistory?.trace('buildings-update', 'end');
      }
      this.farGroups.updateShadows(this.ownPosition ?? this.target, this.radial.radius);
      this.statics.updateShadows(this.ownPosition ?? this.target, this.radial.radius);
      const center = this.ownPosition ?? this.target;
      this.radial.center = this.dynamicRadial.center = center;
      this.radial.time = this.dynamicRadial.time = now;
      this.radial.appearMs = this.dynamicRadial.appearMs = this.reducedMotion.matches ? 80 : 300;
      if (this.staticHighlight?.target) this.highlightStaticObject(this.staticHighlight.target);
      this.positionLabels();
      const renderStarted = this.diagnosticHistory ? performance.now() : 0;
      this.gpuTimer?.begin(this.diagnosticHistory?.frameId ?? null);
      const history = this.diagnosticHistory;
      history?.trace('render-submit', 'start');
      let rendered = false;
      try {
        this.scene.render();
        rendered = true;
      } finally {
        history?.trace('render-submit', 'end');
        if (!rendered) history?.endFrame('failed', performance.now() - renderStarted);
        this.gpuTimer?.end();
      }
      if (this.diagnosticHistory) {
        this.diagnosticHistory.endFrame('rendered', performance.now() - renderStarted);
      }
    });
  }
  private runCameraFrame(now: number, delta: number): Camera {
    const previousAngle = this.cameraOrbit.angle;
    this.camera.alpha = this.cameraOrbit.advance(delta);
    if (this.firstPerson)
      this.yaw = normalizeYaw(this.yaw - (this.cameraOrbit.angle - previousAngle));
    // The early planning hook can reuse the last ready camera snapshot.
    this.frameHook?.(now, delta);
    this.camera.setTarget(
      Vector3.Lerp(this.camera.target, this.target, 1 - Math.exp(-Math.min(delta, 0.1) * 5)),
      false,
      false,
      true, // Following translates the rig and preserves pitch, orbit angle and radius.
    );
    if (this.firstPerson && this.eyePosition) {
      this.eyeCamera.position.copyFrom(vector(this.eyePosition));
      this.eyeCamera.position.y += this.definition.simulation.character.height / 2 - 0.2;
      const cosPitch = Math.cos(this.pitch);
      this.eyeCamera.setTarget(
        this.eyeCamera.position.add(
          new Vector3(
            Math.sin(this.yaw) * cosPitch,
            Math.sin(this.pitch),
            Math.cos(this.yaw) * cosPitch,
          ),
        ),
      );
    }
    const active = this.activeCamera;
    active.getViewMatrix(true);
    active.getProjectionMatrix(true);
    this.scene.updateTransformMatrix(true);
    this.invalidateCameraFrame();
    this.advanceCoverageRevision();
    this.cameraFrameHook?.(now, delta);
    return active;
  }
  private sampleDiagnosticState(now: number): void {
    if (!this.diagnosticHistory?.sampleDue('render.sample', now)) return;
    const sampledAtMs = performance.now(); // A long frame hook may have finished well after `now`.
    this.diagnosticHistory.sampleSafely(
      'render.sample',
      () => {
        const shadow = this.environment.shadowDiagnostics();
        const shadowRequests = this.environment.shadowInvalidations(),
          invalidations = shadowRequests.requested;
        const pipeline = this.environment.pipelineDiagnostics();
        const bloom = this.environment.bloomDiagnostics();
        return {
          quality: this.quality,
          cameraMode: this.firstPerson ? 'first-person' : 'overview',
          zoom: this.zoom,
          renderWidth: this.engine.getRenderWidth(true),
          renderHeight: this.engine.getRenderHeight(true),
          cameraFrame: this.cameraFrameCounts,
          readyRadius: this.streamingRadius,
          shownRadius: this.radial.radius,
          renderDeferred: this.renderDeferred,
          hour: this.environment.hour,
          ...this.environment.weatherAmounts,
          staticRefreshes: shadow.staticRefreshes,
          staticDiscarded: shadow.staticDiscarded,
          staticFallbacks: shadow.staticFallbacks,
          // Cumulative initiators of static shadow redraw requests; subtract adjacent samples.
          shadowCasterInvalidations: invalidations.casters,
          shadowSunStepInvalidations: invalidations['sun-step'],
          shadowFollowInvalidations: invalidations.follow,
          shadowResizeInvalidations: invalidations.resize,
          shadowQualityInvalidations: invalidations.quality,
          shadowRetryInvalidations: invalidations.retry,
          shadowContextInvalidations: invalidations.context,
          timeFixed: this.environment.timeFixed,
          // Conditions that change GPU cost for the same scene (A/B comparability).
          antialias: this.contextAntialias,
          hardwareScaling: this.engine.getHardwareScalingLevel(),
          pipeline: pipeline.enabled,
          msaaSamples: pipeline.samples,
          msaaSamplesRequested: pipeline.samplesRequested,
          hdr: pipeline.hdr,
          hdrRequested: pipeline.hdrRequested,
          pipelineTextureType: pipeline.textureType,
          bloom: bloom.enabled,
          bloomWeight: bloom.weight,
          shadows: this.scene.shadowsEnabled,
          shadowMapSize: this.scene.shadowsEnabled ? shadowRequests.mapSize : null,
          // Last completed render: counters of the previous scene.render(), not this callback.
          drawCalls: this.instrumentation.drawCallsCounter.current,
          submittedTriangles: (this.scene.getActiveIndices() - this.shadowSubmittedIndices) / 3,
          gpuSamples: this.gpuTimer?.samples ?? null,
          gpuDisjoint: this.gpuTimer?.disjoint ?? null,
          gpuBusySkips: this.gpuTimer?.busySkips ?? null,
          contextSampledAtMs: sampledAtMs,
        };
      },
      sampledAtMs,
      true,
    );
  }
  private material(id: string, color: string): StandardMaterial {
    const material = new StandardMaterial(id, this.scene);
    material.diffuseColor = Color3.FromHexString(color);
    material.specularColor = new Color3(0.07, 0.09, 0.1);
    material.specularPower = 48;
    return material;
  }
  private applyQuality(): void {
    const settings = renderQualitySettings(this.quality);
    this.engine.setHardwareScalingLevel(settings.hardwareScaling);
    this.engine.resize();
    this.environment.setQuality(this.quality);
  }
  setQuality(quality: RenderQuality): void {
    if (quality === this.quality) return;
    this.quality = quality;
    this.diagnosticHistory?.setContext({ quality });
    this.diagnosticHistory?.event('render.quality', { quality });
    this.applyQuality();
    this.buildings.setShadowQuality(renderQualitySettings(quality).shadows);
    this.sizeCamera();
  }
  /** Holds the world at one game hour (0..24); `undefined` returns to the running clock. */
  setTimeOfDay(hour?: number): void {
    this.environment.setTimeOfDay(hour);
  }
  /** Игровой час последнего кадра (0..24): по нему интерфейс выбирает тему и показывает часы. */
  get hour(): number {
    return this.environment.hour;
  }
  /** Подключает единый источник серверно-синхронизированного времени игровых суток. */
  setWorldTimeSource(source: () => number): void {
    this.worldTimeSource = source;
    this.environment.setWorldTimeSource(source);
  }
  /** Часы комнаты, которыми управляет `/time`; закреплённый `setTimeOfDay` час важнее. */
  setDayClock(clock: DayClock): void {
    this.environment.setDayClock(clock);
  }
  /** Погода комнаты, которой управляет `/weather`. */
  setWeather(weather: WorldWeather, snap?: boolean): void {
    this.environment.setWeather(weather, snap);
  }
  /** Локальная погода для снимков (`?weather=`), важнее погоды комнаты. */
  setWeatherOverride(weather?: WorldWeather): void {
    this.environment.setWeatherOverride(weather);
  }
  get cameraAngle(): number {
    return this.firstPerson ? orbitFromYaw(this.yaw) : this.cameraOrbit.angle;
  }
  private get activeCamera(): Camera {
    return this.firstPerson ? this.eyeCamera : this.camera;
  }
  get facingYaw(): number {
    return this.yaw;
  }
  setFirstPerson(enabled: boolean): void {
    if (enabled === this.firstPerson) return;
    this.stopCamera();
    if (enabled) {
      this.yaw = yawFromOrbit(this.cameraOrbit.angle);
      this.pitch = 0;
      this.setItemRing(undefined);
      this.showPlacement();
    } else {
      this.cameraOrbit.setAngle(orbitFromYaw(this.yaw));
      this.camera.alpha = this.cameraOrbit.angle;
      this.camera.setTarget(this.target.clone(), false, false, true);
    }
    this.firstPerson = enabled;
    this.diagnosticHistory?.setContext({ cameraMode: enabled ? 'first-person' : 'overview' });
    this.diagnosticHistory?.event('render.camera', {
      cameraMode: enabled ? 'first-person' : 'overview',
      zoom: this.zoom,
    });
    this.scene.activeCamera = this.activeCamera;
    this.graphicalFrame = undefined;
    this.sizeCamera();
    for (const [id, view] of this.entities) {
      view.occlusion = undefined;
      view.root.setEnabled(!enabled || id !== this.followed);
    }
  }
  lookBy(x: number, y: number): void {
    if (!this.firstPerson || !Number.isFinite(x) || !Number.isFinite(y)) return;
    // A right turn decreases world yaw in Babylon's right-handed scene.
    this.yaw = normalizeYaw(this.yaw - x * FIRST_PERSON.sensitivity);
    this.pitch = Math.max(
      -FIRST_PERSON.pitchLimit,
      Math.min(FIRST_PERSON.pitchLimit, this.pitch - y * FIRST_PERSON.sensitivity),
    );
  }
  setOverlayTest(test: (from: Vec3, to: Vec3, targetId?: string) => boolean): void {
    this.overlayTest = test;
  }
  setAudio(audio: GameAudio): void {
    if (this.audio === audio) return;
    this.audio?.setListener(undefined);
    this.audio?.stopWorld();
    this.audio = audio;
    this.reactionSounds.suspend();
    for (const view of this.entities.values()) view.avatar?.resetMotion();
  }
  setCameraRotation(direction: -1 | 0 | 1): void {
    this.cameraOrbit.setDirection(direction);
  }
  rotateCameraBy(radians: number): void {
    if (!this.firstPerson) this.cameraOrbit.rotateBy(radians);
  }
  stopCamera(): void {
    this.cameraOrbit.stop();
  }
  prepareBuildings(
    manifest: WorldManifest,
    readBytes: (path: string) => Promise<Uint8Array>,
  ): Promise<void> {
    this.preparation = this.buildings.prepare(manifest, readBytes);
    return this.preparation;
  }
  // Call after updating the camera pose, projection or viewport outside runCameraFrame.
  private invalidateCameraFrame(): void {
    this.graphicsProjectionFrame = undefined;
  }
  private advanceCoverageRevision(): void {
    const frame = this.graphicsFrame();
    const anchor = this.coverageAnchor;
    if (
      anchor?.camera === frame.camera &&
      anchor.width === frame.width &&
      anchor.height === frame.height &&
      anchor.minZ === frame.minZ &&
      anchor.maxZ === frame.maxZ &&
      (anchor.ownPosition && frame.ownPosition
        ? Vector3.DistanceSquared(anchor.ownPosition, frame.ownPosition) <=
          COVERAGE_SIGHT_EPSILON_SQUARED
        : anchor.ownPosition === frame.ownPosition) &&
      sameCoverageMatrix(anchor.view, frame.view) &&
      sameCoverageMatrix(anchor.matrix, frame.matrix)
    )
      return;
    this.coverageAnchor = frame;
    this.coverageRevision++;
    this.diagnosticHistory?.countPlanning('coverageRevisionSteps');
  }
  graphicsCoverageRevision(): number {
    return this.coverageRevision;
  }
  private graphicsFrame(atCoverageRevision = false): CameraFrame {
    // Coverage and its diagnostic reference use the camera that published the revision.
    // Pointer queries can still rebuild the current snapshot after an explicit invalidation.
    const anchor = atCoverageRevision ? this.coverageAnchor : undefined;
    const camera = anchor?.camera ?? this.activeCamera;
    const cached = anchor ?? this.graphicsProjectionFrame;
    const rebuilt = !cached || cached.camera !== camera;
    const history = this.diagnosticHistory;
    if (history) {
      history.countGraphicsFrame(rebuilt);
      this.cameraFrameCounts.lookups++;
    }
    if (!rebuilt) return cached;

    const view = camera.getViewMatrix();
    camera.getProjectionMatrix();
    const width = this.canvas.clientWidth,
      height = this.canvas.clientHeight;
    if (history) {
      history.countCameraReads(2, 2);
      this.cameraFrameCounts.matrixReads += 2;
      this.cameraFrameCounts.viewportReads += 2;
      this.cameraFrameCounts.builds++;
    }
    const matrix = camera.getTransformationMatrix().clone();
    const frame: CameraFrame = {
      camera,
      matrix,
      view: view.clone(),
      planes: Frustum.GetPlanes(matrix),
      width,
      height,
      minZ: camera.minZ,
      maxZ: camera.maxZ,
      ownPosition: this.ownPosition?.clone(),
    };
    if (this.ownPosition) {
      const from = this.firstPerson
        ? camera.globalPosition.clone()
        : this.ownPosition.subtract(camera.getForwardRay().direction.scale(camera.maxZ));
      frame.sight = new Ray(
        from,
        this.ownPosition.subtract(from).normalize(),
        Vector3.Distance(from, this.ownPosition),
      );
    }
    return (this.graphicsProjectionFrame = frame);
  }
  /** Camera coverage with a world-space X/Z guard, including the complete object volume. */
  isGraphicsVisible(bounds: Bounds, margin = 0, atCoverageRevision = false): boolean {
    const { planes } = this.graphicsFrame(atCoverageRevision);
    for (const { normal, d } of planes) {
      // The vertex furthest into a plane proves separation if even it is outside.
      // Keeping Y unchanged prevents the ground guard from loading overhead geometry.
      const x = normal.x >= 0 ? bounds.max.x + margin : bounds.min.x - margin,
        y = normal.y >= 0 ? bounds.max.y : bounds.min.y,
        z = normal.z >= 0 ? bounds.max.z + margin : bounds.min.z - margin;
      if (normal.x * x + normal.y * y + normal.z * z + d < 0) return false;
    }
    return true;
  }
  private graphicsBox(bounds: Bounds): BoundingInfo {
    let box = this.graphicsBoxes.get(bounds);
    if (!box) {
      box = new BoundingInfo(vector(bounds.min), vector(bounds.max));
      this.graphicsBoxes.set(bounds, box);
    }
    return box;
  }
  private sightPins(frame: CameraFrame, bounds: Bounds): boolean {
    if (!frame.sight) return false;
    const box = this.graphicsBox(bounds).boundingBox;
    return frame.sight.intersectsBoxMinMax(box.minimumWorld, box.maximumWorld);
  }
  isGraphicsPinned(
    bounds: Bounds,
    groupId = this.graphicsIds.get(bounds),
    includeEditor = true,
    atCoverageRevision = false,
  ): boolean {
    return (
      (includeEditor && groupId !== undefined && this.graphicsEditorPins().has(groupId)) ||
      this.sightPins(this.graphicsFrame(atCoverageRevision), bounds)
    );
  }
  projectGraphicsGroup(
    bounds: Bounds,
    groupId = this.graphicsIds.get(bounds),
    includeEditor = true,
    atCoverageRevision = false,
  ): GraphicsProjection {
    const frame = this.graphicsFrame(atCoverageRevision);
    const box = this.graphicsBox(bounds);
    const { matrix, width, height } = frame,
      visible = box.isInFrustum(frame.planes);
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      nearPlane = false;
    for (const point of box.boundingBox.vectorsWorld) {
      const projected = Vector3.TransformCoordinates(point, matrix),
        m = frame.view.m;
      nearPlane ||= point.x * m[2] + point.y * m[6] + point.z * m[10] + m[14] > -frame.minZ;
      minX = Math.min(minX, projected.x);
      maxX = Math.max(maxX, projected.x);
      minY = Math.min(minY, projected.y);
      maxY = Math.max(maxY, projected.y);
    }
    const pinned =
      (includeEditor && groupId !== undefined && this.graphicsEditorPins().has(groupId)) ||
      this.sightPins(frame, bounds);
    return {
      pixels: Math.max(((maxX - minX) * width) / 2, ((maxY - minY) * height) / 2),
      visible,
      nearPlane,
      pinned,
    };
  }
  graphicsEditorPins(): ReadonlySet<string> {
    const active =
      this.editorPicking ||
      this.placementPins > 0 ||
      this.ghost?.isEnabled() ||
      (this.editorRayUntil > 0 && this.editorRayUntil > performance.now());
    const candidates = active ? this.editorRayPins(this.graphicsFrame()) : NO_EDITOR_PINS;
    const selected = this.editorSelectedGroup;
    const previous = this.editorPinSelection;
    if (previous?.candidates === candidates && previous.selected === selected) return previous.pins;

    let pins =
      selected === undefined || candidates.has(selected)
        ? candidates
        : new Set([...candidates, selected]);
    if (
      previous &&
      pins.size === previous.pins.size &&
      [...pins].every((id) => previous.pins.has(id))
    )
      pins = previous.pins;
    this.editorPinSelection = { candidates, selected, pins };
    return pins;
  }
  private editorRayPins(frame: CameraFrame): ReadonlySet<string> {
    const { pointerX: x, pointerY: y } = this.scene;
    const protectedIds = this.editorProtectedIds;
    const placement = this.placementPins > 0;
    const previous = frame.editor;
    if (
      previous &&
      previous.x === x &&
      previous.y === y &&
      previous.protectedIds === protectedIds &&
      previous.placement === placement
    )
      return previous.candidates;

    const { from, to } = this.pointerRay();
    const ray = new Ray(vector(from), vector(to).subtract(vector(from)).normalize(), frame.maxZ);
    const distances = new Map<string, number>();
    const known = new Set<string>();
    const seen = new Set<string>();
    const consider = (id: string, bounds: Bounds) => {
      const distance = rayBoundsDistance(ray.origin, ray.direction, bounds, ray.length);
      if (distance !== undefined)
        distances.set(id, Math.min(distances.get(id) ?? Infinity, distance));
    };
    for (const member of this.graphicsDefinitions?.() ?? []) {
      const owner = this.graphicsOwners.get(member.entityId);
      if (!owner || seen.has(member.entityId)) continue;
      seen.add(member.entityId);
      known.add(owner);
      if (!placement && protectedIds?.has(member.entityId)) continue;
      let bounds = this.graphicsMemberBoxes.get(member);
      if (!bounds) {
        const asset = this.manifest?.assets[member.assetId];
        if (!asset) continue;
        bounds = buildingBounds(member, asset.bounds);
        this.graphicsMemberBoxes.set(member, bounds);
      }
      consider(owner, bounds);
    }
    // Loaded members refine broad envelopes. Groups with unknown members keep their coverage bounds.
    for (const group of this.manifest?.graphics?.groups ?? [])
      if (!known.has(group.groupId)) consider(group.groupId, group.bounds);
    const candidates = distances.size
      ? new Set([...distances].sort((a, b) => a[1] - b[1]).map(([id]) => id))
      : NO_EDITOR_PINS;
    frame.editor = { x, y, protectedIds, placement, candidates };
    return candidates;
  }
  prepareFarGroup(
    group: GraphicsGroup,
    read: (path: string, signal?: AbortSignal) => Promise<Uint8Array>,
    signal: AbortSignal,
    trace?: PreparationTrace,
  ) {
    return this.farGroups.prepare(group, read, signal, trace);
  }
  setGraphicsManifest(manifest: WorldManifest, definitions?: () => Iterable<BuildingInstance>) {
    if (definitions) this.graphicsDefinitions = definitions;
    if (this.manifest === manifest) return;
    this.manifest = manifest;
    this.graphicsOwners = new Map(
      manifest.graphics?.groups.flatMap((g) => g.memberIds.map((id) => [id, g.groupId] as const)) ??
        [],
    );
    for (const g of manifest.graphics?.groups ?? []) this.graphicsIds.set(g.bounds, g.groupId);
    this.invalidateCameraFrame();
    this.cellBounds = manifest.cells.map(
      (cell) => new BoundingInfo(vector(cell.bounds.min), vector(cell.bounds.max)),
    );
    this.graphicalFrame = undefined;
  }
  prepareCellAssets(
    manifest: WorldManifest,
    ids: string[],
    read: (path: string, signal?: AbortSignal) => Promise<Uint8Array>,
    signal?: AbortSignal,
    trace?: PreparationTrace,
  ) {
    const pending = this.buildings.prepareAssets(manifest, ids, read, signal, trace);
    this.cellPreparations.add(pending);
    void pending.then(
      () => this.cellPreparations.delete(pending),
      () => this.cellPreparations.delete(pending),
    );
    return pending;
  }
  /** Decorations stay local to a one-cell arena and are released with that cell. */
  activateCell(cell: WorldCell): () => void {
    const meshes = new Set(this.scene.meshes);
    const materials = new Set(this.scene.materials);
    const textures = new Set(this.scene.textures);
    const release = () => {
      for (const mesh of [...this.scene.meshes]) if (!meshes.has(mesh)) mesh.dispose();
      for (const material of [...this.scene.materials])
        if (!materials.has(material)) material.dispose(false, false);
      for (const texture of [...this.scene.textures]) if (!textures.has(texture)) texture.dispose();
    };
    try {
      decorateWorld(this.scene, {
        bounds: this.definition.bounds,
        spawnPoints: this.definition.spawnPoints,
        entities: cell.statics,
        worldId: this.definition.worldId,
        initialItems: this.definition.initialItems,
      });
      // Capture only decoration resources; later characters/buildings belong to other owners.
      const ownedMeshes = this.scene.meshes.filter((mesh) => !meshes.has(mesh));
      const ownedMaterials = this.scene.materials.filter((material) => !materials.has(material));
      const ownedTextures = this.scene.textures.filter((texture) => !textures.has(texture));
      return () => {
        for (const mesh of ownedMeshes) mesh.dispose();
        for (const material of ownedMaterials) material.dispose(false, false);
        for (const texture of ownedTextures) texture.dispose();
      };
    } catch (error) {
      release();
      throw error;
    }
  }
  retainStatic(
    item: StaticEntityDefinition | BuildingInstance,
    version: string,
    { hidden = false } = {},
  ) {
    let root;
    if ('assetId' in item) root = this.buildings.add(item, version, hidden);
    else {
      this.statics.add(item, version);
      root =
        this.scene.getTransformNodeByName(item.entityId) ?? this.scene.getMeshByName(item.entityId);
    }
    if (!root) return;
    try {
      const meshes = root instanceof TransformNode ? root.getChildMeshes() : [];
      if ('material' in root)
        meshes.push(root as import('@babylonjs/core/Meshes/abstractMesh').AbstractMesh);
      const born = hidden ? this.radial.time - this.radial.appearMs : performance.now();
      for (const mesh of meshes) applyRadialFog(mesh, this.radial, born);
    } catch (error) {
      this.releaseStatic(item.entityId);
      throw error;
    }
  }
  revealStatics(ids: readonly string[]): void {
    this.buildings.reveal(ids);
  }
  isStaticVisible(id: string): boolean {
    return this.buildings.isVisible(id);
  }
  releaseStatic(entityId: string) {
    this.buildings.remove(entityId);
    this.statics.remove(entityId);
    if (this.staticHighlight?.target === entityId) this.highlightStaticObject(entityId);
  }
  buildingDiagnostics() {
    return { ...this.buildings.diagnostics(), primitives: this.statics.diagnostics() };
  }
  avatarDiagnostics() {
    return Array.from(this.entities.values()).flatMap((view) =>
      view.avatar ? [view.avatar.diagnostics()] : [],
    );
  }
  private geometryPeak = { geometryBytes: 0, triangles: 0, cpuArrayEstimate: 0 };
  performanceCamera() {
    return {
      mode: this.firstPerson ? ('first-person' as const) : ('overview' as const),
      yaw: this.yaw,
      azimuth: this.cameraAngle,
      pitch: this.pitch,
      backdrop: this.scene.clearColor.toHexString().slice(0, 7),
    };
  }
  performanceMemory() {
    const { glbPooledBatches, treePooledBatches } = this.buildings.aggregateDiagnostics();
    return {
      geometryPeak: { ...this.geometryPeak },
      compiledEffects: compiledEffectCount(this.engine),
      shadowPins: sharedShadowPinCount(this.scene),
      glbPooledBatches,
      treePooledBatches,
    };
  }
  private shadowSubmittedIndices = 0;
  recordGraphicsResidency(): void {
    const sample = this.geometryDiagnostics();
    for (const key of ['geometryBytes', 'triangles', 'cpuArrayEstimate'] as const)
      this.geometryPeak[key] = Math.max(this.geometryPeak[key], sample[key]);
  }
  private geometryDiagnostics() {
    const buffers = new Set<object>(),
      indices = new Set<object>();
    const cpuArrays = new Set<object>();
    let cpuArrayEstimate = 0,
      instanceBufferBytes = 0;
    const countCpu = (
      data:
        | import('@babylonjs/core/types').DataArray
        | import('@babylonjs/core/types').IndicesArray
        | null,
    ) => {
      if (!data) return;
      const owner = Array.isArray(data) ? data : ArrayBuffer.isView(data) ? data.buffer : data;
      if (cpuArrays.has(owner)) return;
      cpuArrays.add(owner);
      cpuArrayEstimate += Array.isArray(owner) ? owner.length * 8 : owner.byteLength;
    };
    let vertexBytes = 0,
      indexBytes = 0,
      triangles = 0;
    for (const mesh of [
      ...this.scene.meshes,
      ...this.buildings.residentMeshes(),
      ...this.farGroups.residentMeshes(),
    ]) {
      if (!(mesh instanceof Mesh) || !mesh.geometry) continue;
      for (const vb of Object.values(mesh.geometry.getVertexBuffers() ?? {})) {
        const buffer = vb.getBuffer();
        if (!buffer || buffers.has(buffer)) continue;
        buffers.add(buffer);
        const data = vb.getData();
        const bytes = data
          ? Array.isArray(data)
            ? data.length * 4
            : data.byteLength
          : mesh.getTotalVertices() * vb.byteStride;
        vertexBytes += bytes;
        if (vb.getIsInstanced()) instanceBufferBytes += bytes;
        countCpu(data);
      }
      const buffer = mesh.geometry.getIndexBuffer();
      if (!buffer || indices.has(buffer)) continue;
      indices.add(buffer);
      const data = mesh.getIndices();
      countCpu(data);
      indexBytes += data
        ? Array.isArray(data)
          ? data.length * 4
          : data.byteLength
        : mesh.getTotalIndices() * 4;
      triangles += mesh.getTotalIndices() / 3;
    }
    return {
      vertexBytes,
      indexBytes,
      instanceBufferBytes,
      geometryBytes: vertexBytes + indexBytes,
      triangles,
      gpuAllocationEstimate: vertexBytes + indexBytes,
      cpuArrayEstimate,
    };
  }
  renderingDiagnostics() {
    const shadows = this.environment.shadowDiagnostics();
    return {
      quality: this.quality,
      renderDeferred: this.renderDeferred,
      deferredFrames: this.deferredFrames,
      canvasSize: { width: this.canvas.clientWidth, height: this.canvas.clientHeight },
      renderSize: {
        width: this.engine.getRenderWidth(true),
        height: this.engine.getRenderHeight(true),
      },
      pixelRatio: window.devicePixelRatio,
      hardwareScaling: this.engine.getHardwareScalingLevel(),
      shadows: this.scene.shadowsEnabled,
      hour: this.environment.hour,
      weather: { ...this.environment.weatherAmounts },
      nightLampSources: this.environment.nightLights.sourceCount,
      bloom: this.environment.bloomDiagnostics(),
      lights: this.scene.lights.map((light) => ({
        name: light.name,
        type: light.getClassName(),
        intensity: light.intensity,
        diffuse: { r: light.diffuse.r, g: light.diffuse.g, b: light.diffuse.b },
      })),
      dynamicEntities: [...this.entities].map(([entityId, view]) => ({
        entityId,
        position: { x: view.root.position.x, y: view.root.position.y, z: view.root.position.z },
        rotation: {
          x: view.root.rotationQuaternion!.x,
          y: view.root.rotationQuaternion!.y,
          z: view.root.rotationQuaternion!.z,
          w: view.root.rotationQuaternion!.w,
        },
        visible: view.root.isEnabled(),
        overlayBlocked: view.occlusion?.blocked ?? false,
        overlayVisible: view.label ? !view.label.hidden : false,
      })),
      geometry: this.geometryDiagnostics(),
      geometryPeak: { ...this.geometryPeak },
      submittedTriangles: {
        main: (this.scene.getActiveIndices() - this.shadowSubmittedIndices) / 3,
        shadow: this.shadowSubmittedIndices / 3,
      },
      geometries: this.scene.geometries.length,
      nodes: this.scene.transformNodes.length,
      textures: this.scene.textures.length,
      texturePayloadEstimateBytes: this.texturePayloadEstimate(),
      shadowCasters: shadows.staticCasters + shadows.dynamicCasters,
      shadowMaps: shadows,
      shadowInvalidations: this.environment.shadowInvalidations(),
      pipeline: this.environment.pipelineDiagnostics(),
      streaming: {
        drawRadius: this.graphicalArea().drawRadius,
        readyRadius: this.streamingRadius,
        shownRadius: this.radial.radius,
      },
      meshes: this.scene.meshes.length,
      transformNodes: this.scene.transformNodes.length,
      materials: this.scene.materials.length,
      pipelines: (this.scene.postProcessRenderPipelineManager?.supportedPipelines ?? []).map(
        (pipeline) => ({
          name: pipeline.name,
          cameras: pipeline.cameras.map((camera) => camera.name),
        }),
      ),
      drawCalls: this.instrumentation.drawCallsCounter.current,
      renderer: this.engine.getGlInfo(),
      capabilities: {
        backend: 'webgl',
        webGLVersion: this.engine.webGLVersion,
        timerQuerySupported: !!this.engine.getCaps().timerQuery,
        contextAntialias: this.contextAntialias,
        gpuTimer: this.gpuTimerDiagnostics(),
        maxTextureSize: this.engine.getCaps().maxTextureSize,
        maxMSAASamples: this.engine.getCaps().maxMSAASamples,
      },
      camera: {
        mode: this.firstPerson ? 'first-person' : 'overview',
        yaw: this.yaw,
        pitch: this.pitch,
        position: {
          x: this.activeCamera.position.x,
          y: this.activeCamera.position.y,
          z: this.activeCamera.position.z,
        },
        fov: this.activeCamera.fov,
        minZ: this.activeCamera.minZ,
        maxZ: this.activeCamera.maxZ,
        cameras: this.scene.cameras.length,
        azimuth: this.cameraAngle,
        turning: this.cameraOrbit.turning,
        halfWidth: this.camera.orthoRight!,
        halfHeight: this.camera.orthoTop!,
        beta: this.camera.beta,
        zoom: this.zoom,
        target: { x: this.camera.target.x, y: this.camera.target.y, z: this.camera.target.z },
      },
      buildings: this.buildings.aggregateDiagnostics(),
    };
  }
  /** Uncompressed color/depth payloads, including mips and multisample resolve.
   * Uses uncompressed dimensions; default framebuffers, driver compression and padding are outside this estimate. */
  private texturePayloadEstimate(): number {
    let bytes = 0;
    for (const t of new Set(this.engine.getLoadedTexturesCache())) {
      const channels = [
        Constants.TEXTUREFORMAT_ALPHA,
        Constants.TEXTUREFORMAT_LUMINANCE,
        Constants.TEXTUREFORMAT_RED,
        Constants.TEXTUREFORMAT_RED_INTEGER,
      ].includes(t.format)
        ? 1
        : [
              Constants.TEXTUREFORMAT_RG,
              Constants.TEXTUREFORMAT_RG_INTEGER,
              Constants.TEXTUREFORMAT_LUMINANCE_ALPHA,
            ].includes(t.format)
          ? 2
          : [Constants.TEXTUREFORMAT_RGB, Constants.TEXTUREFORMAT_RGB_INTEGER].includes(t.format)
            ? 3
            : 4;
      const component =
        t.type === Constants.TEXTURETYPE_FLOAT ||
        t.type === Constants.TEXTURETYPE_INT ||
        t.type === Constants.TEXTURETYPE_UNSIGNED_INTEGER
          ? 4
          : t.type === Constants.TEXTURETYPE_HALF_FLOAT ||
              t.type === Constants.TEXTURETYPE_SHORT ||
              t.type === Constants.TEXTURETYPE_UNSIGNED_SHORT
            ? 2
            : 1;
      const packed =
        t.type >= 8 && t.type <= 10
          ? 2
          : t.type >= 11 && t.type <= 14
            ? 4
            : t.type === Constants.TEXTURETYPE_FLOAT_32_UNSIGNED_INT_24_8_REV
              ? 8
              : undefined;
      const depth =
        t.format === Constants.TEXTUREFORMAT_DEPTH16
          ? 2
          : t.format === Constants.TEXTUREFORMAT_DEPTH32FLOAT_STENCIL8
            ? 8
            : t.format >= Constants.TEXTUREFORMAT_DEPTH24_STENCIL8 &&
                t.format <= Constants.TEXTUREFORMAT_DEPTH24UNORM_STENCIL8
              ? 4
              : undefined;
      const faces = t.isCube ? 6 : 1,
        layers = Math.max(1, t.depth);
      bytes +=
        t.width *
        t.height *
        faces *
        layers *
        (depth ?? packed ?? channels * component) *
        (t.generateMipMaps ? 4 / 3 : 1) *
        (t.samples > 1 ? t.samples + 1 : 1);
    }
    return Math.ceil(bytes);
  }
  graphicalArea() {
    this.activeCamera.getViewMatrix(true);
    const center = this.ownPosition ?? this.target;
    const matrix = this.activeCamera.getTransformationMatrix();
    let frame = this.graphicalFrame;
    if (!frame || frame.x !== center.x || frame.z !== center.z || !frame.matrix.equals(matrix)) {
      let radius = 0;
      const planes = Frustum.GetPlanes(matrix);
      for (const bounds of this.cellBounds) {
        if (!bounds.isInFrustum(planes)) continue;
        const { minimum: min, maximum: max } = bounds.boundingBox;
        for (const x of [min.x, max.x])
          for (const z of [min.z, max.z])
            radius = Math.max(radius, Math.hypot(x - center.x, z - center.z));
      }
      frame = this.graphicalFrame = { matrix: matrix.clone(), x: center.x, z: center.z, radius };
    }
    // Keep the 75 m fog transition outside every visible cell, including tall buildings.
    // Physics and network AOI keep their independent 500/800 m safety margins.
    const drawRadius = Math.max(125, frame.radius + 75);
    return {
      center: { x: center.x, y: center.y, z: center.z },
      drawRadius,
    };
  }
  setStreamingRadius(radius: number) {
    this.streamingRadius = Math.max(0, radius);
  }
  private sizeCamera(): void {
    // Quality changes raster resolution, never the world visible through the camera.
    const aspect = this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight);
    const halfHeight = (aspect < 1 ? 20 : 15) * this.zoom;
    this.camera.orthoTop = halfHeight;
    this.camera.orthoBottom = -halfHeight;
    this.camera.orthoLeft = -halfHeight * aspect;
    this.camera.orthoRight = halfHeight * aspect;
    // При отдалении расширяем глубину обзора: ближняя и дальняя плоскости не режут город.
    const depthScale = Math.max(1, this.zoom);
    this.camera.radius = 120 * depthScale;
    this.camera.maxZ = 300 * depthScale;
    this.buildings?.setDetailScale(
      this.firstPerson ? 0 : (2 * halfHeight) / Math.max(1, this.canvas.clientHeight),
    );
    this.graphicalFrame = undefined;
    this.invalidateCameraFrame();
  }
  private readonly wheel = (event: WheelEvent) => {
    event.preventDefault();
    if (this.touchMode || this.gamepadMode || this.firstPerson) return;
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * Math.exp(event.deltaY * 0.001)));
    if (zoom === this.zoom) return;
    this.zoom = zoom;
    this.sizeCamera();
  };
  /** Масштаб кадра: 1 — исходный ракурс, больше — дальше. */
  get cameraZoom(): number {
    return this.zoom;
  }
  setTouchMode(enabled: boolean): void {
    this.touchMode = enabled;
    if (enabled) {
      this.zoom = 1;
      this.sizeCamera();
    }
  }
  private gamepadMode = false;
  setGamepadMode(enabled: boolean): void {
    this.gamepadMode = enabled;
    if (enabled) {
      this.zoom = 1;
      this.sizeCamera();
    }
  }
  setRenderDeferred(deferred: boolean): void {
    if (deferred !== this.renderDeferred)
      this.diagnosticHistory?.event('render.defer', {
        renderDeferred: deferred,
        reason: 'local-preparation',
      });
    this.renderDeferred = deferred;
  }

  onFrame(callback: (now: number, delta: number) => void): void {
    this.frameHook = callback;
  }
  setDiagnosticHistory(
    history: SessionHistory,
    options: { gpuTiming?: boolean; effects?: boolean; trace?: boolean } = {},
  ): void {
    this.diagnosticHistory = history;
    history.traceEnabled = options.trace === true;
    this.effectDiagnostics?.dispose();
    this.effectDiagnostics = options.effects
      ? new RenderEffectDiagnostics(this.engine, this.scene, history)
      : undefined;
    this.environment.staticShadow.effectDiagnostics = this.effectDiagnostics;
    history.setContext({ quality: this.quality, antialias: this.contextAntialias });
    history.boundary('renderer-created');
    this.gpuTimer?.dispose();
    this.gpuTimer = options.gpuTiming
      ? new GpuRenderTimer(
          this.engine.webGLVersion === 2 ? (this.engine._gl as WebGL2RenderingContext) : null,
          30,
          () => performance.now(),
          () =>
            !this.engine._captureGPUFrameTime &&
            !this.engine._currentNonTimestampToken &&
            !this.engine._gpuFrameTimeToken,
        )
      : undefined;
    // Babylon skips render callbacks while the context is lost; the next interval spans the outage.
    this.engine.onContextLostObservable.add(() => {
      history.boundary('graphics-lost');
      this.gpuTimer?.contextLost();
    });
    this.engine.onContextRestoredObservable.add(() => this.gpuTimer?.contextRestored());
  }
  /** Actual default-framebuffer antialiasing granted by the browser; null while lost. */
  private get contextAntialias(): boolean | null {
    return this.engine._gl?.getContextAttributes()?.antialias ?? null;
  }
  /** Opt-in (`?gpuTiming=1`) sampled GPU elapsed time; null when not requested. */
  gpuTimerDiagnostics() {
    const timer = this.gpuTimer;
    return timer
      ? {
          status: timer.status,
          samples: timer.samples,
          disjointDiscarded: timer.disjoint,
          busySkips: timer.busySkips,
          lostQueries: timer.lostQueries,
          expiredQueries: timer.expired,
          invalidResults: timer.invalidResults,
          queryConflicts: timer.conflicts,
          errors: timer.errors,
          maxQueryAgeMs: 5000,
          everyNthRenderedCallback: 30,
        }
      : null;
  }
  private inputFrameHook?: (now: number, delta: number) => void;
  /** Samples local controls before the orbit advances and movement reads its actual angle. */
  onInputFrame(callback: (now: number, delta: number) => void): void {
    this.inputFrameHook = callback;
  }
  onCameraFrame(callback: (now: number, delta: number) => void): void {
    this.cameraFrameHook = callback;
  }
  follow(id?: string): void {
    this.followed = id;
    if (!id) {
      this.audio?.setListener(undefined);
      this.audio?.stopWorld();
      this.reactionSounds.suspend();
      const bounds = this.definition.bounds;
      if (bounds.min.x <= 0 && bounds.max.x >= 0 && bounds.min.z <= 0 && bounds.max.z >= 0)
        this.target.setAll(0);
      else {
        this.target.copyFrom(vector(this.definition.spawnPoints[0]));
      }
    }
  }
  update(
    entities: DisplayEntity[],
    ownId: string | undefined,
    delta: number,
    physicalPosition?: Vec3,
  ): void {
    this.ownPosition = undefined;
    this.eyePosition = physicalPosition;
    const ownPlayer = entities.find(
      (entity): entity is DisplayPlayer => entity.entityId === ownId && entity.kind === 'player',
    );
    const audible = !!ownPlayer && ownPlayer.connected !== false && !document.hidden;
    // The orthographic orbit can be kilometres away: distance belongs to the avatar.
    // Set this before any entity emits, regardless of entity ordering in the snapshot.
    this.audio?.setListener(
      audible
        ? this.firstPerson && physicalPosition
          ? physicalPosition
          : ownPlayer.position
        : undefined,
      this.cameraAngle,
    );
    const reactions = this.reactionSounds.update(
      entities.filter((entity): entity is DisplayPlayer => entity.kind === 'player'),
      audible && Number.isFinite(delta) && delta > 0 && delta <= 0.25,
    );
    this.updateRing();
    const current = new Set(entities.map((entity) => entity.entityId));
    for (const [id, view] of this.entities)
      if (!current.has(id)) {
        this.disposeEntity(view);
        this.entities.delete(id);
      }
    const shadowCenter =
      entities.find((entity) => entity.entityId === ownId)?.position ?? this.target;
    // Одна копия списка на кадр, а не на каждую сущность; ниже она ведётся синхронно.
    const shadowCasters = new Set(this.shadow.getShadowMap()?.renderList ?? []);
    const fogNow = performance.now();
    for (const entity of entities) {
      let view = this.entities.get(entity.entityId);
      if (!view) {
        view = this.createEntity(entity, entity.entityId === ownId);
        this.entities.set(entity.entityId, view);
        // Новая сущность только что зарегистрировала свои меши как источники тени.
        for (const mesh of this.shadow.getShadowMap()?.renderList ?? []) shadowCasters.add(mesh);
      }
      view.root.position.set(entity.position.x, entity.position.y, entity.position.z);
      if (entity.entityId === ownId) this.ownPosition = view.root.position;
      view.root.setEnabled(!this.firstPerson || entity.entityId !== ownId);
      view.root
        .rotationQuaternion!.set(
          entity.rotation.x,
          entity.rotation.y,
          entity.rotation.z,
          entity.rotation.w,
        )
        .normalize();
      if (view.label) {
        view.label.classList.toggle('own', entity.entityId === ownId);
        const own = entity.entityId === ownId;
        const name = entity.name ?? 'Гость';
        const offline = entity.connected === false;
        const key = `${name}|${own}|${offline}|${entity.color ?? ''}`;
        if (key !== view.labelText) {
          // Знак игрока и имя; своя подпись показывает «Вы».
          const text = document.createElement('span');
          text.textContent = own ? 'Вы' : name;
          const suffixes = offline
            ? [
                Object.assign(document.createElement('span'), {
                  className: 'note',
                  textContent: '· нет связи',
                }),
              ]
            : [];
          view.label.replaceChildren(createSign(name, entity.color ?? ''), text, ...suffixes);
          view.label.dataset.name = name;
          view.labelText = key;
        }
      }
      if (entity.kind === 'player') {
        const own = entity.entityId === ownId;
        const contacts = view.avatar!.update(entity, delta, own, this.reducedMotion.matches);
        // A slow rendered frame can cross two contacts; never play an audible catch-up burst.
        if (audible && contacts.count > 0)
          this.audio?.playWorld(contacts.running ? 'run' : 'step', entity.position, {
            sourceId: entity.entityId,
            own,
          });
        if (reactions.has(entity.entityId))
          this.audio?.playWorld('reaction', entity.position, { sourceId: entity.entityId, own });
      } else if (view.material) view.material.alpha = entity.connected === false ? 0.45 : 1;
      const nearShadow =
        Math.hypot(entity.position.x - shadowCenter.x, entity.position.z - shadowCenter.z) <= 80;
      for (const mesh of view.root.getChildMeshes()) {
        applyRadialFog(mesh, this.dynamicRadial, fogNow);
        // Remember authored eligibility: returning into range must restore body shadows,
        // while markers and other intentionally unshadowed avatar pieces remain excluded.
        mesh.metadata.suStreamingShadow ??= shadowCasters.has(mesh);
        if (nearShadow && mesh.metadata.suStreamingShadow && !shadowCasters.has(mesh)) {
          this.shadow.addShadowCaster(mesh);
          shadowCasters.add(mesh);
        } else if (!nearShadow && shadowCasters.has(mesh)) {
          this.shadow.removeShadowCaster(mesh);
          shadowCasters.delete(mesh);
        }
      }
      this.updateReaction(view, entity);
      this.updateChat(view, entity);
      if (entity.entityId === this.followed)
        this.target.set(
          entity.position.x,
          entity.position.y - this.definition.simulation.character.height / 2,
          entity.position.z,
        );
    }
    if (this.firstPerson && physicalPosition) this.ownPosition = vector(physicalPosition);
  }
  private disposeEntity(view: EntityView): void {
    view.label?.remove();
    view.reaction?.remove();
    view.chat?.remove();
    view.avatar?.dispose();
    for (const mesh of view.root.getChildMeshes()) this.shadow.removeShadowCaster(mesh);
    view.root.dispose(false, true);
  }
  private updateReaction(view: EntityView, entity: DisplayEntity): void {
    const active = entity.reaction;
    const definition = findReaction(active?.id);
    if (!active || !definition || active.remainingMs <= 0) {
      if (active && active.remainingMs <= 0) view.expiredReactionSequence = active.sequence;
      view.reaction?.remove();
      view.reaction = undefined;
      view.reactionImage = undefined;
      view.reactionSequence = undefined;
      return;
    }
    // A late patch for the same show must not revive an already expired sticker.
    if (view.expiredReactionSequence === active.sequence) return;
    if (!view.reaction) {
      view.reaction = document.createElement('div');
      view.reaction.className = 'player-reaction';
      view.reaction.dataset.entityId = entity.entityId;
      view.reactionImage = document.createElement('img');
      view.reactionImage.width = view.reactionImage.height = 44;
      view.reaction.append(view.reactionImage);
      this.labels.append(view.reaction);
    }
    if (view.reactionSequence !== active.sequence) {
      view.reactionSequence = active.sequence;
      view.reactionShownAt = performance.now();
      view.reaction.dataset.reactionId = definition.id;
      view.reactionImage!.src = reactionAssetUrl(definition);
      view.reactionImage!.alt = definition.label;
    }
    const appear = Math.min(1, (performance.now() - view.reactionShownAt!) / 150);
    const disappear = Math.min(1, active.remainingMs / 250);
    const progress = Math.max(0, Math.min(appear, disappear));
    view.reaction.style.opacity = this.reducedMotion.matches ? '1' : progress.toFixed(3);
    view.reactionImage!.style.transform = this.reducedMotion.matches
      ? ''
      : `scale(${0.8 + 0.2 * progress})`;
  }
  private updateChat(view: EntityView, entity: DisplayEntity): void {
    const active = entity.chat;
    if (!active || active.remainingMs <= 0) {
      if (active) view.expiredChatSequence = active.sequence;
      view.chat?.remove();
      view.chat = undefined;
      view.chatSequence = undefined;
      return;
    }
    if (view.expiredChatSequence === active.sequence) return;
    if (!view.chat) {
      view.chat = document.createElement('div');
      view.chat.className = 'player-chat';
      view.chat.dataset.entityId = entity.entityId;
      this.labels.append(view.chat);
    }
    if (view.chatSequence !== active.sequence) {
      view.chatSequence = active.sequence;
      view.chat.textContent = active.text;
    }
    view.chat.style.opacity = this.reducedMotion.matches
      ? '1'
      : Math.min(1, active.remainingMs / 250).toFixed(3);
  }
  private createEntity(entity: DisplayEntity, own: boolean): EntityView {
    const root = new TransformNode(entity.entityId, this.scene);
    root.rotationQuaternion = Quaternion.Identity();
    if (entity.kind === 'player') {
      const avatar = new AvatarView(
        root,
        this.scene,
        this.shadow,
        this.definition.simulation.character,
        entity.skinId,
      );
      const label = document.createElement('div');
      label.className = `player-label${own ? ' own' : ''}`;
      label.dataset.entityId = entity.entityId;
      this.labels.append(label);
      return { root, label, avatar };
    }
    const types = this.definition.itemCatalog.types;
    const type = Object.hasOwn(types, entity.typeId) ? types[entity.typeId] : undefined;
    const color = type ? '#ffffff' : (entity.color ?? '#ffffff');
    const material = this.material(`material-${entity.entityId}`, color);
    const mesh = createItemMesh(`item-${entity.entityId}`, type, this.scene);
    // Bevels and board seams provide the crate's silhouette without a screen-space outline.
    mesh.parent = root;
    mesh.material = material;
    mesh.receiveShadows = true;
    this.shadow.addShadowCaster(mesh, true);
    return { root, material };
  }
  pointerRay() {
    const ray = this.scene.createPickingRay(
      this.scene.pointerX,
      this.scene.pointerY,
      Matrix.Identity(),
      this.activeCamera,
    );
    return {
      from: { x: ray.origin.x, y: ray.origin.y, z: ray.origin.z },
      to: {
        x: ray.origin.x + ray.direction.x * 5000,
        y: ray.origin.y + ray.direction.y * 5000,
        z: ray.origin.z + ray.direction.z * 5000,
      },
    };
  }
  getStaticObject(entityId: string): StaticObjectSelection | undefined {
    return this.buildings.selection(entityId);
  }
  setStaticPicking(active: boolean): void {
    if (this.editorPicking === active) return;
    this.editorPicking = active;
    this.invalidateCameraFrame();
    if (!active) {
      this.editorRayUntil = 0;
      this.editorProtectedIds = undefined;
    }
  }
  pickStaticObject(
    protectedEntityIds: ReadonlySet<string> = new Set(),
  ): StaticObjectSelection | undefined {
    this.editorRayUntil = performance.now() + 250;
    this.editorProtectedIds = protectedEntityIds;
    if (!this.editorCandidatesReady()) return;
    const { from, to } = this.pointerRay();
    const direction = vector(to).subtract(vector(from)).normalize();
    const ray = new Ray(vector(from), direction, this.activeCamera.maxZ);
    const hit = this.buildings.pick(ray, protectedEntityIds);
    if (!hit) return;
    const { distance: _distance, ...selection } = hit;
    return selection;
  }
  /** A private bounds cage makes the whole deletion unit visible without cloning materials. */
  highlightStaticObject(entityId?: string): void {
    const selection = entityId ? this.getStaticObject(entityId) : undefined;
    this.editorSelectedGroup = selection
      ? this.manifest?.graphics?.groups.find((g) => g.memberIds.includes(selection.entityId))
          ?.groupId
      : undefined;
    if (!selection) {
      if (this.staticHighlight) {
        this.staticHighlight.target = undefined;
        this.staticHighlight.mesh.setEnabled(false);
      }
      return;
    }
    if (!this.staticHighlight) {
      const corners = Array.from(
        { length: 8 },
        (_, index) =>
          new Vector3(index & 1 ? 0.5 : -0.5, index & 2 ? 0.5 : -0.5, index & 4 ? 0.5 : -0.5),
      );
      const lines: Vector3[][] = [];
      for (let index = 0; index < 8; index++)
        for (const bit of [1, 2, 4])
          if (!(index & bit)) lines.push([corners[index], corners[index | bit]]);
      const mesh = MeshBuilder.CreateLineSystem('static-removal-highlight', { lines }, this.scene);
      mesh.color = Color3.FromHexString('#ff8b63');
      mesh.isPickable = false;
      this.staticHighlight = { mesh };
    }
    const { mesh } = this.staticHighlight;
    this.staticHighlight.target = entityId;
    const minimum = vector(selection.minimum),
      maximum = vector(selection.maximum);
    mesh.position.copyFrom(minimum.add(maximum).scale(0.5));
    mesh.scaling.copyFrom(maximum.subtract(minimum).add(new Vector3(0.06, 0.06, 0.06)));
    mesh.setEnabled(true);
  }
  /** An isolated local model; neither cell references nor the inventory ghost own it. */
  async createStaticGhost(
    descriptor: BuildingAssetManifest,
    read: ModelResourceReader,
    signal?: AbortSignal,
  ) {
    const visual = await createModelVisual(this.scene, descriptor, read, 'placement-ghost', signal);
    if (this.disposed) {
      visual.dispose();
      throw new Error('View disposed');
    }
    this.placementPins++;
    let released = false;
    return {
      ...visual,
      dispose: () => {
        if (!released) {
          released = true;
          this.placementPins--;
          visual.dispose();
        }
      },
    };
  }
  /** Editors can confirm only after all ray candidates have their exact near meshes. */
  graphicsAtPointerReady(): boolean {
    this.editorRayUntil = performance.now() + 250;
    this.editorProtectedIds = undefined;
    return this.editorCandidatesReady();
  }
  private editorCandidatesReady(): boolean {
    const groups = this.manifest?.graphics?.groups;
    if (!groups?.length) return true;
    const pins = this.graphicsEditorPins();
    const frame = this.graphicsFrame();
    return !groups.some(
      (group) =>
        (pins.has(group.groupId) || this.sightPins(frame, group.bounds)) &&
        !this.buildings.hasMembers(group.memberIds),
    );
  }
  showPlacement(typeId?: string, pose?: ItemPose, valid = false) {
    if (!typeId || !pose) {
      this.ghost?.setEnabled(false);
      return;
    }
    if (!this.ghost || this.ghostType !== typeId) {
      this.ghost?.dispose(false, true);
      this.ghost = createItemMesh(
        'placement-preview',
        this.definition.itemCatalog.types[typeId],
        this.scene,
      );
      this.ghost.useVertexColors = false;
      this.ghost.isPickable = false;
      this.ghost.material = this.material('placement-preview', '#65d6bc');
      this.ghostType = typeId;
    }
    this.ghost.setEnabled(true);
    this.ghost.position.copyFrom(vector(pose.position));
    this.ghost.rotationQuaternion = new Quaternion(
      pose.rotation.x,
      pose.rotation.y,
      pose.rotation.z,
      pose.rotation.w,
    );
    const material = this.ghost.material as StandardMaterial;
    material.alpha = 0.45;
    material.diffuseColor = Color3.FromHexString(valid ? '#65d6bc' : '#ed7272');
    material.emissiveColor = material.diffuseColor.scale(0.3);
  }
  /** Projects a world point to CSS pixels of the canvas. `visible` is false behind the camera or off-screen. */
  project(position: Vec3, out: { x: number; y: number; visible: boolean }): void {
    const width = this.engine.getRenderWidth(true);
    const height = this.engine.getRenderHeight(true);
    const viewport = this.activeCamera.viewport.toGlobal(width, height);
    this.labelPosition.set(position.x, position.y, position.z);
    Vector3.ProjectToRef(
      this.labelPosition,
      this.projection,
      this.activeCamera.getTransformationMatrix(),
      viewport,
      this.projectedLabel,
    );
    const cssWidth = this.canvas.clientWidth;
    const cssHeight = this.canvas.clientHeight;
    out.x = (this.projectedLabel.x * cssWidth) / width;
    out.y = (this.projectedLabel.y * cssHeight) / height;
    out.visible =
      this.projectedLabel.z >= 0 &&
      this.projectedLabel.z <= 1 &&
      out.x >= 0 &&
      out.x <= cssWidth &&
      out.y >= 0 &&
      out.y <= cssHeight;
  }
  /** Pulsing hexagon decal on the ground under an interactable item; pass undefined to clear. */
  setItemRing(entityId: string | undefined, hex = '#6ee0c4'): void {
    if (!entityId) {
      if (this.ring) {
        this.ring.target = undefined;
        this.ring.mesh.setEnabled(false);
      }
      return;
    }
    if (!this.ring) {
      const mesh = MeshBuilder.CreateDisc('item-ring', { radius: 1, tessellation: 6 }, this.scene);
      mesh.rotation.x = Math.PI / 2;
      mesh.isPickable = false;
      const material = new StandardMaterial('item-ring', this.scene);
      material.disableLighting = true;
      material.backFaceCulling = false;
      mesh.material = material;
      this.ring = { mesh, material };
    }
    this.ring.target = entityId;
    this.ring.material.emissiveColor = Color3.FromHexString(hex);
    this.ring.mesh.setEnabled(true);
  }
  private updateRing(): void {
    const ring = this.ring;
    if (!ring?.target) return;
    const bounds = this.itemBounds(ring.target);
    if (!bounds) return ring.mesh.setEnabled(false);
    const radius = 0.55 + Math.max(0, bounds.top - bounds.bottom) * 0.6;
    ring.mesh.position.set(bounds.x, bounds.bottom + 0.04, bounds.z);
    ring.mesh.scaling.setAll(radius);
    ring.mesh.setEnabled(true);
    ring.material.alpha = this.reducedMotion.matches
      ? 0.5
      : 0.3 + 0.35 * (0.5 + 0.5 * Math.sin(performance.now() / 255));
  }
  /** World-space extent of a replicated item, used to anchor prompts and ground rings. */
  itemBounds(entityId: string): { x: number; z: number; top: number; bottom: number } | undefined {
    const view = this.entities.get(entityId);
    if (!view) return;
    let top = -Infinity;
    let bottom = Infinity;
    for (const mesh of view.root.getChildMeshes()) {
      const box = mesh.getBoundingInfo().boundingBox;
      top = Math.max(top, box.maximumWorld.y);
      bottom = Math.min(bottom, box.minimumWorld.y);
    }
    if (!Number.isFinite(top)) return;
    return { x: view.root.position.x, z: view.root.position.z, top, bottom };
  }
  private positionLabels(): void {
    const width = this.engine.getRenderWidth(true);
    const height = this.engine.getRenderHeight(true);
    const viewport = this.activeCamera.viewport.toGlobal(width, height);
    const cssWidth = this.canvas.clientWidth;
    const cssHeight = this.canvas.clientHeight;
    const labelHeight = this.definition.simulation.character.height / 2 + 0.5;
    const anchors: [LabelAnchor, Vector3, number, number][] = [];
    for (const view of this.entities.values())
      if (view.label)
        anchors.push([
          view as LabelAnchor,
          view.root.position,
          labelHeight,
          this.dynamicRadial.radius,
        ]);
    for (const landmark of this.landmarks)
      anchors.push([landmark, landmark.position, 0, this.radial.radius]);
    for (const [view, position, lift, radius] of anchors) {
      this.labelPosition.copyFrom(position);
      this.labelPosition.y += lift;
      Vector3.ProjectToRef(
        this.labelPosition,
        this.projection,
        this.activeCamera.getTransformationMatrix(),
        viewport,
        this.projectedLabel,
      );
      const x = (this.projectedLabel.x * cssWidth) / width;
      const y = (this.projectedLabel.y * cssHeight) / height;
      const opacity = radialOpacity(this.radial.center, position, radius);
      view.label.style.opacity = String(opacity);
      let hidden =
        opacity <= 0.01 ||
        this.projectedLabel.z < 0 ||
        this.projectedLabel.z > 1 ||
        x < 0 ||
        x > cssWidth ||
        y < 0 ||
        y > cssHeight;
      if (this.firstPerson) {
        const entity = view as EntityView;
        if (view === this.entities.get(this.followed ?? '')) hidden = true;
        if (!hidden && this.overlayTest) {
          const now = performance.now();
          if (!entity.occlusion || now - entity.occlusion.at >= 100) {
            const targetId = view.label.dataset.entityId;
            const sightTarget = targetId
              ? {
                  x: position.x,
                  y: position.y + this.definition.simulation.character.height / 2 - 0.2,
                  z: position.z,
                }
              : this.labelPosition;
            entity.occlusion = {
              at: now,
              blocked: this.overlayTest(this.eyeCamera.position, sightTarget, targetId),
            };
          }
          hidden = entity.occlusion.blocked;
        }
      }
      if (view.label.hidden !== hidden) view.label.hidden = hidden;
      if (view.reaction) {
        view.reaction.hidden = hidden;
        view.reaction.style.filter = `opacity(${opacity})`;
        view.reaction.style.transform = `translate(${(x + 38).toFixed(2)}px, ${(y - 30).toFixed(2)}px) translate(-50%, -100%)`;
      }
      if (view.chat) {
        view.chat.hidden = hidden;
        view.chat.style.filter = `opacity(${opacity})`;
        // Keep text above the name and any simultaneous reaction. Clamp horizontally
        // so a long line near the edge of the viewport remains readable.
        const halfWidth = view.chat.offsetWidth / 2;
        const chatX = Math.min(cssWidth - halfWidth - 8, Math.max(halfWidth + 8, x));
        const chatY = Math.max(view.chat.offsetHeight + 8, y - (view.reaction ? 104 : 34));
        view.chat.style.transform = `translate(${chatX.toFixed(2)}px, ${chatY.toFixed(2)}px) translate(-50%, -100%)`;
      }
      if (hidden) continue;
      const transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) translate(-50%, -100%)`;
      if (transform !== view.labelTransform) {
        view.label.style.transform = transform;
        view.labelTransform = transform;
      }
    }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.diagnosticHistory?.boundary('renderer-disposed');
    this.gpuTimer?.dispose();
    this.audio?.setListener(undefined);
    this.audio?.stopWorld();
    this.reactionSounds.clear();
    window.removeEventListener('resize', this.resize);
    this.canvas.removeEventListener('wheel', this.wheel);
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.engine.stopRenderLoop();
    this.environment.staticShadow.effectDiagnostics = undefined;
    this.effectDiagnostics?.dispose();
    for (const view of this.entities.values()) this.disposeEntity(view);
    this.entities.clear();
    this.labels.replaceChildren();
    this.farGroups.dispose();
    this.buildings.dispose();
    this.statics.dispose();
    this.instrumentation.dispose();
    const releaseGraphics = () => {
      this.environment.dispose();
      this.scene.dispose();
      this.engine.dispose();
    };
    // Stop gameplay immediately, but retain the graphics context while started glTF
    // loaders unwind. They may allocate shared scene textures after cancellation.
    if (this.preparation || this.cellPreparations.size)
      void Promise.allSettled([this.preparation, ...this.cellPreparations]).then(releaseGraphics);
    else releaseGraphics();
  }
}
