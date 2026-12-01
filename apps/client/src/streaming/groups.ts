import { abortablePreparation } from './preparation';
import type {
  DiagnosticFields,
  DiagnosticSpan,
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
  type GraphicsProjection,
} from './graphics-plan';
type Context = { manifest: WorldManifest; resources: VerifiedResources };
export interface FarGroupView {
  activate(): void;
  dispose(): void;
}
type Prepared = {
  group: GraphicsGroup;
  level: GraphicsLevel;
  members: BuildingInstance[];
  release: () => void;
  far?: FarGroupView;
  manifest: WorldManifest;
};
type State = {
  group: GraphicsGroup;
  wanted?: GraphicsLevel;
  current?: Prepared;
  pending?: Prepared;
  controller?: AbortController;
  error?: string;
  releaseAt?: number;
};
type NearEntry = {
  groupId: string;
  instance: BuildingInstance;
  signature: string;
  version: string;
};
type GroupChanges = ReadonlyMap<string, Prepared | undefined>;
type ReconcileWork = {
  signatureMs: number;
  nearReleaseMs: number;
  retainMs: number;
  nearMembers: number;
  nearPrevious: number;
  released: number;
  retained: number;
  transferred: number;
};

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
  private coverage = new Map<string, string[]>();
  private visual?: { center: Vec3; radius: number };
  private generation = 0;
  private planVersion = 0;
  private scheduledPlan = -1;
  private staged?: { context: Context; states: Map<string, State>; controller: AbortController };
  private readonly near = new Map<string, NearEntry>();
  private readonly nearByGroup = new Map<string, Set<string>>();
  // Owner-cell definitions are immutable after loading. Asset versions are compared separately.
  private readonly nearSignatures = new WeakMap<BuildingInstance, string>();
  preparing = 0;
  peakSwapMs = 0;
  peakPreparationMs = 0;
  constructor(
    private context: Context,
    private graphics: CellGraphics,
    private clock: () => number,
    private readonly diagnosticHistory?: SessionHistory,
    private readonly diagnosticScope: number | null = null,
  ) {
    this.indexContext();
  }
  private indexContext() {
    this.coverage.clear();
    for (const g of this.context.manifest.graphics?.groups ?? [])
      for (const id of g.coverageCellIds) {
        let groups = this.coverage.get(id);
        if (!groups) this.coverage.set(id, (groups = []));
        groups.push(g.groupId);
      }
    this.setPlayers(this.players);
  }
  get enabled() {
    return !!this.context.manifest.graphics && !!this.graphics.prepareFarGroup;
  }
  setPlayers(players: Vec3[]) {
    this.players = players;
    this.playerPins = new Set(
      (this.context.manifest.graphics?.groups ?? [])
        .filter((g) =>
          players.some((p) => distanceToBoundsXZ(p, g.bounds) <= GRAPHICS_LOD_POLICY.playerRadius),
        )
        .map((g) => g.groupId),
    );
  }
  reservePreparationSlot() {
    if (this.preparing < 4) return;
    const candidates = [...this.states.values()]
      .filter((s) => s.controller && !s.controller.signal.aborted)
      .sort((a, b) => (a.wanted === 'far' ? -1 : 0) - (b.wanted === 'far' ? -1 : 0));
    candidates[0]?.controller?.abort();
  }
  get playerReady() {
    return (
      !this.enabled ||
      [...this.playerPins].every((id) => {
        const s = this.states.get(id);
        return s?.current?.level === 'near' && !s.error;
      })
    );
  }
  get playerProblem() {
    return [...this.playerPins].map((id) => this.states.get(id)?.error).find(Boolean);
  }
  plan(center: Vec3, radius: number) {
    this.visual = { center, radius };
    this.planVersion++;
    this.refresh();
  }
  private refresh() {
    if (!this.enabled || !this.visual || this.staged) return;
    for (const group of this.context.manifest.graphics!.groups) {
      let s = this.states.get(group.groupId);
      const { wanted, level } = this.selection(group, s);
      if (!s && !wanted) continue;
      if (!s) {
        s = { group };
        this.states.set(group.groupId, s);
      }
      if (level !== s.wanted) {
        s.wanted = level;
        s.controller?.abort();
        s.pending?.release();
        s.pending = undefined;
        s.error = undefined;
      }
      if (wanted) s.releaseAt = undefined;
      else s.releaseAt ??= this.clock() + GRAPHICS_STREAMING_POLICY.releaseMs;
    }
  }
  /** Both ordinary loading and live-publication staging obey the same camera policy. */
  private selection(group: GraphicsGroup, previous?: State) {
    const projection: GraphicsProjection = this.graphics.projectGraphicsGroup?.(
      group.bounds,
      group.groupId,
    ) ?? { pixels: Infinity, visible: true, nearPlane: false };
    const pinned =
      !!projection.pinned ||
      this.players.some(
        (p) => distanceToBoundsXZ(p, group.bounds) <= GRAPHICS_LOD_POLICY.playerRadius,
      );
    const visible = this.visual
      ? inGraphicsArea(group.bounds, this.visual, 0, this.graphics)
      : false;
    const preload = this.visual
      ? inGraphicsArea(
          group.bounds,
          this.visual,
          GRAPHICS_STREAMING_POLICY.preloadMargin,
          this.graphics,
        )
      : false;
    const retained = this.visual
      ? inGraphicsArea(
          group.bounds,
          this.visual,
          GRAPHICS_STREAMING_POLICY.retainMargin,
          this.graphics,
        )
      : false;
    const held = !!(
      previous?.current ||
      previous?.pending ||
      (previous?.controller && !previous.controller.signal.aborted)
    );
    const wanted = pinned || preload || (held && retained);
    return {
      visible,
      preload,
      retained,
      pinned,
      wanted,
      level: wanted
        ? graphicsLevel(
            group.bounds,
            projection,
            this.players,
            previous?.wanted ?? previous?.current?.level,
          )
        : undefined,
    };
  }
  schedule(available: number) {
    if (this.scheduledPlan === this.planVersion) this.refresh();
    this.scheduledPlan = this.planVersion;
    if (!this.enabled || this.staged) return;
    const pending = [...this.states.values()]
      .filter(
        (s) => s.wanted && s.current?.level !== s.wanted && !s.controller && !s.pending && !s.error,
      )
      .sort(
        (a, b) =>
          (a.wanted === 'near' ? -1e6 : 0) -
          (b.wanted === 'near' ? -1e6 : 0) +
          (this.visual
            ? distanceToBoundsXZ(this.visual.center, a.group.bounds) -
              distanceToBoundsXZ(this.visual.center, b.group.bounds)
            : 0),
      );
    for (const s of pending) {
      if (available-- <= 0) break;
      const controller = new AbortController();
      s.controller = controller;
      this.preparing++;
      const generation = this.generation,
        context = this.context,
        level = s.wanted!;
      const started = this.clock();
      void this.prepare(context, s.group, level, controller.signal)
        .then((p) => {
          if (controller.signal.aborted || generation !== this.generation || s.wanted !== level)
            p.release();
          else s.pending = p;
        })
        .catch((e) => {
          if (!controller.signal.aborted && generation === this.generation) s.error = String(e);
        })
        .finally(() => {
          if (s.controller === controller) s.controller = undefined;
          this.preparing--;
          this.peakPreparationMs = Math.max(this.peakPreparationMs, this.clock() - started);
        });
    }
  }
  private async prepare(
    context: Context,
    group: GraphicsGroup,
    level: GraphicsLevel,
    signal: AbortSignal,
  ): Promise<Prepared> {
    const started = this.diagnosticHistory ? this.clock() : 0;
    const frameId = this.diagnosticHistory?.frameId ?? null;
    let failureCode: 'FAILED' | 'SHARED_ABORT' | null = null;
    try {
      return await this.prepareWork(context, group, level, signal);
    } catch (error) {
      failureCode =
        error instanceof Error && error.name === 'AbortError' ? 'SHARED_ABORT' : 'FAILED';
      throw error;
    } finally {
      this.diagnosticHistory?.measure(
        'group.prepare',
        started,
        this.clock(),
        {
          scopeId: this.diagnosticScope,
          groupId: group.groupId,
          to: level,
          ok: failureCode === null,
          code: signal.aborted ? 'ABORTED' : failureCode,
        },
        'async-elapsed',
        frameId,
        true,
      );
    }
  }
  private async prepareWork(
    context: Context,
    group: GraphicsGroup,
    level: GraphicsLevel,
    signal: AbortSignal,
  ): Promise<Prepared> {
    const read = (path: string, requestSignal?: AbortSignal) =>
      context.resources.read(path, requestSignal ?? signal, level === 'near' ? -1e9 : 0);
    if (level === 'far') {
      await context.resources.prefetchGroup(group.groupId, 'far', signal);
      const far = await abortablePreparation(
        this.graphics.prepareFarGroup!(group, read, signal),
        signal,
        (view) => view.dispose(),
      );
      this.graphics.recordGraphicsResidency?.();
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
      ),
      signal,
      (release) => release(),
    );
    this.graphics.recordGraphicsResidency?.();
    if (signal.aborted) {
      release();
      signal.throwIfAborted();
    }
    return { group, level, members, release, manifest: context.manifest };
  }
  private measureNearWork(
    work: ReconcileWork | undefined,
    stage: 'signatureMs' | 'nearReleaseMs' | 'retainMs',
    action: () => void,
  ) {
    if (!work) return action();
    const started = this.clock();
    try {
      action();
    } finally {
      work[stage] = this.clock() - started;
    }
  }
  private reconcileNear(touched: GroupChanges, work?: ReconcileWork): () => void {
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
          let signature = this.nearSignatures.get(instance);
          if (signature === undefined) {
            signature = canonicalJson(instance);
            this.nearSignatures.set(instance, signature);
          }
          next.set(id, {
            groupId,
            instance,
            signature,
            version: prepared.manifest.assets[instance.assetId].version,
          });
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
      this.measureNearWork(work, 'retainMs', () => {
        for (const entry of retained) {
          this.graphics.retainStatic(entry.instance, entry.version);
          retainedCount++;
        }
      });
    } catch (error) {
      throw rollbackOnError(error, restoreScene);
    } finally {
      if (work) {
        work.released = releasedCount;
        work.retained = retainedCount;
      }
    }
    this.replaceNear(touched, previous, next);
    return () => {
      restoreScene();
      this.replaceNear(touched, next, previous);
    };
  }
  private replaceNear(
    touched: GroupChanges,
    before: ReadonlyMap<string, NearEntry>,
    after: ReadonlyMap<string, NearEntry>,
  ) {
    for (const id of before.keys()) this.near.delete(id);
    for (const groupId of touched.keys()) this.nearByGroup.delete(groupId);
    for (const [id, entry] of after) {
      this.near.set(id, entry);
      let ids = this.nearByGroup.get(entry.groupId);
      if (!ids) this.nearByGroup.set(entry.groupId, (ids = new Set()));
      ids.add(id);
    }
  }
  private observeReconcile(
    touched: GroupChanges,
    fields: DiagnosticFields,
    stages: DiagnosticFields,
    recordResidency = false,
  ) {
    const work = this.diagnosticHistory
      ? {
          signatureMs: 0,
          nearReleaseMs: 0,
          retainMs: 0,
          nearMembers: 0,
          nearPrevious: 0,
          released: 0,
          retained: 0,
          transferred: 0,
        }
      : undefined;
    const undo = touched.size
      ? this.observe(
          'group.reconcile',
          fields,
          stages,
          () => this.reconcileNear(touched, work),
          work,
        )
      : undefined;
    if (!recordResidency) return;
    try {
      this.observe('group.residency', fields, stages, () =>
        this.graphics.recordGraphicsResidency?.(),
      );
    } catch (error) {
      const failure = undo ? rollbackOnError(error, undo) : error;
      if (work) stages.nearResident = this.near.size;
      throw failure;
    }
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
      if (work) {
        const totals = { ...work, reconcileCount: 1 };
        for (const field of Object.keys(totals) as (keyof typeof totals)[])
          stages[field] = Number(stages[field] ?? 0) + totals[field];
        stages.nearResident = this.near.size;
        fields = { ...fields, ...totals, nearResident: this.near.size };
      }
      this.diagnosticHistory.measure(
        name,
        started,
        ended,
        { ...fields, ok },
        'sync-elapsed',
        frameId,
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
  pump(deadline: number) {
    if (!this.enabled || this.staged) return;
    const now = this.clock();
    const work = [...this.states]
      .filter(([, s]) => s.pending || (!s.wanted && (s.releaseAt ?? Infinity) <= now))
      .sort(
        ([, a], [, b]) =>
          (a.pending?.level === 'near' ? -1 : 0) - (b.pending?.level === 'near' ? -1 : 0),
      );
    for (const [id, s] of work) {
      if (this.clock() >= deadline) break;
      const started = this.clock();
      const from = s.current?.level ?? null;
      const details = {
          scopeId: this.diagnosticScope,
          groupId: id,
          from,
          to: s.pending?.level ?? null,
        },
        stages: DiagnosticFields = {};
      let ok = false;
      try {
        if (s.pending) {
          const old = s.current,
            prepared = s.pending;
          s.pending = undefined;
          try {
            this.observe('group.activate', details, stages, () => prepared.far?.activate());
            this.observeReconcile(new Map([[id, prepared]]), details, stages, true);
          } catch (error) {
            const failure = rollbackOnError(error, prepared.release);
            s.error = String(failure);
            throw failure;
          }
          // A far view covers the group until all near members are attached.
          s.current = prepared;
          this.observe('group.release', details, stages, () => old?.release());
        }
        if (!s.wanted && (s.releaseAt ?? Infinity) <= this.clock()) {
          s.controller?.abort();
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
        this.diagnosticHistory?.measure(
          'group.handoff',
          started,
          this.clock(),
          { ...details, ...stages, to: s.current?.level ?? null, ok },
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
      s.controller?.abort();
      s.pending?.release();
      s.pending = undefined;
    }
    const states = new Map<string, State>(),
      stage = { context, states, controller };
    this.staged = stage;
    const groups = new Map(context.manifest.graphics?.groups.map((g) => [g.groupId, g]) ?? []);
    const work = [...groups.values()].flatMap((group) => {
      const old = this.states.get(group.groupId);
      const { wanted, level } = this.selection(group, old);
      if (!wanted && !old?.current) return [];
      const releaseAt = wanted
        ? undefined
        : (old?.releaseAt ?? this.clock() + GRAPHICS_STREAMING_POLICY.releaseMs);
      if (!wanted && releaseAt! <= this.clock()) return [];
      const s: State = {
        ...old,
        group,
        wanted: level,
        releaseAt,
        pending: undefined,
        controller: undefined,
        error: undefined,
        current: undefined,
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
        const prepared = await this.prepare(
          context,
          group,
          s.wanted ?? old?.current?.level ?? 'far',
          signal,
        );
        if (signal.aborted || this.staged !== stage) {
          prepared.release();
          throw new DOMException('Cancelled', 'AbortError');
        }
        s.current = prepared;
      }
    };
    const worker = async () => {
      try {
        await prepare();
      } catch (error) {
        controller.abort();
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
        this.observeReconcile(touched, details, stages, true);
      } catch (error) {
        throw rollbackOnError(error, () => this.cancelStage());
      }
      for (const s of states.values())
        if (s.current) {
          s.current.manifest = context.manifest;
          s.current.group = s.group;
        }
      this.states = states;
      this.context = context;
      this.indexContext();
      this.staged = undefined;
      this.releaseReplaced(previous, states);
      this.refresh();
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
  cancelStage() {
    const stage = this.staged;
    if (!stage) return;
    this.staged = undefined;
    stage.controller.abort();
    this.releaseReplaced(stage.states, this.states);
  }
  private releaseReplaced(states: Map<string, State>, kept: Map<string, State>) {
    const failures: unknown[] = [];
    for (const [id, s] of states) {
      if (!s.current || s.current === kept.get(id)?.current) continue;
      try {
        s.current.release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Unable to release group views');
  }
  readyCell(id: string) {
    return (
      !this.enabled ||
      (this.coverage.get(id) ?? []).every((groupId) => {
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
    for (const group of this.context.manifest.graphics!.groups) {
      if (!inGraphicsArea(group.bounds, this.visual, 0, this.graphics)) continue;
      const state = this.states.get(group.groupId);
      if (!state?.current) radius = Math.min(radius, distanceToBoundsXZ(center, group.bounds));
    }
    return radius;
  }
  retry() {
    for (const s of this.states.values()) s.error = undefined;
  }
  *definitions(): Iterable<BuildingInstance> {
    for (const state of this.states.values()) {
      yield* state.current?.members ?? [];
      yield* state.pending?.members ?? [];
    }
  }
  diagnostics() {
    return [...this.states.values()].map((s) => {
      const { visible, preload, retained, pinned } = this.selection(s.group, s);
      return {
        id: s.group.groupId,
        version: s.group.version,
        wanted: s.wanted,
        current: s.current?.level,
        pending: s.pending?.level,
        preparing: !!s.controller,
        error: s.error,
        nearInstances: s.current?.members.length ?? 0,
        geometryBytes: s.current?.level === 'far' ? s.group.far.geometryBytes : 0,
        visible,
        preload,
        retained,
        pinned,
        releaseAt: s.releaseAt,
      };
    });
  }
  dispose() {
    this.generation++;
    this.cancelStage();
    for (const s of this.states.values()) {
      s.controller?.abort();
      s.pending?.release();
    }
    for (const id of this.near.keys()) this.graphics.releaseStatic(id);
    this.near.clear();
    this.nearByGroup.clear();
    for (const s of this.states.values()) s.current?.release();
    this.states.clear();
  }
}
