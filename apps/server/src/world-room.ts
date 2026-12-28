import { LiveStaticPlacement, type LayoutPublications } from './layout/live.js';
import type { ServerPlacementCatalog } from './layout/placement-catalog.js';
import type { Pool } from 'pg';
import { ItemStore } from './items/store.js';
import type { WorldOwnership } from './world-ownership.js';
import { ItemRuntime } from './items/runtime.js';
import { PlayerPositionRuntime } from './players/position-runtime.js';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DurationMetric } from './metrics.js';
import {
  buildPreparation,
  markPreparationReady,
  preparationAfterLayoutChange,
  type PreparationRequest,
} from './room/area-preparation.js';
import { WorldProjection } from './room/world-projection.js';
import { DynamicInterest } from './interest.js';
import { deliverWorldSound } from './sounds.js';
import {
  CloseCode,
  Room,
  ServerError,
  type Client,
  type StepContext,
  type AuthContext,
} from '@colyseus/core';
import {
  BUS_STOP_SERVER_RANGE,
  type VoiceAccess,
  type VoiceRequest,
  busPlatformById,
  busTripsFrom,
  parseBusTravelRequest,
  type BusNetwork,
  MAX_PLAYERS,
  matchingCatalogVersions,
  type ContentCatalogVersions,
  parseAreaFailed,
  parsePlaceStaticRequest,
  type StaticPlacementError,
  parseRemoveStaticRequest,
  type StaticRemovalError,
  parseItemCommand,
  type ItemResult,
  ITEM_GIVE_COOLDOWN_MS,
  MAX_INPUT_QUEUE,
  DAY_LENGTH_MS,
  PATCH_RATE,
  PLAYER_COLORS,
  PROFILE_COLORS,
  resolveProfileColor,
  PREPARE_TIMEOUT_MS,
  PROTOCOL_VERSION,
  RECONNECT_SECONDS,
  RESPAWN_COOLDOWN_MS,
  TICK_RATE,
  NEUTRAL_INPUT,
  speedPercentFromScale,
  worldNeighborhood,
  type LayoutChanged,
  type LayoutApplied,
  type AreaResult,
  type Vec3,
  normalizeChatText,
  findAvatarSkin,
  findAnimation,
  isGroundAnimation,
  DEFAULT_AVATAR_SKIN,
  type ActionResult,
  type ErrorCode,
  type WorldDefinition,
  type WorldManifest,
  type WorldSoundEvent,
} from '@su/contracts';
import { MoveInputSchema, readMoveInput, WorldState } from '@su/protocol';
import { createAuthoritativeWorld, type AuthoritativeWorld } from '@su/simulation/server';
import type { AccountHttp } from './accounts/http.js';
import type { AuthenticatedAccount } from './accounts/store.js';
import {
  commandCatalog,
  commandHelp,
  parseChatCommand,
  giveFailureMessage,
  type ChatCommand,
} from './chat-commands.js';
import { ActionLedger, rememberResult } from './gameplay/action-ledger.js';
import { InputCatchUp } from './gameplay/input-catch-up.js';
import { WorldClock } from './gameplay/world-clock.js';
import { WorldWeatherControl } from './gameplay/world-weather.js';
import { PlayerActivities, cancelAnimation } from './gameplay/player-activities.js';
import type { PlayerSession as Session, ClientAction } from './room/session.js';

import type { VoiceMedia } from './voice/media.js';
import { VoiceRoom } from './voice/voice-room.js';
import { publishDenial } from './voice/policy.js';

const MAX_CONSECUTIVE_TICK_FAILURES = 3;

export interface WorldRoomOptions {
  media: VoiceMedia;
  catalogVersions: ContentCatalogVersions;
  layouts?: LayoutPublications;
  placementCatalog?: ServerPlacementCatalog;
  ownership?: WorldOwnership;
  itemStore?: ItemStore;
  definition: WorldDefinition;
  manifest: WorldManifest;
  reconnectSeconds?: number;
  prepareTimeoutMs?: number;
  layoutPreparationTimeoutMs?: number;
  accounts?: AccountHttp;
  pool: Pool;
  testDiagnostics?: boolean;
  itemCreationEnabled?: boolean;
  /** Автобусы мира (выбранные маршруты); без них поездки отклоняются как COMMAND_DISABLED. */
  busNetwork?: BusNetwork;
}

/** Coordinates connections, world preparation and replication; gameplay rules live in gameplay/. */
export class WorldRoom extends Room<{ state: WorldState; input: MoveInputSchema }> {
  private catalogVersions: ContentCatalogVersions = {};
  state = new WorldState();
  maxClients = MAX_PLAYERS;
  autoDispose = false;
  maxMessagesPerSecond = 180;
  inputs = this.defineInput(MoveInputSchema, {
    bufferMaxSize: MAX_INPUT_QUEUE,
    sanitize(input) {
      // Keep valid raw axes intact: the delta decoder retains them between
      // packets. Cross-axis normalization belongs to the copied command below.
      if (!Number.isFinite(input.moveX) || Math.abs(input.moveX) > 100) input.moveX = 0;
      if (!Number.isFinite(input.moveZ) || Math.abs(input.moveZ) > 100) input.moveZ = 0;
    },
  });
  private world!: AuthoritativeWorld;
  private projection!: WorldProjection;
  private interest!: DynamicInterest;
  private voice!: VoiceRoom;
  private media!: VoiceMedia;
  private readonly voiceSelectionTime = new DurationMetric();
  private moderationWrites = new Map<string, Promise<void>>();
  private manifest!: WorldManifest;
  private definition!: WorldDefinition;
  private busNetwork?: BusNetwork;
  private items!: ItemRuntime;
  private positions!: PlayerPositionRuntime;
  private stopping = false;
  private consecutiveTickFailures = 0;
  private lastPositionCapture = 0;
  private readonly positionSpawns = {
    saved: 0,
    default: 0,
    fallbacks: {} as Record<string, number>,
  };
  private itemRequests = 0;
  private readonly dayClock = new WorldClock(this.state);
  private readonly weather = new WorldWeatherControl(this.state);
  private staticPlacement?: LiveStaticPlacement;
  private layoutTransition?: {
    pending: Set<string>;
    changed: Set<string>;
    deadline: number;
    startedAt: number;
  };
  private layoutFailureReported = false;
  private shutdown?: Promise<void>;
  private sessions = new Map<string, Session>();
  private guestCounter = 0;
  private reconnectSeconds = RECONNECT_SECONDS;
  private prepareTimeoutMs = PREPARE_TIMEOUT_MS;
  private stepSamples: number[] = [];
  private disposed = false;
  private readonly stepHistogram = new Uint32Array(1001);
  private accounts?: AccountHttp;
  private itemCreationEnabled = true;
  private accountPlayers = new Map<string, string>();
  private measuredSteps = 0;
  private maxStepMs = 0;
  private resyncs = 0;
  private soundSequence = 0;

  private readonly physicsTime = new DurationMetric();
  private readonly selectionTime = new DurationMetric();
  private readonly publicationTime = new DurationMetric();
  private readonly cycleTime = new DurationMetric();
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 10 });
  private pendingCycleMs: number | undefined;
  private testDiagnostics = false;
  private readonly publications: {
    tick: number;
    entities: { entityId: string; x: number; z: number }[];
  }[] = [];

  async onCreate(options: WorldRoomOptions): Promise<void> {
    this.catalogVersions = options.catalogVersions;
    this.manifest = options.manifest;
    this.definition = options.definition;
    this.busNetwork = options.busNetwork;
    this.interest = new DynamicInterest(options.manifest.grid);
    this.media = options.media;
    this.voice = new VoiceRoom(this.media, {
      player: (id) => {
        const session = this.sessions.get(id);
        return session?.connected && !session.plan ? this.state.players.get(id) : undefined;
      },
      visible: (listener, speaker) => this.interest.isVisible(listener, speaker),
      access: (id) => this.voiceAccess(id),
      send: (id, event) => this.clients.getById(id)?.send('voice', event),
      active: (id, active) => {
        const player = this.state.players.get(id);
        if (player) player.voiceActive = active;
      },
    });
    this.media.onUnavailable = () => this.voice.close(true);
    this.testDiagnostics = options.testDiagnostics ?? false;
    this.loopDelay.enable();
    this.reconnectSeconds = options.reconnectSeconds ?? RECONNECT_SECONDS;
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
    this.accounts = options.accounts;
    this.itemCreationEnabled = options.itemCreationEnabled ?? true;
    this.state.worldEpoch = options.ownership?.epoch ?? randomUUID();
    this.state.dayStartPhaseMs = Math.floor(
      ((Date.now() % DAY_LENGTH_MS) + DAY_LENGTH_MS) % DAY_LENGTH_MS,
    );
    this.state.protocolVersion = PROTOCOL_VERSION;
    this.state.layoutRevision = options.layouts?.current.snapshot.revision ?? 1;
    this.state.mapVersion = options.manifest.mapVersion;
    this.state.simulationConfigHash = options.manifest.simulationConfigHash;
    this.seatReservationTimeout = 10;
    this.setPatchRate(1000 / PATCH_RATE);
    await this.setPrivate(true);
    this.world = await createAuthoritativeWorld({ ...options.definition, initialItems: [] });
    this.projection = new WorldProjection(this.state, this.interest, this.world);
    this.items = new ItemRuntime(
      options.itemStore ?? new ItemStore(options.pool, options.definition, this.state.worldEpoch),
      this.world,
      () => this.persistenceStatus(),
      (event) => {
        if (event.kind === 'place') this.world.suppressImpacts(event.entityId, 0.25);
        this.publishWorldSound(event);
      },
    );
    try {
      await this.items.initialize();
      this.positions = new PlayerPositionRuntime({
        pool: options.pool,
        worldId: options.definition.worldId,
        writeEpoch: this.state.worldEpoch,
        isAccountActive: (accountId) => this.accountPlayers.has(accountId),
        onOwnershipLost: () => {
          void this.shutdownWorld().catch((error) => console.error('World ownership lost', error));
          for (const client of [...this.clients]) this.fail(client, 'WORLD_NOT_READY');
        },
      });
    } catch (error) {
      await this.positions?.close().catch(() => {});
      await this.items.store.close();
      this.loopDelay.disable();
      this.world.dispose();
      throw error;
    }
    // Seeding through the ownership transaction can advance the candidate revision.
    this.state.layoutRevision = options.layouts?.current.snapshot.revision ?? 1;
    if (options.layouts) {
      this.staticPlacement = new LiveStaticPlacement(
        options.layouts,
        this.items,
        this.world,
        this.state.worldEpoch,
        (operationId, changedCellIds) => this.layoutChanged(operationId, changedCellIds),
        () => this.neutralAll(),
        options.placementCatalog,
        options.layoutPreparationTimeoutMs,
      );
      await this.staticPlacement.initialize();
    }
    this.onMessage('voice', (client, value: unknown) => {
      if (
        !value ||
        typeof value !== 'object' ||
        !('reqId' in value) ||
        !Number.isSafeInteger(value.reqId)
      )
        return;
      const request = value as VoiceRequest;
      if (this.sessions.get(client.sessionId)?.transport !== client) return;
      void this.voice.request(client.sessionId, request).then(
        (answer) => client.send('voice', { ...answer, reqId: request.reqId }),
        (error) => {
          const code =
            error instanceof Error && /^[A-Z_]{1,32}$/.test(error.message)
              ? error.message
              : 'INVALID_INPUT';
          client.send('voice', { type: 'error', reqId: request.reqId, code });
        },
      );
    });
    this.onMessage('placeStatic', (client, request: unknown) => {
      void this.placeStatic(client, request);
    });
    this.onMessage('removeStatic', (client, request: unknown) => {
      void this.removeStatic(client, request);
    });
    this.projection.applyItems(this.world.getSnapshot().items);
    this.onMessage('itemCommand', (client, request: unknown) => {
      void this.itemCommand(client, request);
    });
    this.onMessage('inventoryRequest', (client) => {
      void this.sendInventory(client);
    });
    this.onMessage('requestArea', (client) => this.sendPlan(client));
    this.onMessage('areaReady', (client, data: unknown) => this.areaReady(client, data));
    this.onMessage('areaFailed', (client, data: unknown) => this.areaFailed(client, data));
    this.onMessage('layoutApplied', (client, data: unknown) => this.layoutApplied(client, data));
    this.onMessage('requestRespawn', (client, request: unknown) => this.respawn(client, request));
    this.onMessage('requestBusTravel', (client, request: unknown) =>
      this.busTravel(client, request),
    );
    this.onMessage('requestReaction', (client, request: unknown) => this.react(client, request));
    this.onMessage('requestAnimation', (client, request: unknown) => this.animate(client, request));
    this.onMessage('requestChat', (client, request: unknown) => this.chat(client, request));
    this.onMessage('requestCommands', (client) => this.sendCommandCatalog(client));
    this.onMessage('resync', (client) => {
      this.clearInput(client.sessionId);
      const session = this.sessions.get(client.sessionId);
      if (session) this.world.setInput(session.entityId, NEUTRAL_INPUT);
      client.send('resync', { serverTick: this.state.serverTick });
    });
    this.setFixedTimestep((context) => this.runTick(context), TICK_RATE);
    this.clock.setInterval(() => {
      for (const session of this.sessions.values())
        if (session.auth && session.auth.expiresAt <= Date.now())
          this.revokeAuthSession(session.auth.authSessionId);
    }, 1000);
  }

  /** Единое время игровых суток (мс) на базе монотонных серверных часов комнаты. */
  worldTimeMs(): number {
    return this.state.dayStartPhaseMs + this.clock.elapsedTime;
  }

  async onAuth(
    _client: Client,
    options: Record<string, unknown>,
    context: AuthContext,
  ): Promise<true | AuthenticatedAccount> {
    if (
      !options ||
      options.protocolVersion !== PROTOCOL_VERSION ||
      !matchingCatalogVersions(this.catalogVersions, options.catalogVersions) ||
      options.mapVersion !== this.state.mapVersion ||
      options.simulationConfigHash !== this.state.simulationConfigHash
    ) {
      throw new ServerError(4001, 'VERSION_MISMATCH');
    }
    if (!this.isReady()) throw new ServerError(503, 'WORLD_NOT_READY');
    if (options.accountMode === 'guest') {
      if (options.skinId !== undefined && !findAvatarSkin(options.skinId))
        throw new ServerError(4001, 'INVALID_SKIN');
      return true;
    }
    const token = this.accounts?.readToken(context.headers);
    if (options.accountMode !== 'account' && !token) {
      if (options.skinId !== undefined && !findAvatarSkin(options.skinId))
        throw new ServerError(4001, 'INVALID_SKIN');
      return true;
    }
    if (!this.accounts || !token) throw new ServerError(401, 'AUTH_REQUIRED');
    try {
      const account = await this.accounts.store.authenticate(token);
      if (!account) throw new ServerError(401, 'AUTH_REQUIRED');
      if (
        options.expectedAccountId !== undefined &&
        options.expectedAccountId !== account.accountId
      )
        throw new ServerError(401, 'ACCOUNT_CHANGED');
      return account;
    } catch (error) {
      if (error instanceof ServerError) throw error;
      throw new ServerError(503, 'ACCOUNTS_UNAVAILABLE');
    }
  }

  onJoin(client: Client, options: { skinId?: unknown; mapVersion?: string } = {}): void {
    if (!this.isReady()) throw new ServerError(503, 'WORLD_NOT_READY');
    const auth =
      typeof client.auth === 'object' && client.auth?.accountId
        ? (client.auth as AuthenticatedAccount)
        : undefined;
    // No await between the uniqueness check and claiming the slot: covers parallel joins and preparing players.
    if (auth && this.accountPlayers.has(auth.accountId))
      throw new ServerError(409, 'ACCOUNT_IN_USE');
    if (auth && (auth.expiresAt <= Date.now() || this.accounts?.wasRevoked(auth.authSessionId)))
      throw new ServerError(401, 'AUTH_REQUIRED');
    const ordinal = ++this.guestCounter;
    const usedColors = new Set([...this.sessions.values()].map((s) => s.color));
    this.sessions.set(client.sessionId, {
      entityId: `player-${randomUUID()}`,
      connected: true,
      actions: new ActionLedger(),
      catchUp: new InputCatchUp(),
      activities: new PlayerActivities(),
      auth,
      name: auth?.profile.displayName ?? `Гость ${ordinal}`,
      skinId: auth?.profile.skinId ?? findAvatarSkin(options.skinId)?.id ?? DEFAULT_AVATAR_SKIN,
      color:
        (auth
          ? (resolveProfileColor(auth.profile.colorId)?.hex ?? PROFILE_COLORS[0].hex)
          : undefined) ??
        PLAYER_COLORS.find((c) => !usedColors.has(c)) ??
        PLAYER_COLORS[ordinal % PLAYER_COLORS.length],
      lastRespawn: -Infinity,
      lastInput: { ...NEUTRAL_INPUT },
      areaResults: new Map(),
      initialSpawn: {
        stage: auth ? 'loading-position' : 'default',
        startedAt: performance.now(),
        deadline: performance.now() + this.prepareTimeoutMs,
      },
      transport: client,
      connectionPeriod: 1,
      appliedLayoutRevision: this.state.layoutRevision,
    });
    if (auth) this.accountPlayers.set(auth.accountId, client.sessionId);
    this.state.occupancy = this.sessions.size;
    this.interest.reset(client, this.sessions.get(client.sessionId)!.entityId);
    // Authentication can finish against the old publication immediately before commit.
    if (
      options.mapVersion &&
      options.mapVersion !== this.state.mapVersion &&
      this.staticPlacement
    ) {
      const p = this.staticPlacement.publications;
      client.send('layoutChanged', {
        operationId: 'join',
        previousLayoutRevision: p.previous?.snapshot.revision ?? this.state.layoutRevision,
        previousMapVersion: p.previous?.manifest.mapVersion ?? this.state.mapVersion,
        publication: p.info(this.state.worldEpoch),
        changedCellIds: [],
      } satisfies LayoutChanged);
    }
    const session = this.sessions.get(client.sessionId)!;
    if (auth) void this.loadPosition(client, session);
    else this.beginSpawnStage(client, session, 'default');
    void this.sendInventory(client);
  }

  private async loadPosition(client: Client, session: Session): Promise<void> {
    const result = await this.positions.loadForJoin(session.auth!.accountId);
    if (
      this.stopping ||
      this.sessions.get(client.sessionId) !== session ||
      !session.connected ||
      session.initialSpawn.stage !== 'loading-position'
    )
      return;
    if (
      session.auth!.expiresAt <= Date.now() ||
      this.accounts?.wasRevoked(session.auth!.authSessionId)
    ) {
      this.fail(client, 'AUTH_REQUIRED');
      return;
    }
    if (result.status === 'found') {
      const checked = this.world.checkPlayerSpawnPosition(result.snapshot.position);
      if (checked.ok) {
        this.beginSpawnStage(client, session, 'saved', result.snapshot.position);
        return;
      }
      this.recordPositionFallback(checked.reason);
    } else
      this.recordPositionFallback(
        result.status === 'missing'
          ? 'missing'
          : result.reason === 'timeout'
            ? 'read_timeout'
            : result.reason === 'invalid'
              ? 'invalid_record'
              : 'read_error',
      );
    this.beginSpawnStage(client, session, 'default');
  }

  private recordPositionFallback(reason: string): void {
    this.positionSpawns.fallbacks[reason] = (this.positionSpawns.fallbacks[reason] ?? 0) + 1;
  }

  private beginSpawnStage(
    client: Client,
    session: Session,
    stage: 'saved' | 'default',
    position?: Vec3,
  ): void {
    const startedAt = performance.now();
    session.initialSpawn = {
      stage,
      position: position && { ...position },
      startedAt,
      deadline: startedAt + this.prepareTimeoutMs,
    };
    this.createPlan(client, session, {
      reason: 'spawn',
      deadline: session.initialSpawn.deadline,
      position,
    });
  }

  private fallbackPosition(client: Client, session: Session, reason: string): void {
    if (session.initialSpawn.stage !== 'saved' || this.stopping) return;
    this.recordPositionFallback(reason);
    this.beginSpawnStage(client, session, 'default');
  }

  private sendPlan(client: Client): void {
    const session = this.sessions.get(client.sessionId);
    if (this.stopping || !session?.connected || session.transport !== client) return;
    const plan = session.plan;
    if (plan) client.send('prepareArea', plan.message);
    else
      this.createPlan(client, session, {
        reason: this.state.players.has(client.sessionId) ? 'layout' : 'spawn',
        deadline: performance.now() + this.prepareTimeoutMs,
      });
  }

  private createPlan(client: Client, session: Session, request: PreparationRequest): void {
    if (this.stopping) return;
    const decision = buildPreparation(
      {
        physics: this.world,
        manifest: this.manifest,
        worldEpoch: this.state.worldEpoch,
        layoutRevision: this.state.layoutRevision,
      },
      session,
      request,
      this.state.players.get(client.sessionId),
    );
    if (decision.kind === 'defer') return;
    if (decision.kind === 'fallback') {
      this.fallbackPosition(client, session, decision.reason);
      return;
    }
    if (session.plan) this.completePlan(client, session, false, 'PLAN_REPLACED');
    const { plan } = decision;
    if (request.reason === 'spawn') session.initialSpawn.position = { ...plan.message.position };
    session.plan = plan;
    this.voice.prepareArea(client.sessionId);
    this.clearInput(client.sessionId);
    this.world.setInput(session.entityId, NEUTRAL_INPUT);
    client.send('prepareArea', plan.message);
  }
  private areaReady(client: Client, value: unknown): void {
    const session = this.sessions.get(client.sessionId);
    if (
      this.stopping ||
      !session ||
      session.transport !== client ||
      !value ||
      typeof value !== 'object'
    )
      return;
    const data = value as Record<string, unknown>;
    if (
      data.worldEpoch !== this.state.worldEpoch ||
      data.mapVersion !== this.state.mapVersion ||
      data.layoutRevision !== this.state.layoutRevision
    ) {
      client.send('problem', {
        code: data.worldEpoch !== this.state.worldEpoch ? 'STALE_WORLD' : 'LAYOUT_CHANGED',
      });
      return;
    }
    if (typeof data.prepareId !== 'string') return;
    const previous = session.areaResults.get(data.prepareId);
    if (previous) {
      client.send('areaResult', previous);
      return;
    }
    const plan = session.plan;
    if (!plan || plan.message.prepareId !== data.prepareId) return;
    if (!markPreparationReady(plan, session, performance.now())) {
      this.expirePlan(client, session, 'PREPARE_TIMEOUT');
      return;
    }
    this.tryCompletePlan(client, session);
  }
  private areaFailed(client: Client, value: unknown): void {
    const data = parseAreaFailed(value);
    const session = this.sessions.get(client.sessionId);
    const plan = session?.plan?.message;
    if (
      this.stopping ||
      !data ||
      !session?.connected ||
      session.transport !== client ||
      !plan ||
      data.prepareId !== plan.prepareId ||
      data.worldEpoch !== plan.worldEpoch ||
      data.mapVersion !== plan.mapVersion ||
      data.layoutRevision !== plan.layoutRevision
    )
      return;
    if (plan.reason === 'spawn' && session.initialSpawn.stage === 'saved')
      this.fallbackPosition(client, session, 'area_unavailable');
  }
  private tryCompletePlan(client: Client, session: Session): void {
    const plan = session.plan;
    if (
      this.stopping ||
      !plan ||
      plan.readyAt === undefined ||
      !session.connected ||
      this.sessions.get(client.sessionId) !== session
    )
      return;
    if (
      session.auth &&
      (session.auth.expiresAt <= Date.now() ||
        this.accounts?.wasRevoked(session.auth.authSessionId))
    ) {
      this.expirePlan(client, session, 'AUTH_REQUIRED');
      return;
    }
    if (this.items.paused) return;
    const { reason, cellIds, requestId } = plan.message;
    if (performance.now() >= (plan.spawnDeadline ?? plan.deadline)) {
      this.expirePlan(client, session, 'PREPARE_TIMEOUT');
      return;
    }
    if (reason === 'reconnect' || reason === 'layout') {
      const player = this.state.players.get(client.sessionId);
      if (!player) {
        this.expirePlan(client, session, 'STALE_WORLD');
        return;
      }
      const position = { x: player.x, y: player.y, z: player.z };
      if (
        !worldNeighborhood(this.definition.bounds, this.manifest.grid, position).every((id) =>
          cellIds.includes(id),
        )
      ) {
        if (performance.now() < plan.deadline)
          this.createPlan(client, session, { reason, deadline: plan.deadline, position });
        else this.expirePlan(client, session, 'PREPARE_TIMEOUT');
        return;
      }
      if (reason === 'reconnect') {
        session.disconnectSnapshot = undefined;
        this.capturePosition(session);
      }
      this.completePlan(client, session, true);
      return;
    }
    const excludeId = reason === 'respawn' ? session.entityId : undefined;
    const checked = this.world.checkPlayerSpawnPosition(plan.message.position, excludeId);
    const saved = reason === 'spawn' && session.initialSpawn.stage === 'saved';
    if (!checked.ok && saved) {
      this.fallbackPosition(client, session, checked.reason);
      return;
    }
    const point = checked.ok
      ? plan.message.position
      : plan.busTravel
        ? this.world.findGroundSpawn([plan.message.position], excludeId)
        : this.world.findDefaultPlayerSpawn(excludeId);
    if (!point) return; // Retry only until this stage's fixed execution deadline.
    if (
      !worldNeighborhood(this.definition.bounds, this.manifest.grid, point).every((id) =>
        cellIds.includes(id),
      )
    ) {
      this.createPlan(client, session, {
        reason,
        deadline: plan.deadline,
        requestId,
        position: point,
        busTravel: plan.busTravel,
      });
      return;
    }
    // No await between the final geometry check and body creation: contenders serialize here.
    if (reason === 'respawn') {
      if (!this.world.respawnPlayerAtPosition(session.entityId, point)) {
        this.expirePlan(client, session, 'SPAWN_UNAVAILABLE');
        return;
      }
      session.lastRespawn = performance.now();
      session.lastInput = { ...NEUTRAL_INPUT };
      const projected = this.state.players.get(client.sessionId)!;
      cancelAnimation(projected, this.state.serverTick);
      this.projection.updateEntity(projected, this.world.getPlayerState(session.entityId)!);
    } else {
      const player = this.world.addPlayerAtPosition(session.entityId, point);
      if (!player) {
        if (saved) this.fallbackPosition(client, session, 'BLOCKED');
        return;
      }
      this.projection.addPlayer(client.sessionId, session, player);
      this.positionSpawns[saved ? 'saved' : 'default']++;
      session.initialSpawn.stage = 'spawned';
    }
    this.capturePosition(session);
    this.clearInput(client.sessionId);
    this.interest.refresh(client.sessionId);
    this.completePlan(client, session, true);
  }

  private rememberAction(
    client: Client | undefined,
    session: Session,
    requestId: number,
    ok: boolean,
    code?: ErrorCode,
  ): void {
    const result: ActionResult = {
      requestId,
      ok,
      ...(code ? { code } : {}),
      ...(ok || code === 'RATE_LIMITED'
        ? {
            retryAfterMs: Math.max(
              0,
              Math.ceil(RESPAWN_COOLDOWN_MS - (performance.now() - session.lastRespawn)),
            ),
          }
        : {}),
    };
    session.actions.remember(result);
    client?.send('actionResult', result);
  }
  private completePlan(
    client: Client | undefined,
    session: Session,
    ok: boolean,
    code?: ErrorCode,
  ): void {
    const plan = session.plan;
    if (!plan) return;
    session.plan = undefined;
    const { prepareId, worldEpoch, mapVersion, layoutRevision, requestId } = plan.message;
    if (ok)
      session.preparedLayout = { revision: layoutRevision, cellIds: [...plan.message.cellIds] };
    const result: AreaResult = {
      prepareId,
      worldEpoch,
      mapVersion,
      layoutRevision,
      ok,
      ...(code ? { code } : {}),
    };
    rememberResult(session.areaResults, prepareId, result);
    client?.send('areaResult', result);
    // A replacement still owns this client's layout transition and outstanding action.
    if (code === 'PLAN_REPLACED') return;
    this.finishClientLayout(client?.sessionId, session);
    if (requestId !== undefined) this.rememberAction(client, session, requestId, ok, code);
  }
  private expirePlan(client: Client, session: Session, code: ErrorCode): void {
    const reason = session.plan?.message.reason;
    if (
      reason === 'spawn' &&
      session.initialSpawn.stage === 'saved' &&
      (code === 'PREPARE_TIMEOUT' || code === 'SPAWN_UNAVAILABLE')
    ) {
      this.fallbackPosition(client, session, 'prepare_timeout');
      return;
    }
    this.completePlan(client, session, false, code);
    if (reason !== 'respawn') this.fail(client, code);
    this.layoutTransition?.pending.delete(client.sessionId);
    this.finishLayoutTransition();
  }

  private fail(client: Client, code: ErrorCode): void {
    client.send('problem', { code });
    // A server rejection is final and must not acquire a reconnect reservation.
    void client.leave(CloseCode.CONSENTED, code);
  }

  private clearInput(id: string): void {
    this.inputs.get(id).clear();
    this.sessions.get(id)?.catchUp.reset();
  }

  private runTick(ctx: StepContext): void {
    if (this.stopping) return;
    try {
      this.step(ctx);
      this.consecutiveTickFailures = 0;
    } catch (error) {
      const failures = ++this.consecutiveTickFailures;
      console.error('World tick failed', { roomId: this.roomId, tick: ctx.tick, failures, error });
      if (failures >= MAX_CONSECUTIVE_TICK_FAILURES) void this.closeAfterTickFailures();
    }
  }

  private async closeAfterTickFailures(): Promise<void> {
    try {
      await this.shutdownWorld();
    } catch (error) {
      console.error('World tick shutdown could not complete its final saves', error);
    }
    try {
      await this.disconnect(CloseCode.SERVER_SHUTDOWN);
    } catch (error) {
      console.error('World tick shutdown could not disconnect the room', error);
    }
  }

  private step(ctx: StepContext): void {
    if (this.pendingCycleMs !== undefined) this.cycleTime.record(this.pendingCycleMs);
    this.pendingCycleMs = undefined;
    const now = performance.now();
    if (this.layoutTransition && now >= this.layoutTransition.deadline) {
      for (const id of [...this.layoutTransition.pending]) {
        this.layoutTransition.pending.delete(id);
        const client = this.clients.getById(id);
        if (client) this.fail(client, 'PREPARE_TIMEOUT');
      }
      this.finishLayoutTransition();
    }
    for (const [id, session] of this.sessions) {
      const plan = session.plan;
      const client = this.clients.getById(id);
      if (plan && client && session.connected && now >= (plan.spawnDeadline ?? plan.deadline))
        this.expirePlan(
          client,
          session,
          plan.readyAt === undefined ? 'PREPARE_TIMEOUT' : 'SPAWN_UNAVAILABLE',
        );
    }
    if (this.items.paused) {
      for (const id of this.sessions.keys()) this.clearInput(id);
      return;
    }
    const start = performance.now();
    for (const [sessionId, session] of this.sessions) {
      const client = this.clients.getById(sessionId);
      const player = this.state.players.get(sessionId);
      if (
        client &&
        session.connected &&
        player &&
        !session.plan &&
        this.layoutTransition?.pending.has(sessionId) &&
        session.appliedLayoutRevision !== this.state.layoutRevision &&
        this.layoutNeedsPreparation(session, { x: player.x, y: player.y, z: player.z })
      )
        this.createPlan(client, session, {
          reason: 'layout',
          deadline: this.layoutTransition.deadline,
        });
      if (session.plan) {
        this.clearInput(sessionId);
        this.world.setInput(session.entityId, NEUTRAL_INPUT);
        if (client && session.connected && session.plan.readyAt !== undefined)
          this.tryCompletePlan(client, session);
        continue;
      }
      if (!this.state.players.has(sessionId)) continue;
      const input = this.inputs.get(sessionId);
      const catchingUp = session.connected && session.catchUp.step(input.size);
      // A stale burst without matching missed ticks still requires a clean restore.
      if (!catchingUp && input.size >= Math.min(MAX_INPUT_QUEUE, TICK_RATE / 4)) {
        this.clearInput(sessionId);
        this.resyncs++;
        client?.send('resync', { serverTick: this.state.serverTick });
      }
      const earlier = catchingUp ? input.next() : undefined;
      const late = earlier && readMoveInput(earlier);
      const command = session.connected ? input.next() : undefined;
      session.lastInput = command ? readMoveInput(command) : { ...NEUTRAL_INPUT };
      if (
        player &&
        isGroundAnimation(findAnimation(player.animationId)) &&
        (session.lastInput.moveX !== 0 ||
          session.lastInput.moveZ !== 0 ||
          (late && (late.moveX !== 0 || late.moveZ !== 0)))
      )
        cancelAnimation(player, this.state.serverTick);
      this.world.setInput(session.entityId, session.lastInput, late);
    }
    const physicsStart = performance.now();
    this.world.step(ctx.dt);
    this.physicsTime.record(performance.now() - physicsStart);
    const snapshot = this.world.getSnapshot();
    this.projection.applySnapshot(snapshot, this.state.serverTick + 1);
    this.state.serverTick++;
    this.staticPlacement?.recordSimulationTick(now);
    for (const impact of this.world.drainImpacts())
      this.publishWorldSound({ ...impact, kind: 'impact' });
    this.items.step(this.state.serverTick, snapshot.items);
    if (now - this.lastPositionCapture >= 5000) {
      this.lastPositionCapture = now;
      for (const session of this.sessions.values())
        if (session.connected && !session.disconnectSnapshot) this.capturePosition(session, true);
    }
    const duration = performance.now() - start;
    this.pendingCycleMs = duration;
    // Diagnostics update at the patch rate rather than churning a field at 60Hz.
    if (ctx.tick % 3 === 0) this.state.stepMs = duration;
    if (this.stepSamples.length === 3600) this.stepSamples.shift();
    this.stepSamples.push(duration);
    if (ctx.tick >= TICK_RATE * 60) {
      this.stepHistogram[Math.min(1000, Math.ceil(duration * 10))]++;
      this.measuredSteps++;
      this.maxStepMs = Math.max(this.maxStepMs, duration);
    }
  }

  private publishWorldSound(
    sound: Omit<WorldSoundEvent, 'worldEpoch' | 'eventId' | 'serverTick'>,
  ): void {
    const actorId =
      sound.actorId &&
      [...this.sessions].find(([, session]) => session.entityId === sound.actorId)?.[0];
    const event: WorldSoundEvent = {
      ...sound,
      actorId: actorId || undefined,
      worldEpoch: this.state.worldEpoch,
      eventId: `${this.state.worldEpoch}:${++this.soundSequence}`,
      serverTick: this.state.serverTick,
    };
    deliverWorldSound(
      event,
      this.clients.map((client) => {
        const session = this.sessions.get(client.sessionId);
        const player = this.state.players.get(client.sessionId);
        return {
          connected: !!session?.connected && !session.plan,
          position: player ? { x: player.x, y: player.y, z: player.z } : undefined,
          send: (message: WorldSoundEvent) => client.send('worldSound', message),
        };
      }),
    );
  }

  /** Exactly at state publication, using the most recent completed physical step. */
  onBeforePatch(): void {
    if (this.stopping || this.disposed) return;
    const start = performance.now();
    this.interest.refresh();
    this.selectionTime.record(performance.now() - start);
    const voiceStart = performance.now();
    if (this.media.available) this.voice.refresh();
    this.voiceSelectionTime.record(performance.now() - voiceStart);
    if (this.testDiagnostics) {
      this.publications.push({
        tick: this.state.serverTick,
        entities: [...this.state.items.values(), ...this.state.players.values()].map(
          ({ entityId, x, z }) => ({
            entityId,
            x,
            z,
          }),
        ),
      });
      if (this.publications.length > 120) this.publications.shift();
    }
  }

  override broadcastPatch(): boolean {
    const start = performance.now();
    try {
      return super.broadcastPatch();
    } finally {
      const ms = performance.now() - start;
      this.publicationTime.record(ms);
      if (this.pendingCycleMs !== undefined) this.pendingCycleMs += ms;
    }
  }

  /** All discrete actions share one request sequence and bounded result cache. */
  private beginAction(client: Client, request: unknown): ClientAction | undefined {
    const session = this.sessions.get(client.sessionId);
    if (!session) return;
    const admission = session.actions.begin(request, session.plan?.message);
    switch (admission.kind) {
      case 'invalid':
        client.send('problem', { code: 'INVALID_INPUT' });
        return;
      case 'pending':
        return;
      case 'prepare':
        client.send('prepareArea', admission.plan);
        return;
      case 'result':
        client.send('actionResult', admission.result);
        return;
    }
    const { requestId, worldEpoch } = admission;
    let code: ErrorCode | undefined;
    if (worldEpoch !== this.state.worldEpoch) code = 'STALE_WORLD';
    else if (
      this.items.paused ||
      session.plan ||
      !session.connected ||
      !this.state.players.has(client.sessionId)
    )
      code = 'WORLD_NOT_READY';
    return { session, requestId, code };
  }

  private finishAction(client: Client, session: Session, result: ActionResult): void {
    session.actions.remember(result);
    if (session.connected) this.clients.getById(client.sessionId)?.send('actionResult', result);
  }

  private respawn(client: Client, request: unknown): void {
    const action = this.beginAction(client, request);
    if (!action) return;
    const { session, requestId } = action;
    let { code } = action;
    if (!code && performance.now() - session.lastRespawn < RESPAWN_COOLDOWN_MS)
      code = 'RATE_LIMITED';
    if (code) this.rememberAction(client, session, requestId, false, code);
    else
      this.createPlan(client, session, {
        reason: 'respawn',
        deadline: performance.now() + this.prepareTimeoutMs,
        requestId,
      });
  }

  /**
   * Быстрая поездка: игрок стоит у `fromPlatformId`, и выбранное направление
   * маршрута идёт до `toPlatformId`. Перемещение — тот же план подготовки области, что и возврат на старт,
   * с общей перезарядкой; прибытие — на землю у платформы остановки назначения.
   */
  private busTravel(client: Client, request: unknown): void {
    const parsed = parseBusTravelRequest(request);
    if (!parsed) {
      client.send('problem', { code: 'INVALID_INPUT' });
      return;
    }
    const action = this.beginAction(client, request);
    if (!action) return;
    const { session, requestId } = action;
    let { code } = action;
    const network = this.busNetwork;
    const player = this.state.players.get(client.sessionId);
    const origin = network ? busPlatformById(network, parsed.fromPlatformId) : undefined;
    const target = network ? busPlatformById(network, parsed.toPlatformId) : undefined;
    let arrival: Vec3 | undefined;
    if (!code && !network) code = 'COMMAND_DISABLED';
    else if (!code && performance.now() - session.lastRespawn < RESPAWN_COOLDOWN_MS)
      code = 'RATE_LIMITED';
    // Конкретная платформа посадки рядом: соседняя остановка или встречная сторона не мешают.
    else if (
      !code &&
      (!player ||
        !origin ||
        Math.hypot(origin.platform.position[0] - player.x, origin.platform.position[1] - player.z) >
          BUS_STOP_SERVER_RANGE)
    )
      code = 'NOT_AT_BUS_STOP';
    else if (
      !code &&
      (!target ||
        !busTripsFrom(network!, parsed.fromPlatformId)
          .get(target.stop.id)
          ?.some(
            (trip) =>
              trip.routeId === parsed.routeId &&
              trip.directionIndex === parsed.directionIndex &&
              trip.toPlatformId === parsed.toPlatformId,
          ))
    )
      code = 'NO_BUS_ROUTE';
    if (!code) {
      arrival = this.world.findGroundSpawn(
        [{ x: target!.platform.position[0], z: target!.platform.position[1] }],
        session.entityId,
      );
      if (!arrival) code = 'SPAWN_UNAVAILABLE';
    }
    if (code) this.rememberAction(client, session, requestId, false, code);
    else
      this.createPlan(client, session, {
        reason: 'respawn',
        deadline: performance.now() + this.prepareTimeoutMs,
        requestId,
        position: arrival,
        busTravel: true,
      });
  }

  private react(client: Client, request: unknown): void {
    const action = this.beginAction(client, request);
    if (!action) return;
    const { session, requestId, code } = action;
    this.finishAction(client, session, {
      requestId,
      ...session.activities.react(
        this.state.players.get(client.sessionId),
        (request as { reactionId?: unknown }).reactionId,
        this.state.serverTick,
        code,
      ),
    });
  }

  private animate(client: Client, request: unknown): void {
    const action = this.beginAction(client, request);
    if (!action) return;
    const { session, requestId, code } = action;
    const actual = code ? undefined : this.world.getPlayerState(session.entityId);
    this.finishAction(client, session, {
      requestId,
      ...session.activities.animate(
        this.state.players.get(client.sessionId),
        actual,
        session.lastInput,
        (request as { animationId?: unknown }).animationId,
        this.state.serverTick,
        code,
        () => this.world.checkAnimationSpace(session.entityId),
      ),
    });
  }

  private chat(client: Client, request: unknown): void {
    const action = this.beginAction(client, request);
    if (!action) return;
    const { session, requestId, code } = action;
    const text = normalizeChatText((request as { text?: unknown }).text);
    const command = text && parseChatCommand(text, this.adminAccess(session) ? 'player' : 'admin');
    if (command) {
      void this.chatCommand(client, action, command);
      return;
    }
    this.finishAction(client, session, {
      requestId,
      ...session.activities.chat(
        this.state.players.get(client.sessionId),
        text,
        this.state.serverTick,
        code,
      ),
    });
  }

  /**
   * `@имя` в командах: игроки в мире, чьё имя совпадает без учёта регистра, иначе начинается с
   * запроса. Несколько совпадений — ошибка с подсказкой, а не случайный выбор.
   */
  private findPlayers(query: string): [sessionId: string, session: Session][] {
    const key = (name: string) => name.normalize('NFC').toLocaleLowerCase('ru');
    const wanted = key(query);
    const present = [...this.sessions].filter(([sessionId]) => this.state.players.has(sessionId));
    const exact = present.filter(([, session]) => key(session.name) === wanted);
    const matches = exact.length
      ? exact
      : present.filter(([, session]) => key(session.name).startsWith(wanted));
    return matches;
  }

  /** Один игрок по `@имя` либо готовый текст ошибки. */
  private findPlayer(query: string): [sessionId: string, session: Session] | string {
    const found = this.findPlayers(query);
    if (!found.length) return `Игрок @${query} не найден.`;
    if (found.length > 1)
      return `Под @${query} подходят: ${found.map(([, other]) => other.name).join(', ')}. Уточните имя.`;
    return found[0];
  }

  private commandHelpContext() {
    return {
      itemTypes: this.itemCreationEnabled
        ? Object.keys(this.items.store.definition.itemCatalog.types).sort()
        : [],
    };
  }

  private sendCommandCatalog(client: Client) {
    const session = this.sessions.get(client.sessionId);
    if (!session) return;
    const now = Date.now();
    if (session.commandCatalogSentAt !== undefined && now - session.commandCatalogSentAt < 1000)
      return;
    session.commandCatalogSentAt = now;
    const access = this.adminAccess(session) ? 'player' : 'admin';
    client.send('commands', commandCatalog(access, this.commandHelpContext()));
  }

  private speedCommand(
    client: Client,
    session: Session,
    requestId: number,
    command: Extract<ChatCommand, { kind: 'speed' }>,
  ) {
    const fail = (code: ActionResult['code'], message: string) =>
      this.finishAction(client, session, { requestId, ok: false, code, message });
    let target = session;
    if (command.target !== undefined) {
      const found = this.findPlayer(command.target);
      if (typeof found === 'string') return fail('INVALID_INPUT', found);
      target = found[1];
    }
    const state = this.world.getPlayerState(target.entityId);
    if (!state) return fail('WORLD_NOT_READY', 'Игрок ещё не вошёл в мир.');
    // Реплицируется в следующем такте вместе с остальным состоянием игрока.
    if (command.percent !== undefined)
      this.world.setPlayerSpeedScale(target.entityId, command.percent / 100);
    const percent = command.percent ?? speedPercentFromScale(state.speedScale);
    this.finishAction(client, session, {
      requestId,
      ok: true,
      retryAfterMs: 0,
      message: `${target === session ? 'Ваша скорость' : `Скорость ${target.name}`}: ×${percent / 100}.`,
    });
  }

  private voiceAccess(id: string): VoiceAccess {
    if (!this.media.available)
      return { available: false, canPublish: false, reason: 'VOICE_UNAVAILABLE' };
    const session = this.sessions.get(id);
    const reason = publishDenial(
      session,
      this.state.players.has(id),
      !!(session?.auth && this.accounts?.wasRevoked(session.auth.authSessionId)),
    );
    return { available: true, canPublish: !reason, ...(reason ? { reason } : {}) };
  }

  private async setMuted(accountId: string, muted: boolean) {
    // Preserve command order across asynchronous writes and a player's reconnection.
    const next = (this.moderationWrites.get(accountId) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (!this.accounts) throw Error('STORAGE_UNAVAILABLE');
        await this.accounts.store.setVoiceMuted(accountId, muted);
        const id = this.accountPlayers.get(accountId);
        const target = id ? this.sessions.get(id) : undefined;
        if (id && target?.auth) {
          target.voiceModerationRevision = (target.voiceModerationRevision ?? 0) + 1;
          target.auth.voiceMuted = muted;
          this.voice.permissionsChanged(id);
        }
      });
    this.moderationWrites.set(accountId, next);
    try {
      await next;
    } finally {
      if (this.moderationWrites.get(accountId) === next) this.moderationWrites.delete(accountId);
    }
  }

  private adminAccess(session?: Session): 'AUTH_REQUIRED' | 'ADMIN_REQUIRED' | undefined {
    if (
      !session?.auth ||
      session.auth.expiresAt <= Date.now() ||
      this.accounts?.wasRevoked(session.auth.authSessionId)
    )
      return 'AUTH_REQUIRED';
    if (!session.auth.isAdmin) return 'ADMIN_REQUIRED';
  }

  private async chatCommand(client: Client, action: ClientAction, command: ChatCommand) {
    const { session, requestId, code } = action;
    const fail = (code: ActionResult['code'], message: string) =>
      this.finishAction(client, session, { requestId, ok: false, code, message });
    if (code) return fail(code, 'Команда сейчас недоступна. Проверьте состояние мира.');
    const access = this.adminAccess(session);
    if (command.kind === 'invalid') {
      // Администратор с истёкшей сессией и так знает о командах: ему говорим, что войти заново.
      if (command.forbidden && access === 'AUTH_REQUIRED' && session.auth?.isAdmin)
        return fail(access, giveFailureMessage(access));
      return fail(command.code, command.message);
    }
    if (command.kind === 'help') {
      const effect = commandHelp(
        access ? 'player' : 'admin',
        command.focus,
        this.commandHelpContext(),
      );
      if (!effect) return fail('ADMIN_REQUIRED', 'Нет доступных команд.');
      return this.finishAction(client, session, { requestId, ok: true, retryAfterMs: 0, effect });
    }
    // Всё ниже — администраторские команды; парсер уже скрыл их от остальных.
    if (access) return fail(access, giveFailureMessage(access));
    if (command.kind === 'time')
      return this.finishAction(client, session, {
        requestId,
        ...this.dayClock.command(command.actions, this.worldTimeMs()),
      });
    if (command.kind === 'weather')
      return this.finishAction(client, session, {
        requestId,
        ...this.weather.command(command.actions, Date.now()),
      });
    if (command.kind === 'mute' || command.kind === 'unmute') {
      const found = this.findPlayer(command.target);
      if (typeof found === 'string') return fail('INVALID_INPUT', found);
      const target = found[1],
        muted = command.kind === 'mute';
      if (!target.auth)
        return fail('INVALID_INPUT', `${target.name} играет гостем — гости не передают голос.`);
      try {
        await this.setMuted(target.auth.accountId, muted);
      } catch {
        return fail('STORAGE_UNAVAILABLE', 'Не удалось сохранить запрет передачи голоса.');
      }
      return this.finishAction(client, session, {
        requestId,
        ok: true,
        retryAfterMs: 0,
        message: muted
          ? `Игрок ${target.name} больше не может передавать голос.`
          : `Игроку ${target.name} снова разрешена передача голоса.`,
      });
    }
    if (command.kind === 'speed') return this.speedCommand(client, session, requestId, command);
    if (command.kind === 'giveList') {
      const types = Object.keys(this.items.store.definition.itemCatalog.types).sort();
      return this.finishAction(client, session, {
        requestId,
        ok: true,
        retryAfterMs: 0,
        message: types.length ? `Типы предметов: ${types.join(', ')}.` : 'Каталог предметов пуст.',
      });
    }
    if (command.kind === 'staticPlacement') {
      const effect = this.staticPlacement?.effect();
      if (!effect) return fail('COMMAND_DISABLED', 'Размещение объектов недоступно в этом мире.');
      if (this.staticPlacement?.busy || this.items.layoutPaused)
        return fail('WORLD_NOT_READY', 'Обновляется окружение.');
      this.finishAction(client, session, { requestId, ok: true, effect });
      return;
    }
    if (command.kind === 'staticRemoval') {
      const effect = this.staticPlacement?.removalEffect();
      if (!effect) return fail('COMMAND_DISABLED', 'Удаление объектов недоступно в этом мире.');
      if (this.staticPlacement?.busy || this.items.layoutPaused)
        return fail('WORLD_NOT_READY', 'Обновляется окружение.');
      this.finishAction(client, session, { requestId, ok: true, effect });
      return;
    }
    if (!this.itemCreationEnabled)
      return fail('COMMAND_DISABLED', 'Создание предметов отключено на сервере.');
    if (this.items.layoutPaused) return fail('WORLD_NOT_READY', 'Обновляется окружение.');
    const types = this.items.store.definition.itemCatalog.types;
    if (!Object.hasOwn(types, command.typeId))
      return fail('INVALID_INPUT', `Неизвестный тип предмета: ${command.typeId}.`);
    let targetSessionId = client.sessionId;
    let target = session;
    if (command.target !== undefined) {
      const found = this.findPlayer(command.target);
      if (typeof found === 'string') return fail('INVALID_INPUT', found);
      [targetSessionId, target] = found;
      if (!target.auth)
        return fail(
          'INVALID_INPUT',
          `${target.name} играет гостем — инвентарь есть только после входа через Telegram.`,
        );
    }
    if (this.itemRequests >= 32) return fail('RATE_LIMITED', giveFailureMessage('RATE_LIMITED'));

    session.actions.startPending(requestId);
    this.itemRequests++;
    try {
      const result = await this.items.give(
        target.auth!.accountId,
        `chat-${this.state.worldEpoch}-${client.sessionId}-${requestId}`,
        command.typeId,
        () => {
          const access = this.adminAccess(session);
          if (access) return access;
          if (
            this.sessions.get(client.sessionId) !== session ||
            session.plan ||
            !session.connected ||
            !this.state.players.has(client.sessionId) ||
            (target !== session && this.sessions.get(targetSessionId) !== target)
          )
            return 'WORLD_NOT_READY';
        },
      );
      if (result.ok) {
        const recipient = this.clients.getById(targetSessionId);
        if (recipient) await this.sendInventory(recipient);
      }
      this.finishAction(client, session, {
        requestId,
        ok: result.ok,
        ...(result.code ? { code: result.code } : {}),
        message: result.ok
          ? target === session
            ? `Получен предмет: ${types[command.typeId].name} ×1.`
            : `Выдан предмет ${target.name}: ${types[command.typeId].name} ×1.`
          : giveFailureMessage(result.code),
        ...(result.ok || result.code === 'RATE_LIMITED'
          ? { retryAfterMs: ITEM_GIVE_COOLDOWN_MS }
          : {}),
      });
    } catch {
      // Storage uncertainty remains queued in ItemRuntime; rejection means shutdown.
      fail('WORLD_NOT_READY', giveFailureMessage('WORLD_NOT_READY'));
    } finally {
      session.actions.finishPending(requestId);
      this.itemRequests--;
    }
  }

  private capturePosition(session: Session, onlyChanged = false) {
    if (!session.auth) return;
    const actual = this.world.getPlayerState(session.entityId);
    if (!actual) return;
    const position = { ...actual.position };
    const previous = session.lastCapturedPosition;
    if (
      onlyChanged &&
      previous &&
      previous.x === position.x &&
      previous.y === position.y &&
      previous.z === position.z
    )
      return;
    session.lastCapturedPosition = position;
    return this.positions.capture(session.auth.accountId, position);
  }

  private captureDisconnect(session: Session): void {
    if (!this.stopping && !session.disconnectSnapshot)
      session.disconnectSnapshot = this.capturePosition(session);
  }

  onDrop(client: Client, code?: number): void {
    const session = this.sessions.get(client.sessionId);
    if (!session || session.transport !== client || !session.connected) return;
    this.captureDisconnect(session);
    this.layoutTransition?.pending.delete(client.sessionId);
    this.finishLayoutTransition();
    session.connected = false;
    this.voice.leave(client.sessionId);
    this.interest.drop(client.sessionId);
    this.completePlan(undefined, session, false, 'WORLD_NOT_READY');
    this.world.setInput(session.entityId, NEUTRAL_INPUT);
    this.clearInput(client.sessionId);
    const player = this.state.players.get(client.sessionId);
    if (player) {
      player.connected = false;
      cancelAnimation(player, this.state.serverTick);
    }
    // 4010 is the SDK's intentional offline/drop signal, not an application
    // rejection. Only terminal codes release an established session immediately.
    const terminal =
      code === CloseCode.CONSENTED ||
      code === CloseCode.SERVER_SHUTDOWN ||
      code === CloseCode.WITH_ERROR ||
      code === CloseCode.FAILED_TO_RECONNECT;
    if (
      this.stopping ||
      terminal ||
      !player ||
      (session.auth && session.auth.expiresAt <= Date.now())
    )
      return;
    const period = session.connectionPeriod;
    const reconnection = this.allowReconnection(client, this.reconnectSeconds);
    const cancel = () => reconnection.reject(new Error('AUTH_REQUIRED'));
    session.cancelReconnect = cancel;
    void reconnection
      .catch(() => {})
      .finally(() => {
        if (session.connectionPeriod === period && session.cancelReconnect === cancel)
          session.cancelReconnect = undefined;
      });
  }
  async onReconnect(client: Client): Promise<void> {
    const session = this.sessions.get(client.sessionId);
    if (!session || this.stopping) throw new ServerError(4002, 'STALE_WORLD');
    const period = session.connectionPeriod;
    // The framework calls onLeave with this transport if authentication rejects it.
    session.transport = client;
    if (session.auth) {
      const moderationRevision = session.voiceModerationRevision;
      let restored: AuthenticatedAccount | undefined;
      try {
        restored = await this.accounts?.store.sessionById(session.auth.authSessionId);
      } catch {
        throw new ServerError(503, 'ACCOUNTS_UNAVAILABLE');
      }
      if (
        !restored ||
        restored.accountId !== session.auth.accountId ||
        session.auth.expiresAt <= Date.now() ||
        this.accounts?.wasRevoked(session.auth.authSessionId)
      )
        throw new ServerError(401, 'AUTH_REQUIRED');
      session.auth.isAdmin = restored.isAdmin;
      if (session.voiceModerationRevision === moderationRevision)
        session.auth.voiceMuted = restored.voiceMuted;
    }
    if (
      this.stopping ||
      this.sessions.get(client.sessionId) !== session ||
      session.connectionPeriod !== period ||
      session.transport !== client
    )
      throw new ServerError(4002, 'STALE_WORLD');
    session.transport = client;
    session.connectionPeriod++;
    session.cancelReconnect = undefined;
    session.connected = true;
    void this.sendInventory(client);
    this.clearInput(client.sessionId);
    const player = this.state.players.get(client.sessionId);
    if (player) player.connected = true;
    this.interest.reset(client, session.entityId);
    if (this.staticPlacement) {
      const publication = this.staticPlacement.publications.info(this.state.worldEpoch);
      client.send('layoutChanged', {
        operationId: 'reconnect',
        previousLayoutRevision: publication.layoutRevision,
        previousMapVersion: publication.mapVersion,
        publication,
        changedCellIds: [],
      } satisfies LayoutChanged);
    }
    this.createPlan(client, session, {
      reason: 'reconnect',
      deadline: performance.now() + this.prepareTimeoutMs,
    });
  }
  onLeave(client: Client): void {
    const session = this.sessions.get(client.sessionId);
    if (!session || session.transport !== client) return;
    this.captureDisconnect(session);
    this.layoutTransition?.pending.delete(client.sessionId);
    this.finishLayoutTransition();
    const player = this.state.players.get(client.sessionId);
    if (player) cancelAnimation(player, this.state.serverTick);
    this.completePlan(undefined, session, false, 'WORLD_NOT_READY');
    this.interest.drop(client.sessionId);
    this.voice.forget(client.sessionId);
    this.projection.removePlayer(client.sessionId);
    this.world.removePlayer(session.entityId);
    this.sessions.delete(client.sessionId);
    if (session.auth && this.accountPlayers.get(session.auth.accountId) === client.sessionId)
      this.accountPlayers.delete(session.auth.accountId);
    this.state.occupancy = this.sessions.size;
  }
  revokeAuthSession(authSessionId: string): void {
    for (const [sessionId, session] of this.sessions) {
      if (session.auth?.authSessionId !== authSessionId) continue;
      this.captureDisconnect(session);
      this.voice.leave(sessionId);
      session.auth.expiresAt = 0;
      session.connected = false;
      const player = this.state.players.get(sessionId);
      if (player) cancelAnimation(player, this.state.serverTick);
      this.world.setInput(session.entityId, NEUTRAL_INPUT);
      session.cancelReconnect?.();
      const client = this.clients.getById(sessionId);
      client?.send('problem', { code: 'AUTH_REQUIRED' });
      void client?.leave(CloseCode.CONSENTED, 'AUTH_REQUIRED');
    }
  }
  isReady(includeLayout = true) {
    return (
      !this.stopping &&
      !!this.items &&
      !this.items.unavailable &&
      !this.items.closing &&
      !this.staticPlacement?.fatal &&
      (!includeLayout || !this.items.layoutPaused)
    );
  }
  private neutralAll() {
    for (const [id, session] of this.sessions) {
      this.clearInput(id);
      session.lastInput = { ...NEUTRAL_INPUT };
      this.world.setInput(session.entityId, NEUTRAL_INPUT);
    }
  }
  private layoutChanged(operationId: string, changedCellIds: readonly string[]) {
    const p = this.staticPlacement!.publications;
    const previous = p.previous!;
    const changed = new Set(changedCellIds);
    this.definition = p.current.definition;
    this.manifest = p.current.manifest;
    this.state.mapVersion = this.manifest.mapVersion;
    this.state.simulationConfigHash = this.manifest.simulationConfigHash;
    this.state.layoutRevision = p.current.snapshot.revision;
    this.state.layoutAppliedTick = this.state.serverTick;
    this.neutralAll();
    // A confirmed commit must still update the publication during shutdown; no
    // clients or spawn plans can acquire new work after the final captures.
    if (this.stopping || this.items.closing) {
      this.layoutTransition = undefined;
      return;
    }
    const startedAt = performance.now();
    this.layoutTransition = {
      pending: new Set(
        [...this.sessions].filter(([, session]) => session.connected).map(([id]) => id),
      ),
      changed,
      startedAt,
      deadline: startedAt + this.prepareTimeoutMs,
    };
    const message: LayoutChanged = {
      operationId,
      previousLayoutRevision: previous.snapshot.revision,
      previousMapVersion: previous.manifest.mapVersion,
      publication: p.info(this.state.worldEpoch),
      changedCellIds: [...changed],
    };
    this.staticPlacement!.recordBroadcast();
    this.broadcast('layoutChanged', message);
    for (const client of this.clients) {
      const session = this.sessions.get(client.sessionId);
      // Loading the saved position owns initial-spawn selection. Its continuation
      // will create a plan against this new publication once that read finishes.
      if (!session?.connected || session.initialSpawn.stage === 'loading-position') continue;
      const player = this.state.players.get(client.sessionId);
      const oldPlan = session.plan;
      if (!oldPlan && player && !this.layoutTouches({ x: player.x, y: player.y, z: player.z }))
        continue;
      this.createPlan(
        client,
        session,
        preparationAfterLayoutChange(session, !!player, this.layoutTransition.deadline),
      );
    }
    this.finishLayoutTransition();
  }
  private layoutTouches(position: Vec3): boolean {
    return worldNeighborhood(this.definition.bounds, this.manifest.grid, position).some((id) =>
      this.layoutTransition?.changed.has(id),
    );
  }
  private layoutNeedsPreparation(session: Session, position: Vec3): boolean {
    const prepared = session.preparedLayout;
    return worldNeighborhood(this.definition.bounds, this.manifest.grid, position).some(
      (id) =>
        this.layoutTransition?.changed.has(id) &&
        (prepared?.revision !== this.state.layoutRevision || !prepared.cellIds.includes(id)),
    );
  }
  private layoutApplied(client: Client, value: unknown) {
    if (!value || typeof value !== 'object') return;
    const data = value as LayoutApplied;
    if (
      data.worldEpoch !== this.state.worldEpoch ||
      data.layoutRevision !== this.state.layoutRevision ||
      data.mapVersion !== this.state.mapVersion
    )
      return;
    const session = this.sessions.get(client.sessionId);
    if (this.stopping || !session?.connected || session.transport !== client) return;
    session.appliedLayoutRevision = data.layoutRevision;
    this.finishClientLayout(client.sessionId, session);
  }
  private finishClientLayout(id: string | undefined, session: Session) {
    if (id && !session.plan && session.appliedLayoutRevision === this.state.layoutRevision) {
      if (this.layoutTransition?.pending.delete(id) && this.staticPlacement?.metrics)
        this.staticPlacement.metrics.clients[id] =
          performance.now() - this.layoutTransition.startedAt;
      this.finishLayoutTransition();
    }
  }
  private finishLayoutTransition() {
    if (!this.layoutTransition || this.layoutTransition.pending.size) return;
    this.layoutTransition = undefined;
    void this.staticPlacement
      ?.finishTransition()
      .catch((error) => console.error('Layout cleanup failed', error));
  }
  private placeStatic(client: Client, value: unknown) {
    return this.changeStatic(client, value, 'place');
  }
  private removeStatic(client: Client, value: unknown) {
    return this.changeStatic(client, value, 'remove');
  }
  private async changeStatic(client: Client, value: unknown, kind: 'place' | 'remove') {
    const receivedAt = performance.now();
    const operation =
      kind === 'place'
        ? { kind, request: parsePlaceStaticRequest(value) }
        : { kind, request: parseRemoveStaticRequest(value) };
    const operationId = operation.request?.operationId ?? '';
    const resultMessage = kind === 'place' ? 'staticPlacementResult' : 'staticRemovalResult';
    const fail = (code: StaticRemovalError) =>
      client.send(resultMessage, { operationId, ok: false, code });
    if (!operation.request) return fail('INVALID_INPUT');
    const session = this.sessions.get(client.sessionId);
    const authorize = (): StaticPlacementError | undefined => this.adminAccess(session);
    const auth = authorize();
    if (auth) return fail(auth);
    if (!this.staticPlacement) return fail('COMMAND_DISABLED');
    if (this.itemRequests >= 32) return fail('RATE_LIMITED');
    this.itemRequests++;
    try {
      const validateNew = (): StaticPlacementError | undefined =>
        !session?.connected ||
        session.plan ||
        this.sessions.get(client.sessionId) !== session ||
        !this.state.players.has(client.sessionId)
          ? 'WORLD_NOT_READY'
          : undefined;
      const result =
        operation.kind === 'place'
          ? await this.staticPlacement.place(
              session!.auth!.accountId,
              operation.request,
              authorize,
              validateNew,
              receivedAt,
            )
          : await this.staticPlacement.remove(
              session!.auth!.accountId,
              operation.request,
              authorize,
              validateNew,
              receivedAt,
            );
      client.send(resultMessage, result);
      if (this.staticPlacement.fatal && !this.layoutFailureReported) {
        this.layoutFailureReported = true;
        this.neutralAll();
        for (const participant of [...this.clients]) this.fail(participant, 'WORLD_NOT_READY');
      }
    } catch {
      /* Uncertain storage remains queued, under the layout pause. */
    } finally {
      this.itemRequests--;
    }
  }
  private persistenceStatus() {
    const wasPaused = this.state.paused;
    this.state.paused = this.items.paused;
    this.state.pauseReason = this.items.unavailable
      ? 'STORAGE_UNAVAILABLE'
      : this.items.closing
        ? 'WORLD_NOT_READY'
        : this.staticPlacement?.fatal
          ? 'WORLD_NOT_READY'
          : this.items.layoutPaused
            ? 'LAYOUT_UPDATING'
            : '';
    if (!wasPaused && this.state.paused)
      for (const player of this.state.players.values())
        cancelAnimation(player, this.state.serverTick);
    if (wasPaused && !this.state.paused) {
      this.projection.applyItems(this.world.getSnapshot().items);
      for (const id of this.sessions.keys()) this.clearInput(id);
      this.broadcast('resync', { serverTick: this.state.serverTick });
    }
  }
  private async sendInventory(client: Client) {
    const session = this.sessions.get(client.sessionId);
    if (!session?.auth || session.auth.expiresAt <= Date.now()) return;
    try {
      const inventory = await this.items.inventory(session.auth.accountId);
      if (
        session.connected &&
        session.auth.expiresAt > Date.now() &&
        this.sessions.get(client.sessionId) === session
      )
        client.send('inventory', inventory);
    } catch {
      /* Shutdown closes pending reads along with the connection. */
    }
  }
  private async itemCommand(client: Client, request: unknown) {
    if (this.items.layoutPaused) {
      client.send('itemResult', {
        operationId: (request as { operationId?: string })?.operationId ?? '',
        ok: false,
        code: 'WORLD_NOT_READY',
      });
      return;
    }
    const command = parseItemCommand(request);
    if (!command) {
      client.send('problem', { code: 'INVALID_INPUT' });
      return;
    }
    const session = this.sessions.get(client.sessionId);
    const respond = (result: ItemResult) => {
      if (session?.connected) client.send('itemResult', result);
    };
    if (!session?.auth || session.auth.expiresAt <= Date.now()) {
      respond({ operationId: command.operationId, ok: false, code: 'AUTH_REQUIRED' });
      return;
    }
    if (!this.isReady() || this.itemRequests >= 32) {
      respond({
        operationId: command.operationId,
        ok: false,
        code: this.items.unavailable ? 'STORAGE_UNAVAILABLE' : 'RATE_LIMITED',
      });
      return;
    }
    this.itemRequests++;
    try {
      const result = await this.items.command(
        session.auth.accountId,
        session.entityId,
        command,
        () => {
          if (
            session.auth!.expiresAt <= Date.now() ||
            this.accounts?.wasRevoked(session.auth!.authSessionId)
          )
            return 'AUTH_REQUIRED';
          if (command.worldEpoch !== this.state.worldEpoch) return 'STALE_WORLD';
          if (session.plan || !session.connected || !this.state.players.has(client.sessionId))
            return 'WORLD_NOT_READY';
        },
      );
      this.projection.applyItems(this.world.getSnapshot().items);
      await this.sendInventory(client);
      respond(result);
    } catch {
      /* Uncertain operations stay queued until recovered; shutdown disconnects. */
    } finally {
      this.itemRequests--;
    }
  }
  shutdownWorld(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    // Stop gameplay before all final captures, retaining item ownership until
    // the independent position writer has finished its durable saves.
    this.stopping = true;
    this.voice?.close();
    this.layoutTransition = undefined;
    this.shutdown = (async () => {
      const errors: unknown[] = [];
      try {
        this.items?.beginClose();
        this.neutralAll();
      } catch (error) {
        errors.push(error);
      }
      for (const session of this.sessions.values()) {
        try {
          if (session.connected && !session.disconnectSnapshot) this.capturePosition(session);
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await this.staticPlacement?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.positions?.close();
      } catch (error) {
        errors.push(error);
      }
      // Final item flush and ownership release remain mandatory if either the
      // publisher or player-position shutdown failed.
      try {
        await this.items?.close();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 1) throw new AggregateError(errors, 'Final world saves failed');
      if (errors.length === 1) throw errors[0];
    })();
    return this.shutdown;
  }
  async onDispose(): Promise<void> {
    try {
      await this.shutdownWorld();
    } catch {
      console.error('World disposal follows an incomplete final save.');
    } finally {
      this.disposed = true;
      this.loopDelay.disable();
      this.interest?.clear();
      this.world?.dispose();
      this.sessions.clear();
      this.accountPlayers.clear();
      this.stepSamples.length = 0;
    }
  }
  diagnostics() {
    const sorted = [...this.stepSamples].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.floor((sorted.length - 1) * p)] ?? 0;
    const cumulativePercentile = (p: number) => {
      if (!this.measuredSteps) return null;
      let cumulative = 0;
      for (let i = 0; i < this.stepHistogram.length; i++) {
        cumulative += this.stepHistogram[i];
        if (cumulative >= Math.ceil(this.measuredSteps * p))
          return i === 1000 ? this.maxStepMs : i / 10;
      }
      return this.maxStepMs;
    };
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    return {
      staticPlacement: this.staticPlacement?.metrics,
      staticPlacementTimeOrigin: performance.timeOrigin,
      staticPlacementHistory: this.staticPlacement?.history ?? [],
      staticPlacementBusy: this.staticPlacement?.busy ?? false,
      layoutTransitionPending: [...(this.layoutTransition?.pending ?? [])],
      ...this.world.diagnostics(),
      sessions: this.sessions.size,
      occupied: this.sessions.size,
      reserved: this.sessions.size - this.clients.length,
      tick: this.state.serverTick,
      maxQueue: Math.max(0, ...[...this.sessions.keys()].map((id) => this.inputs.get(id).size)),
      stepP95Ms: percentile(0.95),
      stepP99Ms: percentile(0.99),
      sampleCount: this.stepSamples.length,
      measuredSteps: this.measuredSteps,
      cumulativeStepP95Ms: cumulativePercentile(0.95),
      cumulativeStepP99Ms: cumulativePercentile(0.99),
      maxStepMs: this.maxStepMs,
      memory: { rss, heapUsed, external, arrayBuffers },
      cpu: {
        physics: this.physicsTime.snapshot(),
        selection: this.selectionTime.snapshot(),
        publication: this.publicationTime.snapshot(),
        cycle: this.cycleTime.snapshot(),
        cycleDefinition:
          'Fixed-step work plus all publication CPU before the next step; publication includes selection, encoding, ACKs and transport enqueue, not socket delivery.',
      },
      eventLoop: {
        resolutionMs: 10,
        count: this.loopDelay.count,
        meanMs: this.loopDelay.count ? this.loopDelay.mean / 1e6 : 0,
        p95Ms: this.loopDelay.percentile(95) / 1e6,
        p99Ms: this.loopDelay.percentile(99) / 1e6,
        maxMs: this.loopDelay.max / 1e6,
      },
      ...(this.testDiagnostics
        ? {
            testPublications: this.publications,
            testPreparations: [...this.sessions].map(([sessionId, session]) => ({
              sessionId,
              stage: session.initialSpawn.stage,
              startedAt: session.initialSpawn.startedAt,
              deadline: session.initialSpawn.deadline,
              executionDeadline: session.initialSpawn.executionDeadline,
              plan: session.plan?.message,
            })),
          }
        : {}),
      resyncs: this.resyncs,
      interest: this.interest.diagnostics(),
      voice: {
        enabled: this.media.config.enabled,
        ...this.voice.diagnostics(),
        voiceSelectionTime: this.voiceSelectionTime.snapshot(),
      },
      preparing: [...this.sessions.values()].filter((session) => session.plan).length,
      disposed: this.disposed,
      items: this.state.items.size,
      persistence: { paused: this.state.paused, unavailable: this.items.unavailable },
      playerPositions: {
        ...this.positions?.diagnostics(),
        spawns: this.positionSpawns,
      },
    };
  }
}
