import { profileNow, type LayoutProfile } from '../diagnostics/layout-profile';
import {
  SessionHistory,
  type DiagnosticFields,
  type WaitReason,
} from '../diagnostics/session-history';
import { Predict, type Room, type InputHandle, type SimReconciler } from '@colyseus/sdk';
import {
  MoveInputSchema,
  readMoveInput,
  writeMoveInput,
  type WorldState,
  toPlayerState,
  toItemState,
  toLocalSimulationSnapshot,
  type WireMoveInput,
} from '@su/protocol';
import type { PredictionWorld } from '@su/simulation/prediction';
import {
  MAX_INPUT_QUEUE,
  type LayoutChanged,
  type WorldPublicationInfo,
  type StaticPlacementEffect,
  type StaticRemovalEffect,
  type RemoveStaticRequest,
  type RemoveStaticResult,
  parseRemoveStaticRequest,
  type PlaceStaticRequest,
  type PlaceStaticResult,
  parseStoredPlaceStaticRequest,
  type PlacementCatalogReference,
  type PlacementCatalog,
  parseItemCommand,
  isPlayerMoving,
  type InventoryView,
  type ItemAction,
  type ItemCommand,
  type ItemResult,
  type ItemPose,
  type ItemError,
  MAX_PREDICTION_MS,
  DEFAULT_WEATHER,
  precipitationFromCode,
  type WorldWeather,
  RESPAWN_COOLDOWN_MS,
  type BusTravelRequest,
  ACTIVITY_FLOOD_MAX_COOLDOWN_MS,
  normalizeChatText,
  parseCommandHelpEffect,
  type CommandHelpEffect,
  type CommandHelpEntry,
  DEFAULT_DAY_CLOCK,
  dayClockHour,
  type DayClock,
  TICK_RATE,
  findReaction,
  findAnimation,
  animationSkinSupport,
  type AnimationId,
  type AnimationRequest,
  DEFAULT_AVATAR_SKIN,
  resolveAvatarSkinId,
  type AvatarSkinId,
  NEUTRAL_INPUT,
  itemSupportDistance,
  type ActionResult,
  type ReactionRequest,
  type ChatRequest,
  type MoveInput,
  type WorldHeader,
  type PrepareArea,
  type AreaFailed,
  type AreaResult,
  type WorldInfo,
  type WorldManifest,
  type Vec3,
} from '@su/contracts';
import { predictionCells } from '../streaming/prediction-area';
import { VerifiedResources, VerifiedByteCache } from '../streaming/resources';
import {
  CellStreamer,
  cellNeighborhood,
  type CellGraphics,
  type CellPhysics,
} from '../streaming/cells';
import wasmUrl from '@babylonjs/havok/lib/esm/HavokPhysics.wasm?url';
import type { DisplayEntity } from '../presentation/display-state';
import { AnimationBuffer, REMOTE_INTERPOLATION_MS } from '../presentation/animation-buffer';
import { AnimationRequestState } from '../presentation/animation-request';
import { WorldSoundEvents } from '../presentation/world-sound-events';
import { messages, staticPlacementMessages, staticRemovalMessages, readableError } from './errors';
import { PendingAction } from './pending-action';
import { PersistentOperation } from './persistent-operation';
import { readPlacementCatalog, PlacementCatalogChanged } from './placement-catalog';
import { discoverWorld, getResponse } from './world-publication';
import {
  SessionConnection,
  compatibleWorld,
  type ConnectionState,
  type StoredSession,
} from './session-connection';
import { SessionPublications, type LoadedPublication } from './session-publications';
import { EntityInterpolation, interpolatedPosition } from './entity-interpolation';
import { PredictionHistory } from './prediction-history';
import { buildRoomFrame, animationDisplayTime } from './room-frame';
export { readableError } from './errors';

export type { ConnectionState } from './session-connection';

function percentile(values: number[], percentile: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * percentile))];
}
type PredictionPause = {
  atMs: number;
  frameId: number | null;
  reason: string;
  fields: DiagnosticFields;
  waitReason?: WaitReason;
  blockedBy?: WaitReason;
  criticalReadyAt?: number;
  resyncSentAt?: number;
  resyncReceivedAt?: number;
  resyncTickReadyAt?: number;
};

function resyncFields(pause: PredictionPause, resumedAt?: number): DiagnosticFields {
  const { criticalReadyAt, resyncSentAt, resyncReceivedAt, resyncTickReadyAt } = pause;
  return {
    criticalReadyToResumeMs:
      criticalReadyAt === undefined || resumedAt === undefined
        ? undefined
        : resumedAt - criticalReadyAt,
    resyncRoundTripMs:
      resyncSentAt === undefined || resyncReceivedAt === undefined
        ? undefined
        : resyncReceivedAt - resyncSentAt,
    resyncTickWaitMs:
      resyncReceivedAt === undefined || resyncTickReadyAt === undefined
        ? undefined
        : resyncTickReadyAt - resyncReceivedAt,
    resyncAfterReadyMs:
      criticalReadyAt === undefined || resyncTickReadyAt === undefined || resyncSentAt === undefined
        ? undefined
        : Math.max(0, resyncTickReadyAt - Math.max(criticalReadyAt, resyncSentAt)),
  };
}

export class GameSession {
  layoutProfile?: LayoutProfile;
  readonly diagnosticHistory = new SessionHistory();
  private readonly planningCheck =
    typeof location !== 'undefined' &&
    new URLSearchParams(location.search).get('planningCheck') === '1';
  private nextPlanningCheckAt = 0;
  private diagnosticConnectionNumber = 0;
  private diagnosticPause?: PredictionPause;
  private currentWaitReason?: WaitReason;
  private currentWaitStartedAt?: number;
  accountId?: string;
  guestSkinId: AvatarSkinId = DEFAULT_AVATAR_SKIN;
  inventory: InventoryView = { slots: [] };
  private readonly staticOperation = new PersistentOperation<PlaceStaticRequest>(
    'su:static-operation',
    parseStoredPlaceStaticRequest,
  );
  private readonly removalOperation = new PersistentOperation<RemoveStaticRequest>(
    'su:static-removal',
    parseRemoveStaticRequest,
  );
  private livePublication = false;
  private liveManifestVerified = false;
  private liveChangedCells = new Set<string>();
  private layoutPredictionBlocked = false;
  private readonly layoutHistoryCells = new Set<string>();
  private layoutPauseStarted?: number;
  private readonly layoutPauseSamples: { revision: number; ms: number }[] = [];
  private pendingLayoutAck?: WorldPublicationInfo;
  private readonly verifiedBytes = new VerifiedByteCache();
  private readonly layoutTransitions: { revision: number; ms: number; full: boolean }[] = [];
  onStaticPlacementOpen?: (effect: StaticPlacementEffect, requestId: number) => void;
  onStaticRemovalOpen?: (effect: StaticRemovalEffect, requestId: number) => void;
  private openedStaticActions = new Set<number>();
  private pendingChatCommand = false;
  private ownSpeed?: { room: object; percent: number };
  private readonly itemOperation = new PersistentOperation<ItemCommand>(
    'su:item-operation',
    parseItemCommand,
  );
  private liveItemOperation?: string;
  private persistencePaused = false;
  onInventoryChange?: () => void;
  onItemResult?: (result: ItemResult) => void;
  onChatResult?: (result: ActionResult) => void;
  /** Invalidate UI return intents even if a pause begins and ends between render frames. */
  onControlInterruption?: () => void;
  /** Ответ на `/help`: список доступных команд, уже отфильтрованный сервером. */
  onCommandHelp?: (help: CommandHelpEffect, requestId: number) => void;
  /** Список команд для автодополнения получен или сброшен. */
  onCommandCatalog?: () => void;
  private commandCatalog?: CommandHelpEntry[];
  private commandCatalogRequestedAt = -Infinity;
  /** Ответ на поездку на автобусе: ok — сервер готовит прибытие, иначе код отказа. */
  onBusTravelResult?: (result: ActionResult) => void;
  /** Игровые часы комнаты; вне комнаты синхронизируются по `/api/world` без локального `Date.now()`. */
  dayClock: DayClock = DEFAULT_DAY_CLOCK;
  onDayClock?: (clock: DayClock) => void;
  weather: WorldWeather = DEFAULT_WEATHER;
  onWeather?: (weather: WorldWeather, snap: boolean) => void;
  private hasAuthoritativeWorldState = false;
  private weatherSnapPending = true;
  private worldInfoAnchor?: {
    worldEpoch: string;
    startPhaseMs: number;
    elapsedMs: number;
    loadedAtPerfMs: number;
  };
  private readonly worldInfoSamples = new WeakMap<WorldInfo, { sequence: number; at: number }>();
  private worldInfoSequence = 0;
  private acceptedWorldInfoSequence = 0;
  onSpawn?: () => void;
  voice?: Pick<import('../voice/game-voice').GameVoice, 'join' | 'drop' | 'leave' | 'receive'>;
  onActionFeedback?: (cue: 'click' | 'error') => void;
  private readonly worldSounds = new WorldSoundEvents();
  private pendingSpawnSound = false;
  private soundActive = true;
  state: ConnectionState = 'loading';
  definition!: WorldHeader;
  manifest!: WorldManifest;
  info!: WorldInfo;
  room?: Room<WorldState>;
  reloadRequired = false;
  private physics?: PredictionWorld;
  // Preview streaming is graphical only. Joining installs the physics target before a room
  // can deliver an area plan, so promoting existing cells does not rebuild their graphics.
  private readonly streamingPhysics: CellPhysics = {
    retainStatic: (...args) => {
      if (!this.physics) throw new Error('Local physics is not prepared');
      this.physics.retainStatic(...args);
    },
    releaseStatic: (id) => this.physics?.releaseStatic(id),
  };
  private manifestUrl?: URL;
  private serverLost = false;
  private resources?: VerifiedResources;
  private graphics?: CellGraphics;
  private streamer?: CellStreamer;
  private visualArea?: { center: Vec3; drawRadius: number };
  private preparationConfirmed = false;
  private plan?: PrepareArea;
  private planAcknowledged?: string;
  private planFailed?: string;
  private savedSpawnPending = false;
  private resumeRevision?: number;
  private areaWaiting = false;
  private waitingTarget?: Vec3;
  private resyncTick?: number;
  private readonly history = new PredictionHistory();
  private predictionPauses = 0;
  private prepareStartedAt = 0;
  private readonly preparations: {
    reason: PrepareArea['reason'];
    spawnSource?: PrepareArea['spawnSource'];
    ms: number;
    ok: boolean;
    code?: string;
  }[] = [];
  private planResults: AreaResult[] = [];
  private terminalNotice?: string;
  private predictionWorlds = 0;
  private wasm?: ArrayBuffer;
  private input?: InputHandle<MoveInputSchema>;
  private predictor?: Predict;
  private simulation?: SimReconciler<WireMoveInput, Vec3, { physics: PredictionWorld }>;
  private readonly interpolation = new EntityInterpolation();
  private actionId = 0;
  private readonly chatRequest = new PendingAction();
  private readonly reactionRequest = new PendingAction();
  private readonly respawnRequest = new PendingAction();
  private readonly busRequest = new PendingAction();
  private readonly animationBuffer = new AnimationBuffer();
  private readonly animationRequest = new AnimationRequestState();
  private animationMoving = false;
  private inputEnabled = true;
  private discardNextInputFrame = false;
  private lastAck = 0;
  private lastAckAt = 0;
  private lastPatchAt = 0;
  private stalled = false;
  private waitingResync = false;
  private motionRevision = 0;
  private frames: number[] = [];
  private readonly visibleFrameIntervals = new Float64Array(3600);
  private visibleFrameCount = 0;
  private frameWarmupMs = 0;
  private corrections: number[] = [];
  private correctionCount = 0;
  private readonly publications = new SessionPublications(
    {
      profile: () => this.layoutProfile,
      current: () => ({
        info: this.info,
        state: this.state,
        definition: this.definition,
        manifest: this.manifest,
        room: this.room,
        liveStreamer: this.physics ? this.streamer : undefined,
      }),
      discover: (signal) => this.readWorldInfo(signal),
      canApplyInfo: (info) =>
        (this.worldInfoSamples.get(info)?.sequence ?? Infinity) >= this.acceptedWorldInfoSequence,
      assertCompatible: (info) => {
        if (!compatibleWorld(info)) this.versionMismatch();
      },
      versionMismatch: () => this.versionMismatch(),
      setState: (state) => this.setState(state),
      applyInfo: (info) => this.applyWorldInfo(info),
      install: (publication, info, kind) => {
        if (kind !== 'live') this.releaseWorldContext();
        this.installPublication(publication);
        if (kind === 'initial') this.applyWorldInfo(info as WorldInfo);
        else {
          this.info = { ...this.info, ...info };
          if ('dayStartPhaseMs' in info || 'serverElapsedMs' in info)
            this.synchronizeWorldTime(info as WorldInfo);
        }
      },
      beginFullChange: (playing) => this.beginFullPublication(playing),
      preparePhysics: (signal) => this.preparePhysics(signal),
      describeLiveChange: (changed, verified) => {
        this.livePublication = true;
        this.liveManifestVerified = verified;
        this.liveChangedCells = new Set(changed);
        this.updateLayoutPredictionGate();
      },
      liveChangeFailed: (streamer) => {
        this.reloadRequired = true;
        this.pausePrediction('publication-failed');
        this.physics?.dispose();
        this.physics = undefined;
        if (this.streamer === streamer) this.streamer = undefined;
      },
      finishChange: (info, full, started) => this.finishPublication(info, full, started),
      acknowledge: () => this.acknowledgeReadyArea(),
    },
    this.verifiedBytes,
  );
  private readonly connection = new SessionConnection({
    current: () => this,
    discover: (signal) => this.readWorldInfo(signal),
    changePublication: (info) => this.changePublication(info),
    markVersionMismatch: () => {
      this.reloadRequired = true;
    },
    acceptRestartInfo: (info) => {
      this.reloadRequired = !compatibleWorld(info);
      // Keep the installed map identity until preview refresh or join replaces it.
      if (this.reloadRequired || info.mapVersion === this.info.mapVersion) this.info = info;
      if (!this.reloadRequired && info.mapVersion === this.info.mapVersion) this.resumeArea();
    },
    applyInfo: (info) => this.applyWorldInfo(info),
    cancelPublication: () => this.cancelPublication(),
    preparePhysics: (signal) =>
      this.preparePhysics(AbortSignal.any([signal, this.publications.signal])),
    setActionId: (actionId) => {
      this.actionId = actionId;
    },
    attach: (room) => this.attachRoom(room),
    cleanup: (preserveRecovery) => this.cleanup(preserveRecovery),
    setState: (state) => this.setState(state),
    notice: (message) => this.onNotice(message),
  });
  constructor(
    private readonly onState: (state: ConnectionState, message?: string) => void,
    private readonly onNotice: (message: string) => void,
    private readonly strictStreamingGate = false,
  ) {}
  private setState(state: ConnectionState, message?: string): void {
    this.diagnosticHistory.setPhase(state);
    if (state !== this.state) this.motionRevision++;
    if (['loading', 'ready', 'error', 'reconnecting'].includes(state)) {
      this.worldSounds.clear();
      this.pendingSpawnSound = false;
      this.liveItemOperation = undefined;
      this.respawnRequest.cancel();
      this.busRequest.cancel();
      this.reactionRequest.cancel();
      this.animationRequest.clear();
      this.animationBuffer.clear();
      this.chatRequest.cancel();
    }
    this.state = state;
    if (state === 'reconnecting') this.trackWait('connection', performance.now());
    if (state !== 'playing') this.onControlInterruption?.();
    this.onState(state, message);
  }
  private versionMismatch(): never {
    this.reloadRequired = true;
    throw new Error('VERSION_MISMATCH');
  }
  private releaseWorldContext(): void {
    this.streamer?.dispose();
    this.streamer = undefined;
    this.resources?.dispose();
    this.resources = undefined;
    this.physics?.dispose();
    this.physics = undefined;
  }
  private installPublication(publication: LoadedPublication): void {
    this.manifest = publication.manifest;
    this.manifestUrl = publication.url;
    this.definition = publication.definition;
    this.resources = publication.resources;
  }
  load(): Promise<void> {
    this.connection.reset();
    this.cancelPublication();
    return this.publications.load();
  }
  private changePublication(info: WorldInfo | WorldPublicationInfo, change?: LayoutChanged) {
    return this.publications.change(info, change);
  }
  private cancelPublication(): void {
    this.publications.reset();
    this.livePublication = false;
    this.liveManifestVerified = false;
    this.liveChangedCells.clear();
    this.layoutPredictionBlocked = false;
    this.layoutHistoryCells.clear();
  }
  private beginFullPublication(playing: boolean): void {
    this.livePublication = false;
    this.liveManifestVerified = false;
    this.liveChangedCells.clear();
    this.layoutHistoryCells.clear();
    this.layoutPredictionBlocked = false;
    this.pausePrediction('publication-change');
    this.neutral();
    this.clearEntityTracking();
    this.predictor?.dispose();
    this.predictor = undefined;
    this.animationBuffer.clear();
    this.preparationConfirmed = false;
    this.plan = undefined;
    this.planAcknowledged = undefined;
    this.waitingTarget = undefined;
    // The graphical lobby can keep the current map until the replacement is verified.
    if (playing) this.releaseWorldContext();
    this.setState(playing ? 'preparing' : 'loading');
  }
  private finishPublication(
    info: WorldInfo | WorldPublicationInfo,
    full: boolean,
    started: number,
  ) {
    if (full) {
      this.ensureStreamer();
      this.resetFrameMeasurements('publication-change');
      this.room?.send('requestArea');
    } else {
      this.livePublication = false;
      this.liveManifestVerified = false;
      this.liveChangedCells.clear();
      this.layoutHistoryCells.clear();
      this.layoutPredictionBlocked = false;
      this.pendingLayoutAck = info;
    }
    this.layoutTransitions.push({
      revision: info.layoutRevision,
      ms: performance.now() - started,
      full,
    });
    if (this.layoutTransitions.length > 32) this.layoutTransitions.shift();
  }
  private updateLayoutPredictionGate() {
    const room = this.room;
    const self = room?.state?.players?.get(room.sessionId);
    const unknownSnapshot =
      !!room?.state?.layoutRevision &&
      room.state.layoutRevision !== this.info.layoutRevision &&
      !(
        this.livePublication &&
        this.liveManifestVerified &&
        room.state.mapVersion === this.publications.target
      );
    // Only publication changes need the cells touched by outstanding inputs. Save
    // those cells across a pause, since disposing the reconciler clears replay history.
    if (!this.livePublication && !unknownSnapshot) {
      this.layoutHistoryCells.clear();
      this.layoutPredictionBlocked = false;
      return;
    }
    const historyCells = this.history.cells();
    for (const id of this.layoutHistoryCells) historyCells.add(id);
    const intersects =
      !!self &&
      this.livePublication &&
      (cellNeighborhood(this.manifest, self).some((id) => this.liveChangedCells.has(id)) ||
        [...historyCells].some((id) => this.liveChangedCells.has(id)));
    const blocked = intersects || unknownSnapshot;
    if (blocked && !this.layoutPredictionBlocked) {
      for (const id of historyCells) this.layoutHistoryCells.add(id);
      this.layoutPauseStarted ??= performance.now();
      if (this.simulation) this.predictionPauses++;
      this.pausePrediction('layout-gate');
      this.neutral();
    }
    this.layoutPredictionBlocked = blocked;
  }
  refreshPublication(signal?: AbortSignal): Promise<void> {
    return this.publications.refresh(signal);
  }
  readStaticAsset(path: string, signal?: AbortSignal) {
    return this.resources!.read(path, signal);
  }
  async loadPlacementCatalog(
    reference: PlacementCatalogReference,
    signal?: AbortSignal,
  ): Promise<PlacementCatalog> {
    const sessionSignal = this.connection.signal;
    const owner = signal ? AbortSignal.any([sessionSignal, signal]) : sessionSignal;
    for (let attempt = 0; ; attempt++) {
      const publicationSignal = this.publications.signal;
      const requestSignal = AbortSignal.any([owner, publicationSignal]);
      try {
        const catalog = await readPlacementCatalog(
          reference,
          this.info,
          this.manifest,
          requestSignal,
        );
        requestSignal.throwIfAborted();
        return catalog;
      } catch (error) {
        owner.throwIfAborted();
        if (publicationSignal.aborted)
          error = new PlacementCatalogChanged('Мир обновлён во время загрузки каталога.');
        if (!(error instanceof PlacementCatalogChanged) || attempt > 0) throw error;
        await this.publications.task;
        owner.throwIfAborted();
        await this.refreshPublication(owner);
        owner.throwIfAborted();
        if (!this.info.placementCatalog) throw new Error('Каталог размещения недоступен.');
        reference = this.info.placementCatalog;
      }
    }
  }
  get staticPlacementPending() {
    return !!this.staticOperation.current;
  }
  get staticRemovalPending() {
    return !!this.removalOperation.current;
  }
  removeStatic(entityId: string, publication: WorldPublicationInfo): boolean {
    if (
      this.staticPlacementPending ||
      this.staticRemovalPending ||
      this.state !== 'playing' ||
      !this.accountId ||
      this.worldPaused ||
      !this.room ||
      publication.worldEpoch !== this.info.worldEpoch ||
      publication.assetReleaseVersion !== this.info.assetReleaseVersion ||
      publication.layoutRevision !== this.info.layoutRevision
    )
      return false;
    const request = parseRemoveStaticRequest({
      operationId: crypto.randomUUID(),
      worldEpoch: publication.worldEpoch,
      assetReleaseVersion: publication.assetReleaseVersion,
      expectedLayoutRevision: publication.layoutRevision,
      entityId,
    });
    if (!request) return false;
    this.removalOperation.begin(request, this.accountId);
    this.onNotice('Запрос отправлен. Проверяем и сохраняем…');
    this.removalOperation.sendIfDue(performance.now(), (value) => {
      this.layoutProfile?.sent(value);
      this.room!.send('removeStatic', value);
    });
    return true;
  }
  placeStatic(
    position: { x: number; z: number },
    yawStep: number,
    assetId: string,
    placementCatalogVersion: string,
  ): boolean {
    if (
      !this.room ||
      this.staticPlacementPending ||
      this.staticRemovalPending ||
      this.state !== 'playing' ||
      !this.accountId ||
      this.worldPaused
    )
      return false;
    this.staticOperation.begin(
      {
        operationId: crypto.randomUUID(),
        worldEpoch: this.info.worldEpoch,
        assetReleaseVersion: this.info.assetReleaseVersion!,
        assetId,
        placementCatalogVersion,
        expectedLayoutRevision: this.info.layoutRevision!,
        position,
        yawStep,
      },
      this.accountId,
    );
    this.onNotice('Запрос отправлен. Проверяем и сохраняем…');
    this.staticOperation.sendIfDue(performance.now(), (request) => {
      this.layoutProfile?.sent(request);
      this.room!.send('placeStatic', request);
    });
    return true;
  }
  private async preparePhysics(signal: AbortSignal): Promise<void> {
    if (this.physics) return;
    signal.throwIfAborted();
    const definition = this.definition;
    const [{ createLocalPredictionWorld }, wasm] = await Promise.all([
      import('@su/simulation/prediction'),
      this.wasm ??
        getResponse(wasmUrl, 'default', signal).then((response) => response.arrayBuffer()),
    ]);
    signal.throwIfAborted();
    this.wasm = wasm;
    const physics = await createLocalPredictionWorld(definition, wasm);
    if (signal.aborted) {
      physics.dispose();
      signal.throwIfAborted();
    }
    this.physics = physics;
    this.predictionWorlds++;
  }
  connectGraphics(graphics: CellGraphics): void {
    this.graphics = graphics;
    this.ensureStreamer();
  }
  graphicsResidency() {
    return this.streamer?.groupResidency();
  }
  private ensureStreamer(): void {
    this.resources ??= new VerifiedResources(this.manifest, new URL('.', this.manifestUrl!).href, {
      cache: this.verifiedBytes,
    });
    if (!this.streamer && this.graphics)
      this.streamer = new CellStreamer(
        this.manifest,
        this.resources,
        this.streamingPhysics,
        this.graphics,
        undefined,
        this.diagnosticHistory,
      );
  }
  updateVisualArea(center: Vec3, drawRadius: number): number {
    const started = performance.now();
    this.visualArea = { center, drawRadius };
    if (!this.room) this.streamer?.setPreview(center, drawRadius);
    else this.streamer?.setVisualArea(center, drawRadius);
    const radius = this.streamer?.graphicsReadyRadius(center, drawRadius) ?? 0;
    const finished = performance.now();
    this.diagnosticHistory.addPlanning(finished - started);
    if (this.planningCheck && finished >= this.nextPlanningCheckAt && this.streamer) {
      this.nextPlanningCheckAt = finished + 1000;
      this.streamer.debugSelectionMismatches();
    }
    return radius;
  }
  get areaProblem(): string | undefined {
    return this.streamer?.problem ?? this.streamer?.backgroundProblem;
  }
  get waitReason(): WaitReason | undefined {
    return this.currentWaitReason;
  }
  get waitStartedAt(): number | undefined {
    return this.currentWaitStartedAt;
  }
  get waitMs(): number {
    return this.currentWaitStartedAt === undefined
      ? 0
      : Math.max(0, performance.now() - this.currentWaitStartedAt);
  }
  get areaPlanActive(): boolean {
    return !!this.plan;
  }
  private get usesStrictStreamingGate(): boolean {
    return (
      this.strictStreamingGate ||
      this.areaPlanActive ||
      this.state === 'preparing' ||
      this.state === 'reconnecting'
    );
  }
  areaBlockers() {
    return this.streamer?.criticalBlockers(this.usesStrictStreamingGate);
  }
  /** Only a failure in the current critical area can block otherwise ready gameplay. */
  get criticalAreaProblem(): string | undefined {
    return this.streamer?.problem;
  }
  private resumeArea(): void {
    if (!this.serverLost && !this.resources?.needsRetry) return;
    this.serverLost = false;
    this.retryArea();
  }
  retryArea(): void {
    this.streamer?.retry();
  }
  /** The graphical preview is available before the first gameplay physics initialization. */
  markPrepared(): void {
    if (this.state === 'loading') this.setState('ready');
  }
  markPreparationFailed(message: string): void {
    this.connection.reset();
    this.cancelPublication();
    this.releaseWorldContext();
    this.setState('error', message);
  }
  restore(): Promise<void> {
    return this.connection.restore();
  }
  join(restore?: StoredSession): Promise<void> {
    return this.connection.join(restore);
  }
  private attachRoom(room: Room<WorldState>): void {
    this.room = room;
    this.hasAuthoritativeWorldState = false;
    this.weatherSnapPending = true;
    this.forgetCommandCatalog();
    this.preparationConfirmed = false;
    this.terminalNotice = undefined;
    this.ensureStreamer();
    this.save();
    this.diagnosticHistory.event('connection.join', {
      connectionNumber: ++this.diagnosticConnectionNumber,
    });
    this.connection.bind(room, {
      drop: () => {
        this.voice?.drop();
        this.diagnosticHistory.event('connection.drop');
        this.stalled = true;
        this.serverLost = true;
        this.pausePrediction('connection-drop');
        this.clearEntityTracking();
        this.plan = undefined;
        this.planAcknowledged = undefined;
        this.preparationConfirmed = false;
        this.setState('reconnecting');
      },
      reconnect: () => {
        this.diagnosticHistory.event('connection.reconnect', {
          connectionNumber: ++this.diagnosticConnectionNumber,
        });
        this.forgetCommandCatalog();
        this.stalled = false;
        this.waitingResync = false;
        this.lastAck = 0;
        this.lastAckAt = performance.now();
        this.weatherSnapPending = true;
        this.pausePrediction('reconnect');
        this.clearEntityTracking();
        this.setState('connecting');
      },
      leave: (code) => {
        this.diagnosticHistory.event('connection.leave', { code });
        return this.terminalNotice;
      },
      save: () => this.save(),
    });
    room.onStateChange(() => {
      if (this.room === room) this.receiveState();
    });
    // A queued reply may arrive after leaving and joining a different room.
    const onMessage = <T>(name: string, handle: (message: T) => void) =>
      room.onMessage<T>(name, (message) => {
        if (this.room === room) return handle(message);
      });
    onMessage<import('@su/contracts').VoiceMessage>('voice', (message) =>
      this.voice?.receive(message),
    );
    onMessage<InventoryView>('inventory', (inventory) => {
      this.inventory = inventory;
      this.onInventoryChange?.();
    });
    onMessage<LayoutChanged>('layoutChanged', (change) => {
      const publication = change.publication;
      if (publication.worldEpoch !== this.info.worldEpoch) return;
      if (publication.layoutRevision >= this.info.layoutRevision) {
        this.layoutProfile?.received(change);
        this.pendingLayoutAck = publication;
      }
      void this.changePublication(publication, change).catch((error) => {
        if (
          this.room === room &&
          publication.layoutRevision >= this.info.layoutRevision &&
          (!this.publications.target || this.publications.target === publication.mapVersion)
        )
          void this.leave(readableError(error));
      });
    });
    onMessage<PlaceStaticResult>('staticPlacementResult', (result) =>
      this.receiveStaticResult('place', result),
    );
    onMessage<RemoveStaticResult>('staticRemovalResult', (result) =>
      this.receiveStaticResult('remove', result),
    );
    onMessage<unknown>('worldSound', (value) => {
      this.worldSounds.receive(value, {
        epoch: this.info.worldEpoch,
        serverTick: room.state.serverTick,
        sessionId: room.sessionId,
        now: performance.now(),
        active:
          this.soundActive && this.state === 'playing' && this.inputEnabled && !document.hidden,
      });
    });
    onMessage<ItemResult>('itemResult', (result) => {
      if (result.operationId !== this.itemOperation.current?.operationId) return;
      if (
        result.code === 'STORAGE_UNAVAILABLE' ||
        result.code === 'WORLD_NOT_READY' ||
        result.code === 'RATE_LIMITED'
      ) {
        this.itemOperation.defer();
        return;
      }
      if (!result.ok && this.liveItemOperation === result.operationId)
        this.onActionFeedback?.('error');
      this.liveItemOperation = undefined;
      this.itemOperation.complete();
      if (!result.ok && result.code) this.onNotice(messages[result.code] ?? result.code);
      this.onItemResult?.(result);
      this.onInventoryChange?.();
    });
    onMessage<unknown>('commands', (value) => {
      const catalog = parseCommandHelpEffect(value);
      if (!catalog) return;
      this.commandCatalog = catalog.commands;
      this.onCommandCatalog?.();
    });
    onMessage<ActionResult>('actionResult', (result) => this.receiveActionResult(result));
    onMessage<{ code: string }>('problem', ({ code }) => {
      this.diagnosticHistory.event('connection.problem', { code });
      if (
        ['PREPARE_TIMEOUT', 'SPAWN_UNAVAILABLE', 'VERSION_MISMATCH', 'STALE_WORLD'].includes(code)
      )
        this.terminalNotice = messages[code];
      this.onNotice(messages[code] ?? 'Сервер восстановил состояние.');
    });
    onMessage<PrepareArea>('prepareArea', (plan) => this.prepareArea(room, plan));
    onMessage<AreaResult>('areaResult', (result) => this.receiveAreaResult(room, result));
    onMessage<{ serverTick: number }>('resync', (message) => {
      this.pausePrediction('server-resync');
      const pause = this.diagnosticPause;
      if (pause?.resyncSentAt !== undefined) pause.resyncReceivedAt ??= performance.now();
      this.waitingResync = true;
      this.resyncTick = message.serverTick;
    });
    room.send('requestArea');
    if (room.state?.worldEpoch) this.receiveState();
  }
  private receiveStaticResult(
    kind: 'place' | 'remove',
    result: PlaceStaticResult | RemoveStaticResult,
  ): void {
    const operation = kind === 'place' ? this.staticOperation : this.removalOperation;
    if (result.operationId !== operation.current?.operationId) return;
    if (
      !result.ok &&
      (result.code === 'WORLD_NOT_READY' || result.code === 'STORAGE_UNAVAILABLE')
    ) {
      operation.defer();
      return;
    }
    this.layoutProfile?.result(result);
    operation.complete();
    if (result.ok) {
      this.onNotice(kind === 'place' ? 'Объект сохранён.' : 'Удаление сохранено.');
    } else {
      const errors: Partial<Record<string, string>> =
        kind === 'place' ? staticPlacementMessages : staticRemovalMessages;
      this.onNotice(result.message ?? errors[result.code] ?? messages[result.code] ?? result.code);
    }
  }
  private receiveActionResult(result: ActionResult): void {
    if (
      this.chatRequest.matches(result.requestId) &&
      result.ok &&
      (result.effect?.kind === 'staticPlacement' || result.effect?.kind === 'staticRemoval') &&
      !this.openedStaticActions.has(result.requestId)
    ) {
      this.openedStaticActions.add(result.requestId);
      if (this.openedStaticActions.size > 32)
        this.openedStaticActions.delete(this.openedStaticActions.values().next().value!);
      if (result.effect.kind === 'staticPlacement')
        this.onStaticPlacementOpen?.(result.effect, result.requestId);
      else this.onStaticRemovalOpen?.(result.effect, result.requestId);
    }
    if (this.animationRequest.result(result)) {
      this.onActionFeedback?.(result.ok ? 'click' : 'error');
      return;
    }
    if (
      this.chatRequest.settle(result, this.pendingChatCommand ? 0 : ACTIVITY_FLOOD_MAX_COOLDOWN_MS)
    ) {
      // Правила могли измениться со времени получения каталога.
      if (
        !result.ok &&
        (result.code === 'UNKNOWN_COMMAND' ||
          result.code === 'AUTH_REQUIRED' ||
          result.code === 'ADMIN_REQUIRED')
      )
        this.forgetCommandCatalog();
      const help = result.ok ? parseCommandHelpEffect(result.effect) : undefined;
      if (help) this.onCommandHelp?.(help, result.requestId);
      if (result.message) this.onNotice(result.message);
      else if (!result.ok && result.code)
        this.onNotice(
          result.code === 'RATE_LIMITED'
            ? 'Слишком часто — подождите немного.'
            : (messages[result.code] ?? result.code),
        );
      this.onChatResult?.(result);
      if (!result.ok) this.onActionFeedback?.('error');
      return;
    }
    if (this.reactionRequest.settle(result, ACTIVITY_FLOOD_MAX_COOLDOWN_MS)) {
      if (!result.ok) this.onActionFeedback?.('error');
      if (!result.ok && result.code)
        this.onNotice(
          result.code === 'RATE_LIMITED'
            ? 'Слишком часто — подождите немного.'
            : (messages[result.code] ?? result.code),
        );
      return;
    }
    // Поездка и возврат на старт делят серверную перезарядку перемещения.
    if (this.busRequest.settle(result, RESPAWN_COOLDOWN_MS)) {
      if (!result.ok) this.onActionFeedback?.('error');
      if (!result.ok && result.code)
        this.onNotice(
          result.code === 'RATE_LIMITED'
            ? 'Автобус уже в пути — подождите пару секунд.'
            : (messages[result.code] ?? result.code),
        );
      this.onBusTravelResult?.(result);
      return;
    }
    if (!this.respawnRequest.settle(result, RESPAWN_COOLDOWN_MS)) return;
    if (!result.ok) this.onActionFeedback?.('error');
    if (!result.ok && result.code) this.onNotice(messages[result.code] ?? result.code);
  }
  private async prepareArea(room: Room<WorldState>, plan: PrepareArea): Promise<void> {
    const signal = this.publications.signal;
    try {
      await this.publications.task;
    } catch {
      return;
    }
    if (signal.aborted || this.room !== room) return;
    if (
      plan.worldEpoch !== this.info.worldEpoch ||
      plan.mapVersion !== this.info.mapVersion ||
      plan.layoutRevision !== this.info.layoutRevision
    ) {
      if (plan.worldEpoch !== this.info.worldEpoch) void this.leave(messages.STALE_WORLD);
      return;
    }
    const expected = cellNeighborhood(this.manifest, plan.position);
    if (
      (plan.reason === 'spawn' && plan.spawnSource !== 'saved' && plan.spawnSource !== 'default') ||
      !Array.isArray(plan.cellIds) ||
      plan.cellIds.length !== expected.length ||
      !expected.every((id) => plan.cellIds.includes(id))
    ) {
      void this.leave(messages.INVALID_INPUT);
      return;
    }
    if (this.plan?.prepareId === plan.prepareId) return;
    this.voice?.drop();
    this.diagnosticHistory.event('area.plan', {
      prepareId: plan.prepareId,
      reason: plan.reason,
      spawnSource: plan.spawnSource ?? null,
      mapVersion: plan.mapVersion,
      layoutRevision: plan.layoutRevision,
    });
    if (plan.reason === 'spawn') {
      if (this.savedSpawnPending && plan.spawnSource === 'default') {
        this.diagnosticHistory.event('spawn.fallback', {
          from: 'saved',
          to: 'default',
          prepareId: plan.prepareId,
          reason: 'server-plan',
        });
        this.onNotice('Не удалось вернуться на прежнее место. Появляемся на старте');
      }
      this.savedSpawnPending = plan.spawnSource === 'saved';
    }
    this.pendingSpawnSound = false;
    this.pausePrediction('area-prepare');
    this.waitingTarget = undefined;
    this.preparationConfirmed = false;
    this.plan = plan;
    this.prepareStartedAt = performance.now();
    this.trackWait(this.waitCause(false, false, false), this.prepareStartedAt);
    this.planAcknowledged = undefined;
    this.streamer?.setPreparationArea(plan.position);
    this.resumeArea();
    const self = room.state.players?.get(room.sessionId);
    this.resumeRevision = plan.reason === 'respawn' && self ? self.revision + 1 : undefined;
    this.setState('preparing');
    this.planArea();
    this.acknowledgeReadyArea();
  }
  private receiveAreaResult(room: Room<WorldState>, result: AreaResult): void {
    if (
      result.prepareId !== this.plan?.prepareId ||
      result.mapVersion !== this.info.mapVersion ||
      result.layoutRevision !== this.info.layoutRevision ||
      result.worldEpoch !== this.info.worldEpoch
    ) {
      this.diagnosticHistory.event('area.result-ignored', {
        prepareId: result.prepareId,
        ok: result.ok,
        code: result.code ?? null,
        mapVersion: result.mapVersion,
        layoutRevision: result.layoutRevision,
        reason: result.prepareId !== this.plan?.prepareId ? 'stale-plan' : 'stale-publication',
      });
      return;
    }
    this.diagnosticHistory.measure(
      'area.prepare',
      this.prepareStartedAt,
      performance.now(),
      {
        prepareId: result.prepareId,
        reason: this.plan.reason,
        spawnSource: this.plan.spawnSource ?? null,
        ok: result.ok,
        code: result.code ?? null,
      },
      'async-elapsed',
      null,
      true,
    );
    this.diagnosticHistory.event('area.result', {
      prepareId: result.prepareId,
      reason: this.plan.reason,
      spawnSource: this.plan.spawnSource ?? null,
      ok: result.ok,
      code: result.code ?? null,
    });
    this.preparations.push({
      reason: this.plan.reason,
      spawnSource: this.plan.spawnSource,
      ms: performance.now() - this.prepareStartedAt,
      ok: result.ok,
      code: result.code,
    });
    if (this.preparations.length > 32) this.preparations.shift();
    this.planResults.push(result);
    if (this.planResults.length > 32) this.planResults.shift();
    if (result.code === 'PLAN_REPLACED') {
      this.plan = undefined;
      return;
    }
    this.preparationConfirmed = result.ok || !!room.state.players?.get(room.sessionId);
    if (this.preparationConfirmed) this.voice?.join((request) => room.send('voice', request));
    const trace = this.layoutProfile?.current(result);
    if (trace && result.ok && this.plan.reason === 'layout') trace.controlsAt ??= profileNow();
    this.pendingSpawnSound = result.ok && this.plan.reason !== 'reconnect';
    this.savedSpawnPending = false;
    this.plan = undefined;
    this.planAcknowledged = undefined;
    this.planFailed = undefined;
    if (!result.ok) {
      this.resumeRevision = undefined;
      this.onNotice(messages[result.code ?? ''] ?? 'Подготовка области отменена.');
    }
    this.acknowledgeReadyArea();
  }
  private receiveState(): void {
    const room = this.room!;
    this.lastPatchAt = performance.now();
    this.publications.receiveSnapshot(room.state.layoutRevision);
    this.updateLayoutPredictionGate();
    if (room.state.worldEpoch !== this.info.worldEpoch) {
      void this.leave('Мир был перезапущен. Войдите снова.');
      return;
    }
    this.animationBuffer.capture(
      room.state.worldEpoch,
      room.state.serverTick,
      room.clock.lastServerTime(),
      room.state.players.values(),
      room.state.paused,
    );
    const self = room.state.players.get(room.sessionId);
    const observed = self && this.animationBuffer.sample(self.entityId, room.clock.serverNow());
    if (observed) this.animationRequest.observe(observed.animation);
    // Скорость меняет `/speed`, в том числе чужая: первое значение в комнате не объявляется.
    if (self) {
      const percent = self.speedPercent;
      if (this.ownSpeed?.room === room && this.ownSpeed.percent !== percent)
        this.onNotice(`Ваша скорость: ×${percent / 100}.`);
      this.ownSpeed = { room, percent };
    }
    if (this.persistencePaused !== room.state.paused) {
      this.persistencePaused = room.state.paused;
      this.diagnosticHistory.event('prediction.server-pause', {
        storagePaused: this.persistencePaused,
        reason: room.state.pauseReason,
      });
      if (this.persistencePaused) this.onControlInterruption?.();
      this.resetPrediction();
      if (room.state.pauseReason === 'STORAGE_UNAVAILABLE')
        this.onNotice(messages.STORAGE_UNAVAILABLE);
    }
    const snapWeather = this.weatherSnapPending;
    this.hasAuthoritativeWorldState = true;
    this.weatherSnapPending = false;
    this.setDayClock({
      offsetMs: room.state.dayOffsetMs,
      frozenHour: room.state.dayFrozenHour,
    });
    // Retain the latest room sample when recovery temporarily removes the SDK room.
    this.worldInfoAnchor = {
      worldEpoch: room.state.worldEpoch,
      startPhaseMs: room.state.dayStartPhaseMs,
      elapsedMs: room.clock.renderNow(),
      loadedAtPerfMs: performance.now(),
    };
    this.setWeather(
      {
        clouds: room.state.weatherClouds,
        precipitation: precipitationFromCode(room.state.weatherPrecipitation),
        fog: room.state.weatherFog,
      },
      snapWeather,
    );
    this.physics?.syncRemote(toLocalSimulationSnapshot(room.state), self?.entityId ?? '');
    const previousRevision = self && this.interpolation.revisionOf(self.entityId);
    if (
      this.simulation &&
      self &&
      previousRevision !== undefined &&
      previousRevision !== self.revision
    )
      this.pausePrediction('snapshot-revision');
    if (this.predictor) this.interpolation.sync(this.predictor, room.state);
  }
  /** Единый источник времени игровых суток для неба и HUD; не зависит от `Date.now()` клиента. */
  worldTimeMs(perfNow = performance.now()): number {
    const roomClock = this.room?.clock;
    if (this.hasAuthoritativeWorldState && this.room && roomClock) {
      const hasSample =
        typeof roomClock.lastServerTime === 'function' ? roomClock.lastServerTime() > 0 : true;
      if (hasSample) {
        const startPhaseMs =
          this.room.state?.dayStartPhaseMs ?? this.worldInfoAnchor?.startPhaseMs ?? 0;
        const elapsedMs =
          typeof roomClock.renderNow === 'function' ? roomClock.renderNow() : roomClock.serverNow();
        return startPhaseMs + elapsedMs;
      }
    }
    if (this.worldInfoAnchor) {
      return (
        this.worldInfoAnchor.startPhaseMs +
        this.worldInfoAnchor.elapsedMs +
        Math.max(0, perfNow - this.worldInfoAnchor.loadedAtPerfMs)
      );
    }
    return Math.max(0, perfNow);
  }
  currentHour(perfNow = performance.now()): number {
    return dayClockHour(this.dayClock, this.worldTimeMs(perfNow));
  }
  private applyWorldInfo(info: WorldInfo): void {
    const sample = this.worldInfoSamples.get(info);
    if (sample && sample.sequence < this.acceptedWorldInfoSequence) return;
    if (sample) this.acceptedWorldInfoSequence = sample.sequence;
    if (
      this.info?.mapVersion !== info.mapVersion ||
      this.info?.layoutRevision !== info.layoutRevision
    )
      this.diagnosticHistory.event('publication.info', {
        mapVersion: info.mapVersion,
        layoutRevision: info.layoutRevision,
        layoutHash: info.layoutHash,
        worldEpoch: info.worldEpoch,
        assetReleaseVersion: info.assetReleaseVersion,
      });
    this.diagnosticHistory.setContext({
      mapVersion: info.mapVersion,
      layoutRevision: info.layoutRevision,
      worldEpoch: info.worldEpoch,
    });
    if (this.info?.mapVersion === info.mapVersion) this.resumeArea();
    this.info = info;
    this.synchronizeWorldTime(info);
  }
  private async readWorldInfo(signal: AbortSignal): Promise<WorldInfo> {
    const sequence = ++this.worldInfoSequence;
    const started = performance.now();
    const info = await discoverWorld(signal).catch((error: unknown) => {
      if (!signal.aborted) this.serverLost = true;
      throw error;
    });
    // Anchor at receipt, before any manifest/physics loading; half the RTT estimates transit.
    this.worldInfoSamples.set(info, { sequence, at: (started + performance.now()) / 2 });
    return info;
  }
  private synchronizeWorldTime(info: WorldInfo): void {
    const previous = this.worldInfoAnchor;
    const sample = this.worldInfoSamples.get(info);
    // An HTTP response cannot override a live snapshot, nor revive an older discovery sample.
    if (
      this.hasAuthoritativeWorldState ||
      (sample && sample.sequence < this.acceptedWorldInfoSequence) ||
      (previous?.worldEpoch === info.worldEpoch && (info.serverElapsedMs ?? 0) < previous.elapsedMs)
    )
      return;
    if (sample) this.acceptedWorldInfoSequence = sample.sequence;
    this.worldInfoAnchor = {
      worldEpoch: info.worldEpoch,
      startPhaseMs: info.dayStartPhaseMs ?? 0,
      elapsedMs: info.serverElapsedMs ?? 0,
      loadedAtPerfMs: sample?.at ?? performance.now(),
    };
    if (!this.hasAuthoritativeWorldState && info.dayClock) {
      this.setDayClock(info.dayClock);
    }
  }
  private setDayClock(clock: DayClock): void {
    if (clock.offsetMs === this.dayClock.offsetMs && clock.frozenHour === this.dayClock.frozenHour)
      return;
    this.dayClock = clock;
    this.onDayClock?.(clock);
  }
  private setWeather(weather: WorldWeather, snap = false): void {
    const current = this.weather;
    if (
      !snap &&
      weather.clouds === current.clouds &&
      weather.precipitation === current.precipitation &&
      weather.fog === current.fog
    )
      return;
    this.weather = weather;
    this.onWeather?.(weather, snap);
  }
  private clearEntityTracking(): void {
    this.interpolation.clear(this.predictor);
    this.physics?.syncRemote(
      { scope: 'local', players: [], items: [] },
      this.room?.state?.players?.get(this.room.sessionId)?.entityId ?? '',
    );
  }
  private resetPrediction(): void {
    if (!this.simulation) return;
    this.physics?.forget();
    this.simulation?.reset();
  }
  private pausePrediction(reason = 'state-change', fields?: DiagnosticFields): void {
    if (this.simulation && !this.diagnosticPause) {
      const context = { areaPlan: this.areaPlanActive || reason === 'area-prepare', ...fields };
      this.diagnosticPause = {
        atMs: performance.now(),
        frameId: this.diagnosticHistory.frameId,
        reason,
        fields: context,
        waitReason: this.waitReason,
        blockedBy: this.waitReason,
      };
      this.diagnosticHistory.event(
        'prediction.pause',
        { reason, ...context, waitReason: this.waitReason },
        this.diagnosticPause.atMs,
      );
    }
    this.motionRevision++;
    // These inputs will not replay after the next authoritative restore.
    this.history.clear();
    this.simulation?.dispose();
    this.simulation = undefined;
  }
  private waitCause(playerReady: boolean, streamingReady: boolean, networkReady: boolean) {
    if (this.state === 'reconnecting') return 'connection';
    if (this.plan && this.plan.reason !== 'layout') return 'area-plan';
    if (
      this.plan?.reason === 'layout' ||
      this.layoutPredictionBlocked ||
      this.publications.switching
    )
      return 'layout';
    if (!playerReady) return 'player';
    if (!streamingReady) return 'streaming';
    if (!networkReady) return 'network';
  }
  private trackWait(reason: WaitReason | undefined, now: number): void {
    this.currentWaitReason = reason;
    if (reason) {
      this.currentWaitStartedAt ??= now;
      if (this.diagnosticPause) {
        this.diagnosticPause.waitReason ??= reason;
        this.diagnosticPause.blockedBy = reason;
      }
    } else this.currentWaitStartedAt = undefined;
  }
  /** Resource readiness is independent of when the browser next draws the scene. */
  private acknowledgeReadyArea(): void {
    const room = this.room;
    if (!room?.state?.worldEpoch || !this.streamer?.criticalReady || this.state === 'reconnecting')
      return;
    const plan = this.plan;
    if (
      plan &&
      this.planAcknowledged !== plan.prepareId &&
      plan.worldEpoch === this.info.worldEpoch &&
      plan.mapVersion === this.info.mapVersion &&
      plan.layoutRevision === this.info.layoutRevision &&
      room.state.layoutRevision === plan.layoutRevision
    ) {
      this.planAcknowledged = plan.prepareId;
      room.send('areaReady', {
        prepareId: plan.prepareId,
        layoutRevision: plan.layoutRevision,
        worldEpoch: plan.worldEpoch,
        mapVersion: plan.mapVersion,
      });
    }
    if (
      this.pendingLayoutAck &&
      this.preparationConfirmed &&
      !this.publications.switching &&
      !this.plan &&
      room.state.layoutRevision === this.pendingLayoutAck.layoutRevision &&
      this.info.mapVersion === this.pendingLayoutAck.mapVersion
    ) {
      const { worldEpoch, layoutRevision, mapVersion } = this.pendingLayoutAck;
      const trace = this.layoutProfile?.current(this.pendingLayoutAck);
      if (trace) trace.readyAt ??= profileNow();
      room.send('layoutApplied', { worldEpoch, layoutRevision, mapVersion });
      this.pendingLayoutAck = undefined;
    }
  }
  private planArea(): void {
    if (!this.streamer || !this.room) return;
    const self = this.room.state.players?.get(this.room.sessionId);
    this.history.acknowledge(this.input?.lastProcessed ?? 0);
    const history = this.history.cells();
    if (this.plan)
      this.streamer.setArea(
        this.plan.position,
        self ? { x: self.x, y: self.y, z: self.z } : this.plan.position,
        history,
      );
    else if (self) {
      const authoritative = { x: self.x, y: self.y, z: self.z };
      const predicted = this.simulation
        ? this.physics!.getState().position
        : (this.waitingTarget ?? authoritative);
      this.streamer.setArea(authoritative, predicted, history);
    }
  }
  private startPrediction(): void {
    if (this.diagnosticPause) {
      const pause = this.diagnosticPause;
      const resumedAt = performance.now();
      const preparedAt =
        pause.reason === 'area-not-ready' ? this.streamer?.lastCriticalPreparationAt : undefined;
      this.diagnosticHistory.measure(
        'prediction.pause',
        pause.atMs,
        resumedAt,
        {
          ...pause.fields,
          reason: pause.reason,
          blockedBy: pause.blockedBy,
          waitReason: pause.waitReason,
          to: 'resumed',
          preparedDuringPause: preparedAt === undefined ? undefined : preparedAt >= pause.atMs,
          prepareToResumeMs:
            preparedAt === undefined ? undefined : resumedAt - Math.max(pause.atMs, preparedAt),
          ...resyncFields(pause, resumedAt),
        },
        'async-elapsed',
        pause.frameId,
        true,
      );
      this.diagnosticPause = undefined;
    }
    const room = this.room!;
    const physics = this.physics!;
    const self = room.state.players?.get(room.sessionId)!;
    physics.reconcile(toPlayerState(self), toLocalSimulationSnapshot(room.state));
    this.input ??= room.input({ type: MoveInputSchema, mode: 'reliable' });
    if (this.input.tickRate !== this.definition.simulation.tickRate)
      throw new Error('VERSION_MISMATCH');
    this.predictor ??= Predict.get(room, { mode: 'lerp', delay: REMOTE_INTERPOLATION_MS });
    let beforeCorrection: Vec3 | undefined;
    const input = this.input;
    let epoch = input.epoch;
    let revision = room.state.layoutRevision;
    let agreed = false;
    this.simulation = this.predictor.sim({
      input,
      world: { physics },
      step: (context, world, command) => {
        if (context.isReplay && agreed) return;
        const before = world.physics.getState().position;
        const after = world.physics.step(readMoveInput(command), context.dt, context.tick).position;
        this.history.record(
          context.tick,
          predictionCells(
            this.manifest,
            before,
            after,
            this.definition.simulation.character.radius,
          ),
          context.isReplay,
        );
      },
      adopt: (world) => {
        beforeCorrection = { ...world.physics.getState().position };
        const player = room.state.players?.get(room.sessionId);
        if (epoch !== input.epoch || revision !== room.state.layoutRevision) {
          world.physics.forget();
          epoch = input.epoch;
          revision = room.state.layoutRevision;
        }
        agreed =
          !!player &&
          world.physics.accept(
            input.lastProcessed,
            toPlayerState(player),
            toLocalSimulationSnapshot(room.state),
            input.sentCount,
          );
      },
      pose: (world) => {
        const { position } = world.physics.getState();
        return { ...position };
      },
      smoothMs: 65,
      snap: 2,
      // Enable SDK drift diagnostics through its public API, never internal fields.
      warnOnDivergence: 0.5,
      onReconcile: () => {
        const after = physics.getState().position;
        // The physical correction excludes the SDK's existing visual smoothing offset.
        this.corrections.push(
          beforeCorrection
            ? Math.hypot(
                beforeCorrection.x - after.x,
                beforeCorrection.y - after.y,
                beforeCorrection.z - after.z,
              )
            : 0,
        );
        this.correctionCount++;
        const correctionM = this.corrections.at(-1)!;
        if (correctionM >= 0.05) {
          let nearestPlayerM = Infinity;
          if (correctionM > 1) {
            for (const [id, player] of room.state.players)
              if (id !== room.sessionId)
                nearestPlayerM = Math.min(
                  nearestPlayerM,
                  Math.hypot(player.x - after.x, player.z - after.z),
                );
          }
          this.diagnosticHistory.event('prediction.correction', {
            correctionM,
            nearestPlayerM:
              correctionM > 1 && Number.isFinite(nearestPlayerM) ? nearestPlayerM : undefined,
            correctionCount: this.correctionCount,
            replaySteps: this.history.replaySteps,
            serverTick: room.state.serverTick,
          });
        }
        if (this.corrections.length > 3600) this.corrections.shift();
        beforeCorrection = undefined;
      },
    });
    this.simulation.reset();
    this.history.clear();
    beforeCorrection = undefined;
    this.receiveState();
    this.lastAckAt = performance.now();
    this.lastAck = 0;
  }
  frame(
    now: number,
    delta: number,
    command: MoveInput,
  ): { entities: DisplayEntity[]; ownId?: string } {
    const display = this.advanceFrame(now, delta, command);
    const playing = this.state === 'playing' && !!this.simulation;
    this.streamer?.trackNearCover(playing);
    this.diagnosticHistory.movement(
      this.waitReason,
      this.areaPlanActive,
      playing && this.animationMoving,
    );
    this.sampleNetwork(now);
    return display;
  }
  private sampleNetwork(now: number): void {
    if (!this.diagnosticHistory.sampleDue('network.sample', now)) return;
    const sampledAtMs = performance.now();
    this.diagnosticHistory.sampleSafely(
      'network.sample',
      () => {
        const resources = this.resources?.counters(),
          residency = this.streamer?.groupResidency?.(),
          bytes = this.streamer?.residencyBytes();
        return {
          connectionNumber: this.diagnosticConnectionNumber,
          rttMs: this.room?.clock?.smoothedRtt() ?? null,
          ack: this.input?.lastProcessed ?? null,
          pendingInputs: this.input?.pendingCount ?? null,
          ackAgeMs: this.input ? now - this.lastAckAt : null,
          patchAgeMs: this.room ? now - this.lastPatchAt : null,
          serverTick: this.room?.state?.serverTick ?? null,
          serverStepMs: this.room?.state?.stepMs ?? null,
          predictionPauses: this.predictionPauses,
          replaySteps: this.history.replaySteps,
          correctionCount: this.correctionCount,
          stalled: this.stalled,
          waitingResync: this.waitingResync,
          waitReason: this.waitReason ?? null,
          waitMs: this.waitMs,
          areaPlan: this.areaPlanActive,
          storagePaused: this.persistencePaused,
          inputEnabled: this.inputEnabled,
          criticalReady: this.streamer?.criticalReady ?? null,
          movementReady: this.streamer?.movementReady ?? null,
          backgroundReady: this.streamer?.backgroundReady ?? null,
          nearGroups: residency?.near ?? null,
          farGroups: residency?.far ?? null,
          streamingGeometryBytes: bytes?.geometryBytes,
          streamingInstanceBufferBytes: bytes?.instanceBufferBytes,
          streamingTextureBytes: bytes?.textureBytes,
          streamingResidentBytes: bytes?.totalBytes,
          streamingPeakBytes: bytes?.peakBytes,
          streamingFarGeometryBytes: bytes?.farGeometryBytes,
          planning: this.streamer?.planningCounters?.(),
          mapVersion: this.info?.mapVersion ?? null,
          layoutRevision: this.info?.layoutRevision ?? null,
          cacheBytes: resources?.cacheBytes ?? null,
          downloads: resources?.downloads ?? null,
          cacheHits: resources?.cacheHits ?? null,
          responseBodyBytes: resources?.responseBodyBytes ?? null,
          integrityRetries: resources?.integrityRetries ?? null,
          pendingDownloads: resources?.pending ?? null,
          httpActive: resources?.httpActive ?? null,
          ...this.resources?.queueSample(),
          ...this.streamer?.preparationQueueSample(),
        };
      },
      sampledAtMs,
    );
  }
  private advanceFrame(
    now: number,
    delta: number,
    command: MoveInput,
  ): { entities: DisplayEntity[]; ownId?: string } {
    this.diagnosticHistory.hud(
      document.hidden
        ? 'hidden'
        : !Number.isFinite(delta) || delta <= 0
          ? 'invalid-interval'
          : this.state !== 'playing'
            ? 'not-playing'
            : !this.inputEnabled
              ? 'input-disabled'
              : this.discardNextInputFrame
                ? 'discarded-input'
                : this.frameWarmupMs < 60_000
                  ? 'warmup'
                  : 'included',
    );
    // Capture the visible render clock independently of gameplay/preparation gates.
    // Diagnostic consumers must not accidentally omit a paused or discarded input frame.
    if (!document.hidden && Number.isFinite(delta) && delta > 0) {
      this.visibleFrameIntervals[this.visibleFrameCount % this.visibleFrameIntervals.length] =
        delta * 1000;
      this.visibleFrameCount++;
    }
    if (
      this.state === 'playing' &&
      this.inputEnabled &&
      !this.discardNextInputFrame &&
      !document.hidden &&
      delta > 0
    ) {
      const frameMs = delta * 1000;
      const warmedUp = this.frameWarmupMs >= 60_000;
      this.frameWarmupMs += frameMs;
      if (warmedUp) {
        this.frames.push(frameMs);
        if (this.frames.length > 3600) this.frames.shift();
      }
    }
    const room = this.room;
    if (room && this.state !== 'reconnecting') {
      this.staticOperation.sendIfDue(now, (request) => room.send('placeStatic', request));
      this.removalOperation.sendIfDue(now, (request) => room.send('removeStatic', request));
    }
    if (this.publications.switching && !this.livePublication) {
      this.trackWait(room ? this.waitCause(false, false, false) : undefined, now);
      return room ? this.authoritativeDisplay() : { entities: this.preview() };
    }
    this.updateLayoutPredictionGate();
    const planningStarted = performance.now();
    this.planArea();
    this.diagnosticHistory.addPlanning(performance.now() - planningStarted, true);
    this.streamer?.pumpFrame(
      delta,
      this.state === 'preparing' ||
        this.state === 'reconnecting' ||
        this.waitReason === 'streaming',
    );
    if (!room?.state?.worldEpoch || !this.streamer) {
      this.trackWait(
        room || this.state === 'reconnecting' ? this.waitCause(false, false, false) : undefined,
        now,
      );
      return { entities: this.preview() };
    }
    const selfNow = room.state.players?.get(room.sessionId);
    if (this.plan && this.streamer.preparationProblem && this.planFailed !== this.plan.prepareId) {
      this.planFailed = this.plan.prepareId;
      room.send('areaFailed', {
        prepareId: this.plan.prepareId,
        layoutRevision: this.plan.layoutRevision,
        worldEpoch: this.plan.worldEpoch,
        mapVersion: this.plan.mapVersion,
        code: 'RESOURCE_UNAVAILABLE',
      } satisfies AreaFailed);
    }
    this.acknowledgeReadyArea();
    const predictionAllowed =
      selfNow && this.preparationConfirmed && !this.layoutPredictionBlocked && !this.plan;
    const pause =
      this.diagnosticPause?.reason === 'area-not-ready' ? this.diagnosticPause : undefined;
    const strictGate = this.usesStrictStreamingGate;
    const streamingReady = strictGate ? this.streamer.criticalReady : this.streamer.movementReady;
    const criticalReady = (predictionAllowed || pause) && streamingReady;
    const revisionReady =
      this.resumeRevision === undefined ||
      (selfNow !== undefined && selfNow.revision >= this.resumeRevision);
    const resyncReady =
      !this.waitingResync ||
      (this.resyncTick !== undefined && room.state.serverTick >= this.resyncTick);
    const ready = predictionAllowed && criticalReady && revisionReady && resyncReady;
    const waitReason =
      !ready || this.state === 'reconnecting'
        ? this.waitCause(
            !!selfNow && this.preparationConfirmed,
            streamingReady,
            revisionReady && resyncReady,
          )
        : undefined;
    this.trackWait(waitReason, now);
    if (pause) {
      if (criticalReady) pause.criticalReadyAt ??= performance.now();
      else pause.criticalReadyAt = undefined;
      if (resyncReady && pause.resyncReceivedAt !== undefined)
        pause.resyncTickReadyAt ??= performance.now();
    }
    if (!ready || this.state === 'reconnecting') {
      if (this.simulation) {
        this.waitingTarget = { ...this.physics!.getState().position };
        this.pausePrediction('area-not-ready', {
          blockedBy: waitReason,
          ...this.streamer.criticalBlockers(strictGate),
        });
        this.predictionPauses++;
        this.waitingResync = true;
        this.resyncTick = undefined;
        if (this.diagnosticPause?.reason === 'area-not-ready') {
          this.diagnosticPause.resyncSentAt = performance.now();
          if (streamingReady) this.diagnosticPause.criticalReadyAt = this.diagnosticPause.atMs;
        }
        room.send('resync');
      }
      if (!this.plan && selfNow && this.state !== 'reconnecting') this.setWaiting();
      // Neutral commands do not drive a disposed reconciler; authoritative physics keeps running.
      if (
        this.input &&
        this.input.pendingCount < MAX_INPUT_QUEUE &&
        this.state !== 'reconnecting' &&
        now - this.lastNeutralAt >= 1000 / this.definition.simulation.tickRate
      ) {
        writeMoveInput(this.input.data, NEUTRAL_INPUT);
        this.input.send();
        this.lastNeutralAt = now;
      }
      return this.authoritativeDisplay();
    }
    if (this.waitingResync) {
      this.waitingResync = false;
      this.resyncTick = undefined;
      this.history.clear();
      this.stalled = false;
    }
    this.resumeRevision = undefined;
    this.waitingTarget = undefined;
    if (this.layoutPauseStarted !== undefined) {
      this.layoutPauseSamples.push({
        revision: room.state.layoutRevision,
        ms: performance.now() - this.layoutPauseStarted,
      });
      if (this.layoutPauseSamples.length > 32) this.layoutPauseSamples.shift();
      this.layoutPauseStarted = undefined;
    }
    if (!this.simulation) this.startPrediction();
    if (this.state !== 'playing') {
      this.setState('playing');
      this.areaWaiting = false;
      this.save();
      if (this.accountId) {
        this.staticOperation.restore(this.accountId);
        this.removalOperation.restore(this.accountId);
        this.itemOperation.restore(this.accountId);
      }
    }
    if (this.pendingSpawnSound) {
      this.pendingSpawnSound = false;
      this.onSpawn?.();
    }
    if (!this.input || !this.predictor || !this.simulation) return this.authoritativeDisplay();
    if (this.input.lastProcessed !== this.lastAck || this.input.pendingCount === 0) {
      this.lastAck = this.input.lastProcessed;
      this.lastAckAt = now;
    }
    const inputLimit = Math.min(
      MAX_INPUT_QUEUE,
      (this.definition.simulation.tickRate * MAX_PREDICTION_MS) / 1000,
    );
    const pendingInputs = this.input.pendingCount;
    const historyAgeMs = this.history.maxAgeMs(now);
    const ackAgeMs = now - this.lastAckAt;
    const patchAgeMs = now - this.lastPatchAt;
    const trigger =
      pendingInputs >= inputLimit
        ? 'pending-limit'
        : historyAgeMs > MAX_PREDICTION_MS
          ? 'history-age'
          : pendingInputs > 0 && ackAgeMs > MAX_PREDICTION_MS
            ? 'ack-age'
            : patchAgeMs > MAX_PREDICTION_MS
              ? 'patch-age'
              : undefined;
    if (trigger && !this.stalled && this.state === 'playing') {
      this.stalled = true;
      this.onControlInterruption?.();
      this.trackWait('network', now);
      this.pausePrediction('ack-or-patch-stall', {
        trigger,
        pendingInputs,
        inputLimit,
        historyAgeMs,
        ackAgeMs,
        patchAgeMs,
        frameDeltaMs: delta * 1000,
        rttMs: room.clock?.smoothedRtt() ?? null,
      });
      this.waitingResync = true;
      this.resyncTick = undefined;
      room.send('resync');
      return this.authoritativeDisplay();
    }
    if (!trigger && !this.waitingResync && this.state === 'playing') this.stalled = false;
    const steps =
      this.inputEnabled && !this.persistencePaused ? Math.min(this.predictor.tick(now), 5) : 0;
    if (
      this.state === 'playing' &&
      this.inputEnabled &&
      !this.discardNextInputFrame &&
      !this.stalled &&
      !this.persistencePaused &&
      !document.hidden
    ) {
      for (let i = 0; i < steps && this.input.pendingCount < inputLimit; i++) {
        writeMoveInput(this.input.data, command);
        this.input.send();
      }
    }
    this.discardNextInputFrame = false;
    if (this.state === 'playing' && !this.persistencePaused)
      this.itemOperation.sendIfDue(now, (command) => room.send('itemCommand', command));
    this.animationMoving =
      this.inputEnabled &&
      !this.persistencePaused &&
      !document.hidden &&
      (command.moveX !== 0 || command.moveZ !== 0);
    return buildRoomFrame(room, this.definition.itemCatalog, this.motionRevision, {
      predictor: this.predictor,
      ownPosition: this.simulation.pose(),
      ownState: this.physics!.getState(),
      animations: this.animationBuffer,
      motionEnabled:
        !this.persistencePaused && !this.stalled && !this.waitingResync && !document.hidden,
      ownInputEnabled: this.inputEnabled,
      patchAgeMs: now - this.lastPatchAt,
    });
  }
  private lastNeutralAt = 0;
  private setWaiting() {
    if (this.state !== 'waiting') this.setState('waiting');
    this.areaWaiting = true;
  }
  private authoritativeDisplay(): { entities: DisplayEntity[]; ownId?: string } {
    const room = this.room;
    if (!room?.state?.players) return { entities: room ? [] : this.preview() };
    return buildRoomFrame(room, this.definition.itemCatalog, this.motionRevision);
  }
  preview(): DisplayEntity[] {
    return [];
  }
  get itemPending() {
    return !!this.itemOperation.current;
  }
  get worldPaused() {
    return this.persistencePaused;
  }
  takeWorldSounds(now: number, active = true) {
    return this.worldSounds.drain(
      now,
      active && this.soundActive && this.state === 'playing' && !document.hidden,
    );
  }
  setSoundActive(active: boolean): void {
    this.soundActive = active;
    if (!active) this.worldSounds.suspend();
  }
  get gameplayInputEnabled(): boolean {
    return (
      this.state === 'playing' && this.inputEnabled && !this.stalled && !this.persistencePaused
    );
  }
  /** Eyes follow the collision controller, never the SDK's decorative correction offset. */
  ownPhysicalPosition(): Vec3 | undefined {
    if (this.simulation && this.physics) return this.physics.getState().position;
    const room = this.room;
    const own = room?.state.players.get(room.sessionId);
    return own ? { x: own.x, y: own.y, z: own.z } : undefined;
  }
  overlayBlocked(from: Vec3, to: Vec3, targetId?: string): boolean {
    const hit = this.physics?.surfaceRay(from, to);
    return (
      !!hit &&
      (targetId === undefined || hit.entityId !== targetId) &&
      Math.hypot(hit.point.x - from.x, hit.point.y - from.y, hit.point.z - from.z) <
        Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) - 0.08
    );
  }
  /** Static preview consumers must verify the hit against explicit catalog ground IDs. */
  staticPlacementSurface(from: Vec3, to: Vec3) {
    return this.physics?.surfaceRay(from, to);
  }
  get storageUnavailable() {
    return this.room?.state.pauseReason === 'STORAGE_UNAVAILABLE';
  }
  itemAction(action: ItemAction) {
    if (
      !this.accountId ||
      !this.room ||
      this.state !== 'playing' ||
      this.itemOperation.current ||
      this.persistencePaused
    )
      return;
    const command: ItemCommand = {
      operationId: crypto.randomUUID(),
      worldEpoch: this.info.worldEpoch,
      action,
    };
    this.itemOperation.begin(command, this.accountId);
    this.liveItemOperation = command.operationId;
    this.onInventoryChange?.();
  }
  placement(
    typeId: string,
    from: Vec3,
    to: Vec3,
    rotation: ItemPose['rotation'],
  ): { pose?: ItemPose; error?: ItemError } {
    const types = this.definition.itemCatalog.types;
    if (!Object.hasOwn(types, typeId)) return { error: 'ITEM_UNAVAILABLE' };
    const hit = this.physics?.surfaceRay(from, to);
    if (!hit) return { error: 'NO_SUPPORT' };
    const n = hit.normal;
    const radius = itemSupportDistance(types[typeId], rotation, {
      x: -n.x,
      y: -n.y,
      z: -n.z,
    });
    const pose = {
      position: {
        x: hit.point.x + n.x * (radius + 0.015),
        y: hit.point.y + n.y * (radius + 0.015),
        z: hit.point.z + n.z * (radius + 0.015),
      },
      rotation,
    };
    return { pose, error: this.physics?.checkPlacement(typeId, pose) };
  }

  neutral(): void {
    if (
      !this.input ||
      this.input.pendingCount >= MAX_INPUT_QUEUE ||
      this.state !== 'playing' ||
      this.stalled
    )
      return;
    writeMoveInput(this.input.data, NEUTRAL_INPUT);
    this.input.send();
  }
  /** Pause local controls independently of the connection, e.g. during GPU recovery. */
  setInputEnabled(enabled: boolean): void {
    if (this.inputEnabled === enabled) return;
    this.diagnosticHistory.event('input.enabled', { inputEnabled: enabled });
    if (!enabled) this.neutral();
    this.inputEnabled = enabled;
    if (!enabled) this.onControlInterruption?.();
    this.motionRevision++;
    this.resetPrediction();
    this.discardNextInputFrame = true;
    if (!enabled && this.room && this.state === 'playing') {
      // A neutral command alone sits behind any in-flight input. Clear that queue too.
      this.waitingResync = true;
      this.room.send('resync');
    }
  }
  busTravelStatus(): { pending: boolean; remainingMs: number } {
    return {
      pending: this.busRequest.pending || this.respawnRequest.pending,
      remainingMs: Math.max(this.busRequest.remainingMs(), this.respawnRequest.remainingMs()),
    };
  }
  /** Поездка с конкретной платформы до целевой платформы по выбранному рейсу; итог придёт в `onBusTravelResult`. */
  busTravel(
    fromPlatformId: string,
    toPlatformId: string,
    routeId: string,
    directionIndex: number,
  ): boolean {
    const status = this.busTravelStatus();
    if (
      !this.room ||
      this.state !== 'playing' ||
      !this.inputEnabled ||
      status.pending ||
      status.remainingMs > 0
    )
      return false;
    this.actionId++;
    this.busRequest.begin(this.actionId, 21000, () => {
      this.onNotice('Ответ на поездку не получен. Проверьте связь и попробуйте снова.');
      this.onBusTravelResult?.({ requestId: 0, ok: false });
    });
    this.save();
    this.room.send('requestBusTravel', {
      requestId: this.actionId,
      worldEpoch: this.info.worldEpoch,
      fromPlatformId,
      toPlatformId,
      routeId,
      directionIndex,
    } satisfies BusTravelRequest);
    return true;
  }
  respawnStatus(): { pending: boolean; remainingMs: number } {
    return {
      pending: this.respawnRequest.pending,
      remainingMs: this.respawnRequest.remainingMs(),
    };
  }
  reactionStatus(): { pending: boolean; remainingMs: number; available: boolean } {
    return {
      pending: this.reactionRequest.pending,
      remainingMs: this.reactionRequest.remainingMs(),
      available: this.state === 'playing' && this.inputEnabled && !this.stalled,
    };
  }

  animationStatus() {
    this.animationRequest.expire(performance.now());
    const player = this.room?.state?.players?.get(this.room.sessionId);
    const presentation =
      player && this.animationBuffer.sample(player.entityId, this.room!.clock.serverNow());
    const playback = presentation?.animation;
    const definition = findAnimation(playback?.animationId);
    const busy =
      this.animationRequest.remainingMs() > 0 ||
      (!!definition &&
        !!playback &&
        playback.displayTick < playback.startedAtTick + (definition.cooldownMs * TICK_RATE) / 1000);
    const state = player && this.simulation ? this.physics?.getState() : undefined;
    return {
      available: this.state === 'playing' && this.inputEnabled && !this.stalled,
      pending: !!this.animationRequest.pending,
      accepted: this.animationRequest.accepted,
      busy,
      grounded: state?.grounded ?? false,
      moving: this.animationMoving || (!!state && isPlayerMoving(state.velocity)),
      paused: this.persistencePaused,
      message: this.animationRequest.message,
      skinId: resolveAvatarSkinId(player?.skinId),
    };
  }
  animate(animationId: AnimationId): void {
    const status = this.animationStatus();
    const definition = findAnimation(animationId);
    if (
      !definition ||
      animationSkinSupport(definition, status.skinId) === 'unavailable' ||
      !status.available ||
      status.pending ||
      status.busy ||
      status.paused ||
      !status.grounded ||
      (definition.mode === 'fullBody' && status.moving) ||
      document.hidden
    )
      return;
    const player = this.room!.state.players.get(this.room!.sessionId)!;
    this.actionId++;
    this.animationRequest.begin(
      this.actionId,
      animationId,
      player.animationSequence,
      performance.now(),
    );
    this.save();
    this.room!.send('requestAnimation', {
      requestId: this.actionId,
      worldEpoch: this.info.worldEpoch,
      animationId,
    } satisfies AnimationRequest);
  }
  react(reactionId: string): void {
    const status = this.reactionStatus();
    if (
      !status.available ||
      status.pending ||
      status.remainingMs > 0 ||
      !findReaction(reactionId) ||
      document.hidden
    )
      return;
    this.actionId++;
    this.reactionRequest.begin(this.actionId, 5000, () => {
      this.onNotice('Ответ на реакцию не получен. Проверьте связь и попробуйте снова.');
    });
    this.save();
    this.room!.send('requestReaction', {
      requestId: this.actionId,
      worldEpoch: this.info.worldEpoch,
      reactionId,
    } satisfies ReactionRequest);
  }
  commands(): readonly CommandHelpEntry[] | undefined {
    if (this.commandCatalog) return this.commandCatalog;
    if (!this.room || this.state !== 'playing') return undefined;
    const now = performance.now();
    if (now - this.commandCatalogRequestedAt >= 1000) {
      this.commandCatalogRequestedAt = now;
      this.room.send('requestCommands');
    }
    return undefined;
  }

  private forgetCommandCatalog(): void {
    const had = this.commandCatalog !== undefined;
    this.commandCatalog = undefined;
    this.commandCatalogRequestedAt = -Infinity;
    if (had) this.onCommandCatalog?.();
  }

  chatStatus(): { pending: boolean; remainingMs: number; available: boolean; keepOpen: boolean } {
    return {
      pending: this.chatRequest.pending,
      remainingMs: this.chatRequest.remainingMs(),
      available:
        this.state === 'playing' && this.inputEnabled && !this.stalled && !this.persistencePaused,
      // Prediction can stall one frame before the connection state becomes `waiting`.
      keepOpen: this.state === 'waiting' || (this.state === 'playing' && this.stalled),
    };
  }

  /** The local request receipt does not wait for server delivery. */
  sendChat(value: string): number | undefined {
    const status = this.chatStatus();
    const text = normalizeChatText(value);
    const command = text?.startsWith('/');
    if (
      !status.available ||
      status.pending ||
      (!command && status.remainingMs > 0) ||
      !text ||
      document.hidden
    )
      return undefined;
    this.actionId++;
    this.pendingChatCommand = !!command;
    this.chatRequest.begin(this.actionId, 5000, () => {
      this.onNotice('Ответ на сообщение не получен. Проверьте связь и попробуйте снова.');
    });
    this.save();
    this.room!.send('requestChat', {
      requestId: this.actionId,
      worldEpoch: this.info.worldEpoch,
      text,
    } satisfies ChatRequest);
    return this.actionId;
  }

  respawn(): void {
    const status = this.respawnStatus();
    if (
      !this.room ||
      this.state !== 'playing' ||
      !this.inputEnabled ||
      status.pending ||
      status.remainingMs > 0
    )
      return;
    this.actionId++;
    this.respawnRequest.begin(this.actionId, 21000, () => {
      this.onNotice('Ответ на возврат не получен. Проверьте связь и попробуйте снова.');
    });
    this.save();
    this.room.send('requestRespawn', {
      requestId: this.actionId,
      worldEpoch: this.info.worldEpoch,
    });
  }
  leave(message?: string): Promise<void> {
    this.voice?.leave();
    return this.connection.leave(message);
  }
  private save(): void {
    this.connection.save(this.actionId);
  }
  private cleanup(preserveRecovery = false): void {
    this.voice?.drop();
    if (preserveRecovery) this.serverLost = true;
    else this.connection.reset();
    this.cancelPublication();
    if (this.diagnosticPause) {
      const pause = this.diagnosticPause;
      const ended = performance.now();
      this.diagnosticHistory.measure(
        'prediction.pause',
        pause.atMs,
        ended,
        {
          ...pause.fields,
          reason: pause.reason,
          blockedBy: pause.blockedBy,
          waitReason: pause.waitReason,
          to: 'cleanup',
          ...resyncFields(pause),
        },
        'async-elapsed',
        pause.frameId,
        true,
      );
      this.diagnosticPause = undefined;
    }
    this.trackWait(undefined, performance.now());
    this.forgetCommandCatalog();
    this.worldSounds.clear();
    this.pendingSpawnSound = false;
    this.liveItemOperation = undefined;
    this.respawnRequest.cancel();
    this.busRequest.cancel();
    this.reactionRequest.cancel();
    this.animationRequest.clear();
    this.animationBuffer.clear();
    this.animationMoving = false;
    this.chatRequest.cancel();
    this.inventory = { slots: [] };
    this.itemOperation.reset();
    this.staticOperation.reset();
    this.removalOperation.reset();
    this.layoutProfile?.reset();
    this.openedStaticActions.clear();
    this.layoutPauseStarted = undefined;
    this.pendingLayoutAck = undefined;
    this.persistencePaused = false;
    this.hasAuthoritativeWorldState = false;
    this.weatherSnapPending = true;
    if (!preserveRecovery) {
      this.setWeather(DEFAULT_WEATHER, true);
    }
    this.onInventoryChange?.();
    this.respawnRequest.reset();
    this.busRequest.reset();
    this.reactionRequest.reset();
    this.animationRequest.reset();
    this.chatRequest.reset();
    this.predictor?.dispose();
    this.predictor = undefined;
    this.simulation = undefined;
    this.input = undefined;
    this.room = undefined;
    this.preparationConfirmed = false;
    this.physics?.clear();
    this.streamer?.trackNearCover(false);
    if (this.visualArea)
      this.streamer?.setPreview(this.visualArea.center, this.visualArea.drawRadius);
    this.plan = undefined;
    this.planAcknowledged = undefined;
    this.planFailed = undefined;
    this.savedSpawnPending = false;
    this.resumeRevision = undefined;
    this.history.clear();
    this.areaWaiting = false;
    this.waitingTarget = undefined;
    this.resyncTick = undefined;
    this.interpolation.clear();
    this.stalled = false;
    this.waitingResync = false;
    this.resetFrameMeasurements('session-cleanup');
  }
  /** Start a fresh visible-frame sample window after changing the render configuration. */
  resetFrameMeasurements(reason = 'requested'): void {
    this.diagnosticHistory.event('hud.reset', { reason, count: this.frames.length });
    this.frames.length = 0;
    this.frameWarmupMs = 0;
  }
  /** Raw visible frame clock, including preparation and input pauses; independent of HUD warmup. */
  frameHistory(): { firstSequence: number; samples: number[] } {
    const count = Math.min(this.visibleFrameCount, this.visibleFrameIntervals.length);
    const first = this.visibleFrameCount - count;
    return {
      firstSequence: first + 1,
      samples: Array.from(
        { length: count },
        (_, index) =>
          this.visibleFrameIntervals[(first + index) % this.visibleFrameIntervals.length],
      ),
    };
  }
  /** Small observation for route controls; avoids serializing thousands of static records. */
  motionSnapshot() {
    const own = this.room?.state.players.get(this.room.sessionId);
    const predicted = this.ownPhysicalPosition();
    return {
      connection: this.state,
      predicted: predicted ? { position: predicted } : null,
      authoritative: own ? { position: { x: own.x, y: own.y, z: own.z } } : null,
      rttMs: this.room?.clock.smoothedRtt() ?? 0,
      pendingInputs: this.input?.pendingCount ?? 0,
    };
  }
  correctionHistory(): { firstSequence: number; samples: number[] } {
    return {
      firstSequence: this.correctionCount - this.corrections.length + 1,
      samples: [...this.corrections],
    };
  }
  get occupancy(): number {
    return this.room?.state?.occupancy ?? 0;
  }
  get playerCount(): number {
    return this.room?.state?.players?.size ?? 0;
  }
  diagnostics() {
    const room = this.room;
    const self = room?.state?.players?.get(room.sessionId);
    return {
      connection: this.state,
      worldTimeMs: this.worldTimeMs(),
      worldHour: this.currentHour(),
      dayClock: this.dayClock,
      weather: this.weather,
      worldEpoch: room?.state?.worldEpoch ?? this.info?.worldEpoch,
      sessionId: room?.sessionId,
      playerCount: this.playerCount,
      occupancy: room?.state?.occupancy ?? 0,
      serverTick: room?.state?.serverTick ?? 0,
      serverStepMs: room?.state?.stepMs ?? 0,
      rttMs: room?.clock.smoothedRtt() ?? 0,
      frameP95Ms: this.frames.length ? percentile(this.frames, 0.95) : null,
      frameSampleCount: this.frames.length,
      warmingUp:
        this.state === 'playing' && (this.frameWarmupMs < 60_000 || this.frames.length === 0),
      lastCorrection: { sequence: this.correctionCount, magnitude: this.corrections.at(-1) ?? 0 },
      renderedItemPosition:
        room?.state?.items?.size && this.predictor
          ? interpolatedPosition(this.predictor, room.state.items.values().next().value!)
          : null,
      correctionP95: percentile(this.corrections, 0.95),
      correctionMax: Math.max(0, ...this.corrections),
      correctionCount: this.correctionCount,
      pendingInputs: this.input?.pendingCount ?? 0,
      lastAck: this.input?.lastProcessed ?? 0,
      stalled: this.stalled,
      streamingGate: this.strictStreamingGate ? 'strict' : 'movement',
      waitReason: this.waitReason,
      waitMs: this.waitMs,
      areaWaiting: this.areaWaiting || !!this.plan,
      areaProblem: this.areaProblem,
      waitingTarget: this.waitingTarget,
      publication: {
        mapVersion: this.info?.mapVersion,
        layoutRevision: this.info?.layoutRevision,
        layoutHash: this.info?.layoutHash,
      },
      staticPlacementPending: this.staticOperation.current,
      staticRemovalPending: this.removalOperation.current,
      plan: this.plan,
      areaResults: this.planResults.slice(),
      streaming: this.streamer?.diagnostics(),
      physics: this.physics?.staticDiagnostics() ?? {
        entities: 0,
        references: 0,
        buildings: { instances: 0, assets: 0, shapes: 0, references: 0 },
        bodies: 0,
        items: 0,
        remotePlayers: 0,
      },
      predictionWorlds: this.predictionWorlds,
      layoutTransitions: this.layoutTransitions.slice(),
      layoutPredictionBlocked: this.layoutPredictionBlocked,
      layoutPredictionPauses: this.layoutPauseSamples.slice(),
      layoutPredictionPauseActiveMs:
        this.layoutPauseStarted === undefined ? 0 : performance.now() - this.layoutPauseStarted,
      snapshotLayoutRevision: room?.state?.layoutRevision,
      snapshotLayoutAppliedTick: room?.state?.layoutAppliedTick,
      preparationConfirmed: this.preparationConfirmed,
      waitingResync: this.waitingResync,
      historyInputs: this.history.size,
      historyMaxAgeMs: this.history.maxAgeMs(performance.now()),
      historyCells: [...this.history.cells()],
      historyPeak: this.history.peak,
      predictionPauses: this.predictionPauses,
      preparations: this.preparations.slice(),
      replaySteps: this.history.replaySteps,
      inputEnabled: this.inputEnabled,
      respawn: this.respawnStatus(),
      reaction: this.reactionStatus(),
      animation: this.animationStatus(),
      animationBuffers: this.animationBuffer.size,
      displayAnimations: room?.state?.players
        ? Array.from(room.state.players.values(), (player) => ({
            entityId: player.entityId,
            ...this.animationBuffer.sample(
              player.entityId,
              animationDisplayTime(room, player === self),
            )?.animation,
          }))
        : [],
      chat: this.chatStatus(),
      mapVersion: this.info?.mapVersion,
      simulationConfigHash: this.info?.simulationConfigHash,
      authoritative: self ? toPlayerState(self) : null,
      predicted: self && this.simulation ? this.physics?.getState() : null,
      ...this.interpolation.diagnostics(this.predictor, self?.entityId),
      items: room?.state?.items ? Array.from(room.state.items.values(), toItemState) : [],
      inventory: this.inventory,
      itemPending: !!this.itemOperation.current,
      storagePaused: this.persistencePaused,
      entities: room?.state?.players ? Array.from(room.state.players.values(), toPlayerState) : [],
    };
  }
  dispose(): void {
    this.cleanup();
    this.releaseWorldContext();
    this.verifiedBytes.dispose();
  }
}
