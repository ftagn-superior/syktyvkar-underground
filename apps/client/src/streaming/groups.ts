import { abortablePreparation } from './preparation';
import {
  abortPreparation,
  cancellationFields,
  PreparationTrace,
  type PreparationAbortReason,
  type PreparationBlocker,
  type PreparationRequest,
  type PreparationTier,
  type TierCounts,
} from '../diagnostics/preparation-trace';
import { GraphicsCoverage, type GroupCoverage } from './coverage';
import type {
  DiagnosticFields,
  DiagnosticSpan,
  GroupLevelCause,
  PlanningCounts,
  PlanningReason,
  SessionHistory,
} from '../diagnostics/session-history';
import {
  canonicalJson,
  graphicsGroupIdentity,
  distanceToBoundsXZ,
  loadWorldCell,
  groupMembers,
  type BuildingInstance,
  type GraphicsGroup,
  type GraphicsLevel,
  type WorldManifest,
  type Vec3,
} from '@su/contracts';
import type { CellGraphics } from './cells';
import type { VerifiedResources } from './resources';
import {
  GRAPHICS_LOD_POLICY,
  GRAPHICS_STREAMING_POLICY,
  graphicsLevel,
  inGraphicsArea,
} from './graphics-plan';
type Context = { manifest: WorldManifest; resources: VerifiedResources };
export interface FarGroupView {
  activate(): void;
  dispose(): void;
  readonly active?: boolean;
  readonly geometryBytes?: number;
}
type GroupPreparationRequest = PreparationRequest & {
  gateWaitMs?: number;
  preemptionReported?: boolean;
  levelCause?: GroupLevelCause;
};
type Prepared = {
  group: GraphicsGroup;
  level: GraphicsLevel;
  members: BuildingInstance[];
  release: () => void;
  far?: FarGroupView;
  manifest: WorldManifest;
  preparedAt: number;
  request?: GroupPreparationRequest;
};
type State = {
  group: GraphicsGroup;
  selection: GroupSelection;
  wanted?: GraphicsLevel;
  levelCause?: GroupLevelCause;
  current?: Prepared;
  pending?: Prepared;
  activation?: NearActivation;
  controller?: AbortController;
  error?: string;
  releaseAt?: number;
  requestedAt?: number;
  gateSince?: number;
};
type GroupSelection = {
  visible: boolean;
  preload: boolean;
  retained: boolean;
  pinned: boolean;
  wanted: boolean;
  level: GraphicsLevel | undefined;
  cause: GroupLevelCause;
};

function held(state: State | undefined): boolean {
  return !!(
    state?.current ||
    state?.pending ||
    state?.activation ||
    (state?.controller && !state.controller.signal.aborted)
  );
}

function usable(current: Prepared | undefined): boolean {
  return !!current && (current.level === 'near' || current.far?.active !== false);
}

function evaluateGroup(
  coverage: GroupCoverage,
  pinnedByPlayer: boolean,
  pinnedByEditor: boolean,
  previous?: State,
): GroupSelection {
  const pin = pinnedByPlayer
    ? 'player-pin'
    : coverage.cameraPinned
      ? 'camera-pin'
      : pinnedByEditor
        ? 'editor-pin'
        : undefined;
  const pinned = !!pin;
  const wanted = pinned || coverage.preload || (coverage.retain && held(previous));
  const choice: Pick<GroupSelection, 'level' | 'cause'> = !wanted
    ? { level: undefined, cause: 'unwanted' }
    : pin
      ? { level: 'near', cause: pin }
      : graphicsLevel(coverage.projection!, previous?.wanted ?? previous?.current?.level);
  return {
    visible: coverage.visible,
    preload: coverage.preload,
    retained: coverage.retain,
    pinned,
    wanted,
    level: choice.level,
    cause: choice.cause,
  };
}
type NearEntry = {
  groupId: string;
  instance: BuildingInstance;
  signature: string;
  version: string;
};
type RetainSample = { assetId: string; ms: number };
type NearActivation = {
  prepared: Prepared;
  retained: NearEntry[];
  hidden: boolean;
  rollback?: PreparationAbortReason | 'attach-failed';
  attachStartedAt?: number;
  attachMs: number;
  slices: number;
  rollbackMs: number;
  expensiveRetains: RetainSample[];
};
type GroupChanges = ReadonlyMap<string, Prepared | undefined>;
const RECONCILE_EVENT_MIN_MS = 8;
type ReconcileWork = {
  signatureMs: number;
  nearReleaseMs: number;
  retainMs: number;
  nearMembers: number;
  nearPrevious: number;
  released: number;
  retained: number;
  transferred: number;
  expensiveRetains: RetainSample[];
};

function recordRetain(samples: RetainSample[], assetId: string, ms: number) {
  if (samples.length === 3 && ms <= samples[2].ms) return;
  const previous = samples.findIndex((sample) => sample.assetId === assetId);
  if (previous !== -1) {
    if (samples[previous].ms >= ms) return;
    samples.splice(previous, 1);
  }
  samples.push({ assetId, ms });
  samples.sort((a, b) => b.ms - a.ms);
  if (samples.length > 3) samples.pop();
}

function retainFields(samples: RetainSample[]): DiagnosticFields {
  return samples.length
    ? {
        retainOpMaxMs: samples[0].ms,
        retainAsset1: samples[0].assetId,
        retainAsset1Ms: samples[0].ms,
        retainAsset2: samples[1]?.assetId,
        retainAsset2Ms: samples[1]?.ms,
        retainAsset3: samples[2]?.assetId,
        retainAsset3Ms: samples[2]?.ms,
      }
    : {};
}

function sameNear(entry: NearEntry, other: NearEntry | undefined): boolean {
  return !!other && entry.version === other.version && entry.signature === other.signature;
}

function rollbackOnError(error: unknown, rollback: () => void): unknown {
  try {
    rollback();
    return error;
  } catch (failure) {
    return new AggregateError([error, failure], `${String(error)} (graphics rollback failed)`, {
      cause: error,
    });
  }
}

/** Owned by CellStreamer. Shares its queue, preparation slots and publication boundary. */
export class GroupGraphics {
  private states = new Map<string, State>();
  private players: Vec3[] = [];
  private playerPins = new Set<string>();
  private readonly nearCover = new Map<
    string,
    {
      startedAt: number;
      frameId: number | null;
      requestedAgeMs?: number;
    }
  >();
  private readonly gateSinceWithoutState = new Map<string, number>();
  private readonly groupsByCell = new Map<string, string[]>();
  private readonly groupsById = new Map<string, GraphicsGroup>();
  private dirty = new Set<string>();
  private dirtyAll = false;
  private appliedGeneration = -1;
  private appliedEditor?: ReadonlySet<string>;
  private visual?: { center: Vec3; radius: number };
  private generation = 0;
  private planVersion = 0;
  private scheduledPlan = -1;
  private staged?: { context: Context; states: Map<string, State>; controller: AbortController };
  private readonly near = new Map<string, NearEntry>();
  private readonly nearByGroup = new Map<string, Set<string>>();
  // Owner-cell definitions are immutable after loading. Asset versions are compared separately.
  private readonly nearSignatures = new WeakMap<BuildingInstance, string>();
  private readonly activePreparations = new Set<PreparationRequest>();
  private readonly levelChanges: NonNullable<PlanningCounts['levelChanges']> = {};
  private readonly preparationSlots = new Map<
    AbortController,
    { state: State; startedAt: number; request?: GroupPreparationRequest }
  >();
  peakSwapMs = 0;
  peakPreparationMs = 0;
  constructor(
    private context: Context,
    private graphics: CellGraphics,
    private clock: () => number,
    private readonly diagnosticHistory?: SessionHistory,
    private readonly diagnosticScope: number | null = null,
    private readonly cameraCoverage = new GraphicsCoverage(graphics, diagnosticHistory),
    private readonly onSlotReleased?: (signal: AbortSignal) => void,
    private readonly preparingArea: () => boolean = () => true,
  ) {
    this.indexContext();
  }
  private indexContext() {
    this.groupsByCell.clear();
    this.groupsById.clear();
    for (const g of this.context.manifest.graphics?.groups ?? []) {
      this.groupsById.set(g.groupId, g);
      for (const id of g.coverageCellIds) {
        let groups = this.groupsByCell.get(id);
        if (!groups) this.groupsByCell.set(id, (groups = []));
        groups.push(g.groupId);
      }
    }
    this.setPlayers(this.players);
  }
  get enabled() {
    return !!this.context.manifest.graphics && !!this.graphics.prepareFarGroup;
  }
  setPlayers(players: Vec3[]) {
    this.players = players;
    const pins = this.playerPinsFor(this.context.manifest);
    if (this.diagnosticHistory) {
      for (const id of this.playerPins) {
        if (pins.has(id)) continue;
        const state = this.states.get(id);
        if (state) state.gateSince = undefined;
        this.gateSinceWithoutState.delete(id);
      }
      let enteredAt: number | undefined;
      for (const id of pins) {
        if (this.playerPins.has(id)) continue;
        enteredAt ??= this.clock();
        const state = this.states.get(id);
        if (state) state.gateSince = enteredAt;
        else this.gateSinceWithoutState.set(id, enteredAt);
      }
    }
    this.markPinDelta(this.playerPins, pins, 'playerPins');
    this.playerPins = pins;
  }
  private playerPinsFor(manifest: WorldManifest): Set<string> {
    return new Set(
      (manifest.graphics?.groups ?? [])
        .filter((g) =>
          this.players.some(
            (p) => distanceToBoundsXZ(p, g.bounds) <= GRAPHICS_LOD_POLICY.playerRadius,
          ),
        )
        .map((g) => g.groupId),
    );
  }
  get preparing() {
    return this.preparationSlots.size;
  }
  get playerReady() {
    if (!this.enabled) return true;
    for (const id of this.playerPins) {
      const state = this.states.get(id);
      if (state?.current?.level !== 'near' || state.error) return false;
    }
    return true;
  }
  get playerUsable(): boolean {
    if (!this.enabled) return true;
    for (const id of this.playerPins) if (!usable(this.states.get(id)?.current)) return false;
    return true;
  }
  get playerProblem() {
    return this.pinnedProblem(false);
  }
  get playerNearProblem() {
    return this.pinnedProblem(true);
  }
  private pinnedProblem(hasCover: boolean): string | undefined {
    for (const id of this.playerPins) {
      const state = this.states.get(id);
      if (state?.error && usable(state.current) === hasCover) return state.error;
    }
  }
  *playerNearPending(): IterableIterator<string> {
    if (!this.enabled) return;
    for (const id of this.playerPins) {
      const current = this.states.get(id)?.current;
      if (current?.level === 'far' && usable(current)) yield id;
    }
  }
  trackNearCover(playing: boolean): void {
    const history = this.diagnosticHistory;
    if (!history) return;
    let now: number | undefined;
    for (const [id, cover] of this.nearCover) {
      const state = this.states.get(id);
      const ended = !this.playerPins.has(id)
        ? 'unpinned'
        : state?.current?.level === 'near'
          ? 'near'
          : state?.error
            ? 'error'
            : !playing || !usable(state?.current)
              ? 'stopped'
              : undefined;
      if (!ended) continue;
      history.measure(
        'area.near-cover',
        cover.startedAt,
        (now ??= this.clock()),
        {
          scopeId: this.diagnosticScope,
          groupId: id,
          ended,
          requestedAgeMs: cover.requestedAgeMs,
        },
        'async-elapsed',
        cover.frameId,
        true,
      );
      this.nearCover.delete(id);
    }
    if (!playing) return;
    for (const id of this.playerNearPending()) {
      const state = this.states.get(id)!;
      if (state.error || this.nearCover.has(id)) continue;
      const startedAt = (now ??= this.clock());
      this.nearCover.set(id, {
        startedAt,
        frameId: history.frameId,
        requestedAgeMs:
          state.requestedAt === undefined
            ? undefined
            : Math.max(0, (state.gateSince ?? startedAt) - state.requestedAt),
      });
    }
  }
  get lastPlayerPreparationAt(): number | undefined {
    let latest: number | undefined;
    for (const id of this.playerPins) {
      const current = this.states.get(id)?.current;
      if (current?.level === 'near') latest = Math.max(latest ?? -Infinity, current.preparedAt);
    }
    return latest;
  }
  *playerBlockers(strict = true): Iterable<PreparationBlocker & { usable: boolean }> {
    if (!this.enabled) return;
    for (const id of this.playerPins) {
      const state = this.states.get(id);
      const covered = usable(state?.current);
      if (strict ? state?.current?.level === 'near' && !state.error : covered) continue;
      const stage = state?.error
        ? 'error'
        : state?.activation
          ? state.activation.rollback
            ? 'rollback'
            : 'attaching'
          : this.staged
            ? 'publication'
            : state?.pending
              ? 'activation-wait'
              : state?.controller
                ? 'preparing'
                : 'slot-wait';
      yield { id, stage, requestedAt: state?.requestedAt, usable: covered };
    }
  }
  get canAdopt(): boolean {
    for (const state of this.states.values()) if (state.activation) return false;
    return true;
  }
  plan(center: Vec3, radius: number, refreshLegacy = true) {
    this.visual = { center, radius };
    this.planVersion++;
    this.update(refreshLegacy);
  }
  private get planning() {
    return this.cameraCoverage.counts;
  }
  private markDirty(id: string, reason: PlanningReason) {
    if (!this.cameraCoverage.versioned) return;
    this.dirty.add(id);
    this.cameraCoverage.countReason(reason);
  }
  private markPinDelta(
    previous: ReadonlySet<string> | undefined,
    next: ReadonlySet<string> | undefined,
    reason: 'playerPins' | 'editorPins',
  ) {
    if (!this.cameraCoverage.versioned || previous === next) return;
    for (const id of previous ?? []) if (!next?.has(id)) this.markDirty(id, reason);
    for (const id of next ?? []) if (!previous?.has(id)) this.markDirty(id, reason);
  }
  private update(refreshLegacy = true) {
    if (!this.enabled || !this.visual) return;
    if (this.staged) {
      this.dirtyAll = true;
      return;
    }
    this.cameraCoverage.ensure(this.context.manifest, this.visual, refreshLegacy);
    const editor = this.graphics.graphicsEditorPins?.();
    if (
      !this.cameraCoverage.versioned ||
      this.dirtyAll ||
      this.appliedGeneration !== this.cameraCoverage.generation
    ) {
      this.planning.selectionPasses++;
      this.diagnosticHistory?.countPlanning('selectionPasses');
      this.countEvaluations(this.groupsById.size);
      this.dirty.clear();
      for (const group of this.groupsById.values()) this.apply(group, editor);
      this.appliedGeneration = this.cameraCoverage.generation;
      this.dirtyAll = false;
    } else {
      this.markPinDelta(this.appliedEditor, editor, 'editorPins');
    }
    this.appliedEditor = editor;
    // Aborting a request can remove the last retained representation during apply.
    for (let round = 0; round < 2 && this.dirty.size; round++) {
      const dirty = this.dirty;
      this.dirty = new Set();
      this.planning.partialPasses++;
      let evaluations = 0;
      for (const id of dirty) {
        const group = this.groupsById.get(id);
        if (!group) continue;
        this.apply(group, editor);
        evaluations++;
      }
      this.countEvaluations(evaluations);
    }
  }
  private countEvaluations(n: number) {
    this.planning.groupEvaluations += n;
    this.diagnosticHistory?.countPlanning('groupEvaluations', n);
  }
  private apply(group: GraphicsGroup, editor: ReadonlySet<string> | undefined): void {
    const id = group.groupId;
    let s = this.states.get(id);
    const selection = evaluateGroup(
      this.cameraCoverage.group(id),
      this.playerPins.has(id),
      editor?.has(id) ?? false,
      s,
    );
    const { wanted, level, cause } = selection;
    if (!s) {
      if (!wanted) return;
      s = { group, selection, gateSince: this.gateSinceWithoutState.get(id) };
      this.gateSinceWithoutState.delete(id);
      this.states.set(id, s);
    }
    s.selection = selection;
    if (level !== s.wanted) {
      const wasHeld = held(s);
      const reason = level ? 'level-changed' : 'unwanted';
      s.wanted = level;
      s.levelCause = cause;
      this.levelChanges[cause] = (this.levelChanges[cause] ?? 0) + 1;
      if (this.diagnosticHistory)
        s.requestedAt = level && s.current?.level !== level ? this.clock() : undefined;
      if (s.controller && !s.controller.signal.aborted && reason === 'level-changed') {
        const request = this.preparationSlots.get(s.controller)?.request;
        if (request) request.levelCause = cause;
      }
      abortPreparation(s.controller, reason, this.clock);
      this.cancelPrepared(s.pending, reason);
      s.pending = undefined;
      if (s.activation) s.activation.rollback ??= reason;
      s.error = undefined;
      if (wasHeld && !held(s)) this.markDirty(id, 'aborted');
    }
    if (wanted) s.releaseAt = undefined;
    else s.releaseAt ??= this.clock() + GRAPHICS_STREAMING_POLICY.releaseMs;
  }
  private need(s: State, playerPins = this.playerPins): PreparationTier {
    if (playerPins.has(s.group.groupId)) return 'gate';
    if (s.selection.pinned) return 'required';
    if (s.selection.visible) return s.wanted === 'far' && !s.current ? 'cover' : 'visible';
    return 'periphery';
  }
  private isQueued(s: State) {
    return (
      s.wanted &&
      s.current?.level !== s.wanted &&
      !s.controller &&
      !s.pending &&
      !s.activation &&
      !s.error
    );
  }
  private *queuedGate(): IterableIterator<State> {
    if (!this.enabled || this.staged) return;
    for (const id of this.playerPins) {
      const state = this.states.get(id);
      if (state?.wanted === 'near' && this.isQueued(state)) yield state;
    }
  }
  hasQueuedGate(): boolean {
    return this.queuedGate().next().done === false;
  }
  private canPreempt(state: State, controller: AbortController): boolean {
    return (
      !this.staged &&
      state.controller === controller &&
      !controller.signal.aborted &&
      state.wanted === 'far' &&
      !state.pending &&
      !state.activation &&
      this.need(state) === 'periphery'
    );
  }
  *preemptionCandidates() {
    for (const [controller, { state, startedAt }] of this.preparationSlots)
      if (this.canPreempt(state, controller)) yield { id: state.group.groupId, startedAt };
  }
  preempt(id: string): AbortSignal | undefined {
    const state = this.states.get(id);
    const controller = state?.controller;
    if (!state || !controller || !this.canPreempt(state, controller)) return;
    abortPreparation(controller, 'slot-preempted', this.clock);
    if (this.diagnosticHistory) state.requestedAt = this.clock();
    this.markDirty(id, 'aborted');
    return controller.signal;
  }
  startGate(available: number): number {
    let started = 0;
    // At most the shared slot limit worth of passes over the player pins.
    while (started < available) {
      let first: State | undefined;
      let best = Infinity;
      for (const state of this.queuedGate()) {
        const priority = this.preparationPriority(state);
        if (priority >= best) continue;
        best = priority;
        first = state;
      }
      if (!first) break;
      this.startPreparation(first);
      started++;
    }
    return started;
  }
  private preparationPriority(state: State) {
    return (
      (state.wanted === 'near' ? -1e6 : 0) +
      (this.visual ? distanceToBoundsXZ(this.visual.center, state.group.bounds) : 0)
    );
  }
  countPreparations(active: TierCounts, queued: TierCounts, publication: TierCounts) {
    for (const request of this.activePreparations)
      (request.publication ? publication : active)[request.tier]++;
    if (!this.enabled || this.staged) return;
    for (const s of this.states.values()) if (this.isQueued(s)) queued[this.need(s)]++;
  }
  schedule(available: number, { gateOnly = false, publicationPending = false } = {}) {
    if (this.cameraCoverage.versioned || this.scheduledPlan === this.planVersion) this.update();
    this.scheduledPlan = this.planVersion;
    if (!this.enabled || this.staged || available <= 0) return;
    if (gateOnly) {
      this.startGate(available);
      return;
    }
    const pending = [...this.states.values()]
      .filter((s) => this.isQueued(s))
      .sort(
        (a, b) =>
          (publicationPending
            ? 0
            : Number(this.playerPins.has(b.group.groupId)) -
              Number(this.playerPins.has(a.group.groupId))) ||
          this.preparationPriority(a) - this.preparationPriority(b),
      );
    for (const s of pending) {
      if (available-- <= 0) break;
      this.startPreparation(s);
    }
  }
  private startPreparation(s: State) {
    const controller = new AbortController();
    s.controller = controller;
    const started = this.clock();
    const generation = this.generation,
      context = this.context,
      level = s.wanted!;
    const id = s.group.groupId;
    const live = () => generation === this.generation && this.states.get(id) === s;
    const request: GroupPreparationRequest | undefined = this.diagnosticHistory
      ? {
          requestedAt: s.requestedAt ?? started,
          startedAt: started,
          tier: this.need(s),
          gateWaitMs: s.gateSince === undefined ? undefined : started - s.gateSince,
        }
      : undefined;
    this.preparationSlots.set(controller, { state: s, startedAt: started, request });
    void this.prepare(context, s.group, level, controller.signal, request)
      .then((p) => {
        if (controller.signal.aborted || !live() || s.wanted !== level)
          this.cancelPrepared(
            p,
            cancellationFields(started, this.clock(), [controller.signal])?.abortReason ??
              'publication',
          );
        else s.pending = p;
      })
      .catch((e) => {
        if (!controller.signal.aborted && live()) s.error = String(e);
      })
      .finally(() => {
        if (live() && s.controller === controller) {
          s.controller = undefined;
          this.markDirty(id, 'settled');
        }
        this.preparationSlots.delete(controller);
        this.peakPreparationMs = Math.max(this.peakPreparationMs, this.clock() - started);
        this.onSlotReleased?.(controller.signal);
      });
  }
  private async prepare(
    context: Context,
    group: GraphicsGroup,
    level: GraphicsLevel,
    signal: AbortSignal,
    request?: GroupPreparationRequest,
    abortSignals = [signal],
  ): Promise<Prepared> {
    const started = request?.startedAt ?? 0;
    const frameId = this.diagnosticHistory?.frameId ?? null;
    const endTrace = this.diagnosticHistory?.beginPreparation('group-prepare');
    const trace = request && new PreparationTrace(this.clock);
    if (request) this.activePreparations.add(request);
    let failureCode: 'FAILED' | 'SHARED_ABORT' | null = null;
    try {
      const prepared = await this.prepareWork(
        context,
        group,
        level,
        signal,
        request && { tier: request.tier, trace },
      );
      prepared.request = request;
      return prepared;
    } catch (error) {
      failureCode =
        error instanceof Error && error.name === 'AbortError' ? 'SHARED_ABORT' : 'FAILED';
      throw error;
    } finally {
      endTrace?.();
      if (request && this.diagnosticHistory) {
        this.activePreparations.delete(request);
        const ended = this.clock();
        const cancelled = cancellationFields(started, ended, abortSignals);
        const preempted = cancelled?.abortReason === 'slot-preempted';
        if (preempted) request.preemptionReported = true;
        this.diagnosticHistory.measure(
          'group.prepare',
          started,
          ended,
          {
            scopeId: this.diagnosticScope,
            groupId: group.groupId,
            to: level,
            tier: preempted ? 'periphery' : request.tier,
            publication: request.publication,
            slotWaitMs: started - request.requestedAt,
            gateWaitMs: request.gateWaitMs,
            ...trace?.finish(ended),
            ...cancelled,
            levelCause: cancelled?.abortReason === 'level-changed' ? request.levelCause : undefined,
            ...(failureCode === 'SHARED_ABORT' && !cancelled
              ? { abortReason: 'shared-abort', wastedMs: ended - started }
              : undefined),
            ok: failureCode === null && !signal.aborted,
            code: signal.aborted ? 'ABORTED' : failureCode,
          },
          'async-elapsed',
          frameId,
          true,
        );
      }
    }
  }
  private async prepareWork(
    context: Context,
    group: GraphicsGroup,
    level: GraphicsLevel,
    signal: AbortSignal,
    observation?: { tier: PreparationTier; trace?: PreparationTrace },
  ): Promise<Prepared> {
    const read = (path: string, requestSignal?: AbortSignal) =>
      context.resources.read(
        path,
        requestSignal ?? signal,
        level === 'near' ? -1e9 : 0,
        observation,
      );
    // A replacement publication or a new player pin can make queued work urgent.
    const urgent = () =>
      context !== this.context || this.playerPins.has(group.groupId) || this.preparingArea();
    if (level === 'far') {
      await context.resources.prefetchGroup(group.groupId, 'far', signal, observation);
      const far = await abortablePreparation(
        this.graphics.prepareFarGroup!(group, read, signal, observation?.trace, urgent),
        signal,
        (view) => view.dispose(),
      );
      if (signal.aborted) {
        far.dispose();
        signal.throwIfAborted();
      }
      return {
        group,
        level,
        members: [],
        manifest: context.manifest,
        far,
        release: () => far.dispose(),
        preparedAt: this.clock(),
      };
    }
    const cell = await loadWorldCell(context.manifest, group.ownerCellId, (path) => read(path)),
      members = groupMembers(group, cell.buildings);
    const release = await abortablePreparation(
      this.graphics.prepareCellAssets(
        context.manifest,
        [...new Set(members.map((m) => m.assetId))],
        read,
        signal,
        observation?.trace,
        urgent,
      ),
      signal,
      (release) => release(),
    );
    if (signal.aborted) {
      release();
      signal.throwIfAborted();
    }
    return { group, level, members, release, manifest: context.manifest, preparedAt: this.clock() };
  }
  private cancelPrepared(prepared: Prepared | undefined, reason: string) {
    if (!prepared) return;
    this.recordCancelledHandoff(prepared, reason);
    prepared.release();
  }
  private recordCancelledHandoff(prepared: Prepared, reason: string, activation?: NearActivation) {
    const request = prepared.request;
    if (!request) return;
    const preempted = reason === 'slot-preempted';
    if (preempted && request.preemptionReported) return;
    this.diagnosticHistory?.event('group.handoff', {
      scopeId: this.diagnosticScope,
      groupId: prepared.group.groupId,
      to: prepared.level,
      tier: preempted ? 'periphery' : request.tier,
      publication: request.publication,
      handoffComplete: true,
      stage: activation ? 'rollback' : 'cancel',
      rollbackReason: activation ? reason : undefined,
      abortReason: activation ? undefined : reason,
      wastedMs: prepared.preparedAt - request.startedAt + (activation?.attachMs ?? 0),
      ok: false,
    });
  }
  private reconcileWork(): ReconcileWork | undefined {
    return this.diagnosticHistory
      ? {
          signatureMs: 0,
          nearReleaseMs: 0,
          retainMs: 0,
          nearMembers: 0,
          nearPrevious: 0,
          released: 0,
          retained: 0,
          transferred: 0,
          expensiveRetains: [],
        }
      : undefined;
  }
  private measureNearWork<T>(
    work: ReconcileWork | undefined,
    stage: 'signatureMs' | 'nearReleaseMs',
    action: () => T,
  ): T {
    if (!work) return action();
    const started = this.clock();
    try {
      return action();
    } finally {
      work[stage] += this.clock() - started;
    }
  }
  private nearEntry(prepared: Prepared, instance: BuildingInstance): NearEntry {
    let signature = this.nearSignatures.get(instance);
    if (signature === undefined) {
      signature = canonicalJson(instance);
      this.nearSignatures.set(instance, signature);
    }
    return {
      groupId: prepared.group.groupId,
      instance,
      signature,
      version: prepared.manifest.assets[instance.assetId].version,
    };
  }
  private retainNear(entry: NearEntry, work?: ReconcileWork, hidden = false) {
    const started = work ? this.clock() : 0;
    try {
      if (hidden) this.graphics.retainStatic(entry.instance, entry.version, { hidden });
      else this.graphics.retainStatic(entry.instance, entry.version);
    } finally {
      if (work) {
        const ms = this.clock() - started;
        work.retainMs += ms;
        recordRetain(work.expensiveRetains, entry.instance.assetId, ms);
      }
    }
  }
  private reconcileNear(touched: GroupChanges, work?: ReconcileWork): void {
    const previous = new Map<string, NearEntry>(),
      next = new Map<string, NearEntry>();
    const released: NearEntry[] = [],
      retained: NearEntry[] = [];
    this.measureNearWork(work, 'signatureMs', () => {
      for (const [groupId, prepared] of touched) {
        for (const id of this.nearByGroup.get(groupId) ?? []) previous.set(id, this.near.get(id)!);
        if (prepared?.level !== 'near') continue;
        for (const instance of prepared.members) {
          const id = instance.entityId;
          const owner = this.near.get(id)?.groupId;
          if (next.has(id) || (owner !== undefined && !touched.has(owner)))
            throw new Error(`Conflicting near group owner: ${id}`);
          if (work) work.nearMembers++;
          next.set(id, this.nearEntry(prepared, instance));
        }
      }
      if (work) work.nearPrevious = previous.size;
      for (const [id, old] of previous) if (!sameNear(old, next.get(id))) released.push(old);
      for (const [id, entry] of next) {
        const old = previous.get(id);
        if (!old || !sameNear(entry, old)) retained.push(entry);
        else if (work && old.groupId !== entry.groupId) work.transferred++;
      }
    });

    // Completed operations are a journal. Keep the old asset pins and indexes until the
    // corresponding scene operations succeed so released entries can be retained again.
    let releasedCount = 0,
      retainedCount = 0;
    const restoreScene = () => {
      const failures: unknown[] = [];
      const undo = (operation: () => void) => {
        try {
          operation();
        } catch (error) {
          failures.push(error);
        }
      };
      for (let i = retainedCount - 1; i >= 0; i--)
        undo(() => this.graphics.releaseStatic(retained[i].instance.entityId));
      for (let i = releasedCount - 1; i >= 0; i--)
        undo(() => this.graphics.retainStatic(released[i].instance, released[i].version));
      if (failures.length) throw new AggregateError(failures, 'Unable to restore near instances');
    };
    try {
      this.measureNearWork(work, 'nearReleaseMs', () => {
        for (const entry of released) {
          this.graphics.releaseStatic(entry.instance.entityId);
          releasedCount++;
        }
      });
      for (const entry of retained) {
        this.retainNear(entry, work);
        retainedCount++;
      }
    } catch (error) {
      throw rollbackOnError(error, restoreScene);
    } finally {
      if (work) {
        work.released = releasedCount;
        work.retained = retainedCount;
      }
    }
    this.replaceNear(touched, previous, next);
  }
  private replaceNear(
    touched: GroupChanges,
    before: ReadonlyMap<string, NearEntry>,
    after: ReadonlyMap<string, NearEntry>,
  ) {
    for (const id of before.keys()) this.near.delete(id);
    for (const groupId of touched.keys()) this.nearByGroup.delete(groupId);
    for (const entry of after.values()) this.insertNear(entry);
  }
  private insertNear(entry: NearEntry) {
    const id = entry.instance.entityId;
    this.near.set(id, entry);
    let ids = this.nearByGroup.get(entry.groupId);
    if (!ids) this.nearByGroup.set(entry.groupId, (ids = new Set()));
    ids.add(id);
  }
  private observeReconcile(
    touched: GroupChanges,
    fields: DiagnosticFields,
    stages: DiagnosticFields,
  ) {
    if (!touched.size) return;
    const work = this.reconcileWork();
    this.observe('group.reconcile', fields, stages, () => this.reconcileNear(touched, work), work);
  }
  /**
   * Times one handoff stage. Stage durations always reach the enclosing `group.handoff`
   * record; a separate stage span is kept only when slow or a new maximum, so frequent
   * short handoffs cannot evict pump/area observations from the shared event ring.
   */
  private observe<T>(
    name: DiagnosticSpan,
    fields: DiagnosticFields,
    stages: DiagnosticFields,
    action: () => T,
    work?: ReconcileWork,
  ): T {
    if (!this.diagnosticHistory) return action();
    const nearCommit =
      name === 'group.reconcile' && fields.stage === 'commit' && fields.to === 'near';
    const started = this.clock(),
      frameId = this.diagnosticHistory.frameId;
    let ok = false;
    try {
      const result = action();
      ok = true;
      return result;
    } finally {
      const ended = this.clock();
      const duration = `${name.slice('group.'.length)}Ms` as keyof DiagnosticFields;
      stages[duration] = Number(stages[duration] ?? 0) + (ended - started);
      if (name === 'group.reconcile') {
        this.diagnosticHistory.addReconcile(
          ended - started,
          fields.pauseSync === true,
          fields.gating === true,
        );
        stages.reconcileCount = Number(stages.reconcileCount ?? 0) + 1;
        stages.nearResident = this.near.size;
      }
      if (work) {
        const { expensiveRetains, ...totals } = work;
        for (const field of Object.keys(totals) as (keyof typeof totals)[])
          stages[field] = Number(stages[field] ?? 0) + totals[field];
        const peaks = retainFields(expensiveRetains);
        Object.assign(stages, peaks);
        fields = { ...fields, ...totals, ...peaks, nearResident: this.near.size };
      }
      if (
        name !== 'group.reconcile' ||
        (fields.stage !== 'attach' && fields.stage !== 'rollback') ||
        ended - started >= RECONCILE_EVENT_MIN_MS ||
        fields.pauseSync === true ||
        !ok
      )
        this.diagnosticHistory.measure(
          name,
          started,
          ended,
          { ...fields, ok },
          'sync-elapsed',
          frameId,
          nearCommit,
        );
    }
  }
  /** Current resident representation counts; O(groups), used by 1 Hz samples only. */
  residency(): { near: number; far: number } {
    let near = 0,
      far = 0;
    for (const s of this.states.values())
      if (s.current?.level === 'near') near++;
      else if (s.current?.level === 'far') far++;
    return { near, far };
  }
  private advanceNear(s: State, deadline: number, gating: boolean, pauseSync: boolean) {
    const old = s.current;
    if (!s.activation) {
      s.activation = {
        prepared: s.pending!,
        retained: [],
        hidden: old?.level === 'far' && !!this.graphics.revealStatics,
        attachMs: 0,
        slices: 0,
        rollbackMs: 0,
        expensiveRetains: [],
      };
      s.pending = undefined;
    }
    const activation = s.activation;
    const { prepared, retained, hidden, rollback } = activation;
    const request = prepared.request;
    const details: DiagnosticFields = {
      scopeId: this.diagnosticScope,
      groupId: s.group.groupId,
      from: old?.level ?? null,
      to: rollback ? (old?.level ?? null) : 'near',
      gating,
      cover: old?.level === 'far' ? 'far' : 'none',
      pauseSync,
      tier: request?.tier,
    };
    const started = this.clock();
    activation.attachStartedAt ??= started;
    const stages: DiagnosticFields = {};
    const work = this.reconcileWork();
    let phase = rollback ? 'rollback' : 'attach';
    let rollbackReason: string | undefined = rollback;
    let ok = false;
    let commitAt: number | undefined;
    let operationMaxMs = 0;
    let budgetOverrunMs = 0;
    const recordOperation = (start: number) => {
      if (!this.diagnosticHistory) return;
      const end = this.clock();
      operationMaxMs = Math.max(operationMaxMs, end - start);
      budgetOverrunMs = Math.max(budgetOverrunMs, end - deadline);
    };
    try {
      if (rollback && retained.length) {
        this.observe(
          'group.reconcile',
          { ...details, stage: phase },
          stages,
          () => {
            this.measureNearWork(work, 'nearReleaseMs', () => {
              let operationAt: number;
              while (retained.length && (operationAt = this.clock()) < deadline) {
                try {
                  this.graphics.releaseStatic(retained.at(-1)!.instance.entityId);
                  retained.pop();
                  if (work) work.released++;
                } finally {
                  recordOperation(operationAt);
                }
              }
            });
          },
          work,
        );
      } else if (!rollback && retained.length < prepared.members.length) {
        try {
          this.observe(
            'group.reconcile',
            { ...details, stage: phase },
            stages,
            () => {
              let operationAt: number;
              while (
                retained.length < prepared.members.length &&
                (operationAt = this.clock()) < deadline
              ) {
                try {
                  const instance = prepared.members[retained.length];
                  const entry = this.measureNearWork(work, 'signatureMs', () => {
                    if (this.near.has(instance.entityId))
                      throw new Error(`Conflicting near group owner: ${instance.entityId}`);
                    if (work) work.nearMembers++;
                    return this.nearEntry(prepared, instance);
                  });
                  this.retainNear(entry, work, hidden);
                  retained.push(entry);
                  if (work) work.retained++;
                } finally {
                  recordOperation(operationAt);
                }
              }
            },
            work,
          );
        } finally {
          activation.attachMs += Number(stages.reconcileMs ?? 0);
          activation.slices++;
        }
      }

      const operationAt = this.clock();
      if (rollback && !retained.length && operationAt < deadline) {
        s.activation = undefined;
        this.markDirty(s.group.groupId, 'rollback');
        try {
          this.observe('group.release', details, stages, () => prepared.release());
        } finally {
          recordOperation(operationAt);
        }
      } else if (
        !rollback &&
        retained.length === prepared.members.length &&
        operationAt < deadline
      ) {
        phase = 'commit';
        commitAt = operationAt;
        this.observe('group.reconcile', { ...details, stage: phase }, stages, () => {
          if (hidden)
            this.graphics.revealStatics!(retained.map(({ instance }) => instance.entityId));
          for (const entry of retained) this.insertNear(entry);
          s.current = prepared;
          s.activation = undefined;
          this.diagnosticHistory?.countNearCommit();
          this.observe('group.release', details, stages, () => old?.release());
        });
      }
      ok = true;
    } catch (error) {
      if (phase === 'attach') {
        activation.rollback = rollbackReason = 'attach-failed';
      } else if (phase === 'commit' && s.activation) {
        // A failed reveal must be undone atomically while the former far view still covers it.
        rollbackReason = 'attach-failed';
        const rollbackStarted = this.clock();
        try {
          this.discardActivation(s);
        } catch (failure) {
          throw new AggregateError([error, failure], 'Unable to roll back near reveal', {
            cause: error,
          });
        } finally {
          activation.rollbackMs += this.clock() - rollbackStarted;
        }
      } else throw error;
      s.error = String(error);
    } finally {
      if (commitAt !== undefined) recordOperation(commitAt);
      const ended = this.clock();
      if (rollback) activation.rollbackMs += ended - started;
      this.peakSwapMs = Math.max(this.peakSwapMs, ended - started);
      if (work)
        for (const sample of work.expensiveRetains)
          recordRetain(activation.expensiveRetains, sample.assetId, sample.ms);
      // Frame history keeps the full totals. Keep detailed events for commits, cancellations
      // and slow slices so ordinary attach slices cannot evict other diagnostics.
      if (
        !s.activation ||
        !ok ||
        pauseSync ||
        budgetOverrunMs >= 1 ||
        Number(stages.reconcileMs ?? 0) >= RECONCILE_EVENT_MIN_MS ||
        Number(stages.retainOpMaxMs ?? 0) > GRAPHICS_STREAMING_POLICY.nearFrameMs
      )
        this.diagnosticHistory?.measure(
          'group.handoff',
          started,
          ended,
          {
            ...details,
            ...stages,
            ...(!s.activation ? retainFields(activation.expensiveRetains) : {}),
            stage: phase,
            handoffComplete: !s.activation,
            rollbackReason,
            preparedToAttachMs: activation.attachStartedAt - prepared.preparedAt,
            jobAgeMs: !s.activation && request ? ended - request.requestedAt : undefined,
            attachMs: activation.attachMs,
            slices: activation.slices,
            rollbackMs: rollbackReason ? activation.rollbackMs : undefined,
            wastedMs:
              !s.activation && rollbackReason && request
                ? prepared.preparedAt - request.startedAt + activation.attachMs
                : undefined,
            attached: retained.length,
            remaining: rollback ? retained.length : prepared.members.length - retained.length,
            budgetOverrunMs,
            operationMaxMs,
            ok,
          },
          'sync-elapsed',
          this.diagnosticHistory.frameId,
          true,
        );
    }
  }
  private discardActivation(s: State) {
    const activation = s.activation;
    if (!activation) return;
    s.activation = undefined;
    this.markDirty(s.group.groupId, 'rollback');
    const failures: unknown[] = [];
    for (let i = activation.retained.length - 1; i >= 0; i--) {
      try {
        this.graphics.releaseStatic(activation.retained[i].instance.entityId);
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      activation.prepared.release();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, 'Unable to release near activation');
  }
  pump(deadline: number, areaNotReadyPause = false) {
    if (!this.enabled) return;
    const now = this.clock();
    const gateDeadline =
      now +
      (areaNotReadyPause
        ? GRAPHICS_STREAMING_POLICY.nearPauseFrameMs
        : GRAPHICS_STREAMING_POLICY.nearGateFrameMs);
    const work = [];
    for (const [id, s] of this.states) {
      if (
        this.staged
          ? !s.activation?.rollback
          : !s.pending && !s.activation && (s.wanted || (s.releaseAt ?? Infinity) > now)
      )
        continue;
      const near = !!s.activation || s.pending?.level === 'near';
      const gating = near && !s.activation?.rollback && this.playerPins.has(id);
      const priority = gating ? 0 : s.activation?.rollback ? 1 : s.activation ? 2 : near ? 3 : 4;
      work.push({ id, s, near, gating, priority });
    }
    work.sort((a, b) => a.priority - b.priority);
    for (const { id, s, near, gating } of work) {
      const workDeadline = gating ? gateDeadline : deadline;
      if (this.clock() >= workDeadline) {
        if (gating) continue;
        break;
      }
      if (near) {
        this.advanceNear(s, workDeadline, gating, gating && areaNotReadyPause);
        continue;
      }
      const started = this.clock();
      const from = s.current?.level ?? null;
      const request = s.pending?.request;
      const details: DiagnosticFields = {
        scopeId: this.diagnosticScope,
        groupId: id,
        from,
        to: s.pending?.level ?? null,
        stage: s.pending ? 'commit' : 'release',
        tier: request?.tier,
        levelCause: from === 'near' && s.pending?.level === 'far' ? s.levelCause : undefined,
        preparedToAttachMs: s.pending ? started - s.pending.preparedAt : undefined,
      };
      const stages: DiagnosticFields = {};
      let ok = false;
      try {
        if (s.pending) {
          const old = s.current,
            prepared = s.pending;
          s.pending = undefined;
          try {
            this.observe('group.activate', details, stages, () => prepared.far?.activate());
            this.observeReconcile(new Map([[id, prepared]]), details, stages);
          } catch (error) {
            details.rollbackReason = 'far-handoff-failed';
            if (request) details.wastedMs = prepared.preparedAt - request.startedAt;
            const failure = rollbackOnError(error, prepared.release);
            s.error = String(failure);
            this.markDirty(id, 'rollback');
            throw failure;
          }
          s.current = prepared;
          this.observe('group.release', details, stages, () => old?.release());
        }
        if (!s.wanted && (s.releaseAt ?? Infinity) <= this.clock()) {
          abortPreparation(s.controller, 'unwanted', this.clock);
          const old = s.current;
          try {
            this.observeReconcile(new Map([[id, undefined]]), { ...details, to: null }, stages);
          } catch (error) {
            s.error = String(error);
            throw error;
          }
          s.current = undefined;
          this.states.delete(id);
          this.observe('group.release', details, stages, () => old?.release());
        }
        this.peakSwapMs = Math.max(this.peakSwapMs, this.clock() - started);
        ok = true;
      } finally {
        const ended = this.diagnosticHistory ? this.clock() : started;
        this.diagnosticHistory?.measure(
          'group.handoff',
          started,
          ended,
          {
            ...details,
            ...stages,
            to: s.current?.level ?? null,
            handoffComplete: true,
            jobAgeMs: request ? ended - request.requestedAt : undefined,
            attachMs: request
              ? Number(stages.activateMs ?? 0) + Number(stages.reconcileMs ?? 0)
              : undefined,
            slices: request ? 1 : undefined,
            ok,
          },
          'sync-elapsed',
          this.diagnosticHistory.frameId,
          true,
        );
      }
    }
  }
  async stage(context: Context, parentSignal: AbortSignal) {
    const controller = new AbortController(),
      signal = AbortSignal.any([parentSignal, controller.signal]);
    this.generation++;
    for (const s of this.states.values()) {
      abortPreparation(s.controller, 'publication', this.clock);
      s.controller = undefined;
      this.cancelPrepared(s.pending, 'publication');
      s.pending = undefined;
      if (s.activation) s.activation.rollback ??= 'publication';
    }
    const states = new Map<string, State>(),
      stage = { context, states, controller };
    this.staged = stage;
    const groups = context.manifest.graphics?.groups ?? [];
    const coverage = new GraphicsCoverage(this.graphics);
    coverage.ensure(context.manifest, this.visual);
    this.planning.projections += coverage.counts.projections;
    this.planning.stageEvaluations += groups.length;
    const playerPins = this.playerPinsFor(context.manifest);
    const editor = this.graphics.graphicsEditorPins?.();
    const requestedAt = this.diagnosticHistory ? this.clock() : undefined;
    const work = groups.flatMap((group) => {
      const old = this.states.get(group.groupId);
      const selection = evaluateGroup(
        coverage.group(group.groupId),
        playerPins.has(group.groupId),
        editor?.has(group.groupId) ?? false,
        old,
      );
      const { wanted, level } = selection;
      if (!wanted && !old?.current) return [];
      const releaseAt = wanted
        ? undefined
        : (old?.releaseAt ?? this.clock() + GRAPHICS_STREAMING_POLICY.releaseMs);
      if (!wanted && releaseAt! <= this.clock()) return [];
      const s: State = {
        ...old,
        group,
        selection,
        wanted: level,
        levelCause: selection.cause,
        releaseAt,
        pending: undefined,
        activation: undefined,
        controller: undefined,
        error: undefined,
        current: undefined,
        requestedAt,
      };
      states.set(group.groupId, s);
      return [{ old, s }];
    });
    let cursor = 0;
    const prepare = async () => {
      while (cursor < work.length) {
        signal.throwIfAborted();
        const { old, s } = work[cursor++],
          group = s.group;
        if (
          old?.current &&
          old.current.level === (s.wanted ?? old.current.level) &&
          canonicalJson(graphicsGroupIdentity(old.current.manifest, old.current.group)) ===
            canonicalJson(graphicsGroupIdentity(context.manifest, group)) &&
          (old.current.level === 'far' ||
            old.current.members.every(
              (i) =>
                old.current!.manifest.assets[i.assetId].version ===
                context.manifest.assets[i.assetId].version,
            ))
        ) {
          s.current = old.current;
          continue;
        }
        // Grace keeps the unchanged old view alive; it must not download a changed
        // offscreen replacement or make publication adoption depend on that fetch.
        if (!s.wanted) {
          states.delete(group.groupId);
          continue;
        }
        const request =
          requestedAt === undefined
            ? undefined
            : {
                requestedAt,
                startedAt: this.clock(),
                tier: this.need(s, playerPins),
                publication: true,
              };
        const prepared = await this.prepare(
          context,
          group,
          s.wanted ?? old?.current?.level ?? 'far',
          signal,
          request,
          [controller.signal, parentSignal],
        );
        if (signal.aborted || this.staged !== stage) {
          this.cancelPrepared(
            prepared,
            cancellationFields(request?.startedAt ?? 0, this.clock(), [
              controller.signal,
              parentSignal,
            ])?.abortReason ?? 'publication-cancelled',
          );
          throw new DOMException('Cancelled', 'AbortError');
        }
        s.current = prepared;
      }
    };
    const worker = async () => {
      try {
        await prepare();
      } catch (error) {
        abortPreparation(controller, 'publication-failed', this.clock);
        throw error;
      }
    };
    const results = await Promise.allSettled([worker(), worker(), worker()]);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    signal.throwIfAborted();
  }
  adopt() {
    if (!this.staged) return;
    if (!this.canAdopt)
      throw new Error('Near activation rollback must finish before publication adoption');
    const started = this.diagnosticHistory ? this.clock() : 0;
    const { context, states } = this.staged;
    const previous = this.states;
    const touched = new Map<string, Prepared | undefined>();
    for (const [id, s] of states)
      if (s.current !== previous.get(id)?.current) touched.set(id, s.current);
    for (const [id, s] of previous) if (s.current && !states.has(id)) touched.set(id, undefined);
    const details: DiagnosticFields = {
        scopeId: this.diagnosticScope,
        count: touched.size,
        groupId: touched.size === 1 ? touched.keys().next().value : undefined,
      },
      stages: DiagnosticFields = {};
    let ok = false;
    try {
      try {
        for (const prepared of touched.values()) prepared?.far?.activate();
        this.observeReconcile(touched, details, stages);
      } catch (error) {
        details.rollbackReason = 'adopt-failed';
        throw rollbackOnError(error, () => this.cancelStage('publication-failed'));
      }
      for (const [id, s] of states) {
        s.gateSince = previous.get(id)?.gateSince ?? this.gateSinceWithoutState.get(id);
        this.gateSinceWithoutState.delete(id);
        if (s.current) {
          s.current.manifest = context.manifest;
          s.current.group = s.group;
        }
      }
      this.states = states;
      this.context = context;
      this.indexContext();
      this.staged = undefined;
      this.releaseReplaced(previous, states);
      this.dirtyAll = true;
      this.cameraCoverage.countReason('adopt');
      this.update();
      ok = true;
    } finally {
      this.diagnosticHistory?.measure(
        'group.adopt',
        started,
        this.clock(),
        { ...details, ...stages, ok },
        'sync-elapsed',
        this.diagnosticHistory.frameId,
        true,
      );
    }
  }
  cancelStage(reason: PreparationAbortReason = 'publication-cancelled') {
    const stage = this.staged;
    if (!stage) return;
    this.staged = undefined;
    this.dirtyAll = true;
    this.cameraCoverage.countReason('cancelStage');
    abortPreparation(stage.controller, reason, this.clock);
    this.releaseReplaced(stage.states, this.states, reason);
  }
  private releaseReplaced(
    states: Map<string, State>,
    kept: Map<string, State>,
    reason?: PreparationAbortReason,
  ) {
    const failures: unknown[] = [];
    for (const [id, s] of states) {
      if (!s.current || s.current === kept.get(id)?.current) continue;
      try {
        if (reason) this.cancelPrepared(s.current, reason);
        else s.current.release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Unable to release group views');
  }
  readyCell(id: string) {
    return (
      !this.enabled ||
      (this.groupsByCell.get(id) ?? []).every((groupId) => {
        const s = this.states.get(groupId);
        return !s?.wanted || !!s.current;
      })
    );
  }
  get ready() {
    return (
      !this.enabled ||
      [...this.states.values()].every(
        (s) => !s.wanted || (s.current?.level === s.wanted && !s.error),
      )
    );
  }
  get problem() {
    return [...this.states.values()].find((s) => s.wanted && s.error)?.error;
  }
  readyRadius(center: Vec3, targetRadius: number) {
    if (!this.enabled || !this.visual) return targetRadius;
    let radius = targetRadius;
    for (const group of this.cameraCoverage.visibleGroups) {
      const state = this.states.get(group.groupId);
      if (!state?.current) radius = Math.min(radius, distanceToBoundsXZ(center, group.bounds));
    }
    return radius;
  }
  retry() {
    for (const s of this.states.values()) {
      if (s.error && this.diagnosticHistory) s.requestedAt = this.clock();
      s.error = undefined;
    }
  }
  *definitions(): Iterable<BuildingInstance> {
    for (const state of this.states.values()) {
      yield* state.current?.members ?? [];
      yield* state.pending?.members ?? [];
      yield* state.activation?.prepared.members ?? [];
    }
  }
  diagnostics() {
    return [...this.states.values()].map((s) => {
      const { visible, preload, retained, pinned } = s.selection;
      const activation = s.activation;
      return {
        id: s.group.groupId,
        version: s.group.version,
        wanted: s.wanted,
        current: s.current?.level,
        pending: s.pending?.level,
        preparing: !!s.controller,
        activating: activation
          ? {
              attached: activation.retained.length,
              total: activation.prepared.members.length,
              cover: s.current?.level === 'far' ? 'far' : 'none',
              gating: this.playerPins.has(s.group.groupId),
              rollback: !!activation.rollback,
              displayed: activation.retained.filter(
                ({ instance }) =>
                  this.graphics.isStaticVisible?.(instance.entityId) ?? !activation.hidden,
              ).length,
            }
          : undefined,
        farActive: s.current?.level === 'far' && s.current.far?.active !== false,
        error: s.error,
        nearInstances: s.current?.members.length ?? 0,
        geometryBytes: s.current?.level === 'far' ? s.group.far.geometryBytes : 0,
        residentFarGeometryBytes:
          (s.current?.far?.geometryBytes ?? 0) + (s.pending?.far?.geometryBytes ?? 0),
        visible,
        preload,
        retained,
        pinned,
        releaseAt: s.releaseAt,
      };
    });
  }
  planningCounters(): Readonly<PlanningCounts> {
    return {
      ...this.planning,
      reasons: { ...this.planning.reasons },
      levelChanges: { ...this.levelChanges },
    };
  }
  /** Full reference evaluation using the published camera revision and the old margin tests. */
  debugSelectionMismatches(): string[] {
    const area = this.visual;
    if (!this.enabled || !area || this.staged) return [];
    const editor = this.graphics.graphicsEditorPins?.();
    const players = this.playerPinsFor(this.context.manifest);
    const anchored = this.cameraCoverage.versioned;
    const mismatches: string[] = [];
    for (const [id, group] of this.groupsById) {
      const { bounds } = group;
      const projection = this.graphics.projectGraphicsGroup?.(bounds, id, false, anchored) ?? {
        pixels: Infinity,
        visible: true,
        nearPlane: false,
      };
      const reference: GroupCoverage = {
        visible: inGraphicsArea(bounds, area, 0, this.graphics, anchored),
        preload: inGraphicsArea(
          bounds,
          area,
          GRAPHICS_STREAMING_POLICY.preloadMargin,
          this.graphics,
          anchored,
        ),
        retain: inGraphicsArea(
          bounds,
          area,
          GRAPHICS_STREAMING_POLICY.retainMargin,
          this.graphics,
          anchored,
        ),
        cameraPinned: !!projection.pinned,
        projection,
      };
      const cached = this.cameraCoverage.group(id);
      const state = this.states.get(id);
      const expected = evaluateGroup(reference, players.has(id), editor?.has(id) ?? false, state);
      if (
        reference.visible !== cached.visible ||
        reference.preload !== cached.preload ||
        reference.retain !== cached.retain ||
        reference.cameraPinned !== cached.cameraPinned ||
        state?.wanted !== expected.level ||
        (state &&
          (state.selection.visible !== expected.visible ||
            state.selection.preload !== expected.preload ||
            state.selection.retained !== expected.retained ||
            state.selection.pinned !== expected.pinned))
      )
        mismatches.push(id);
    }
    this.planning.diagnosticEvaluations += this.groupsById.size;
    this.planning.planningMismatches += mismatches.length;
    return mismatches;
  }
  dispose() {
    this.trackNearCover(false);
    this.generation++;
    const failures: unknown[] = [];
    const release = (action: () => void) => {
      try {
        action();
      } catch (error) {
        failures.push(error);
      }
    };
    release(() => this.cancelStage('disposed'));
    for (const s of this.states.values()) {
      abortPreparation(s.controller, 'disposed', this.clock);
      release(() => this.cancelPrepared(s.pending, 'disposed'));
      release(() => {
        if (s.activation)
          this.recordCancelledHandoff(
            s.activation.prepared,
            s.activation.rollback ?? 'disposed',
            s.activation,
          );
        this.discardActivation(s);
      });
    }
    for (const id of this.near.keys()) release(() => this.graphics.releaseStatic(id));
    this.near.clear();
    this.nearByGroup.clear();
    for (const s of this.states.values()) release(() => s.current?.release());
    this.states.clear();
    this.gateSinceWithoutState.clear();
    if (failures.length) throw new AggregateError(failures, 'Unable to release group graphics');
  }
}
