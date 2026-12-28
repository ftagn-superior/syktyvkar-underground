import type { Bounds, GraphicsGroup, WorldCellManifest, WorldManifest } from '@su/contracts';
import type {
  PlanningCounts,
  PlanningReason,
  SessionHistory,
} from '../diagnostics/session-history';
import type { CellGraphics } from './cells';
import {
  GRAPHICS_STREAMING_POLICY,
  inGraphicsArea,
  type GraphicsArea,
  type GraphicsProjection,
} from './graphics-plan';

export type CellCoverage = { visible: boolean; preload: boolean; retain: boolean };
export type GroupCoverage = CellCoverage & {
  cameraPinned: boolean;
  projection?: GraphicsProjection;
};

const OUTSIDE: CellCoverage = { visible: false, preload: false, retain: false };
const NO_GROUP_COVERAGE: GroupCoverage = { ...OUTSIDE, cameraPinned: false };
const DEFAULT_PROJECTION: GraphicsProjection = {
  pixels: Infinity,
  visible: true,
  nearPlane: false,
};

type Planes = ReturnType<NonNullable<CellGraphics['graphicsViewPlanes']>>;
const GUARD = 25;

/** Maximum change of a plane equation anywhere in the world, including the retention margin. */
function coversView(anchor: Planes, planes: Planes, { min, max }: Bounds): boolean {
  const margin = GRAPHICS_STREAMING_POLICY.retainMargin;
  return (
    anchor.length === planes.length &&
    planes.every(({ normal, d }, index) => {
      const old = anchor[index];
      return (
        Math.abs(d - old.d) +
          Math.abs(normal.x - old.normal.x) *
            (Math.max(Math.abs(min.x), Math.abs(max.x)) + margin) +
          Math.abs(normal.y - old.normal.y) * Math.max(Math.abs(min.y), Math.abs(max.y)) +
          Math.abs(normal.z - old.normal.z) *
            (Math.max(Math.abs(min.z), Math.abs(max.z)) + margin) <
        GUARD
      );
    })
  );
}

/** Only cells close to a clipping plane can cross a threshold while the plan holds. */
function planCells(manifest: WorldManifest, planes: Planes) {
  const entries: { cell: WorldCellManifest; fixed?: CellCoverage }[] = [];
  for (const cell of manifest.cells) {
    const { min, max } = cell.bounds;
    let visible = Infinity,
      preload = Infinity,
      retain = Infinity;
    for (const {
      normal: { x, y, z },
      d,
    } of planes) {
      const distance =
        x * (x >= 0 ? max.x : min.x) +
        y * (y >= 0 ? max.y : min.y) +
        z * (z >= 0 ? max.z : min.z) +
        d;
      const scale = Math.abs(x) + Math.abs(z);
      visible = Math.min(visible, distance);
      preload = Math.min(preload, distance + scale * GRAPHICS_STREAMING_POLICY.preloadMargin);
      retain = Math.min(retain, distance + scale * GRAPHICS_STREAMING_POLICY.retainMargin);
      if (retain < -GUARD) break;
    }
    if (retain < -GUARD) continue;
    const stable = Math.min(Math.abs(visible), Math.abs(preload), Math.abs(retain)) > GUARD;
    entries.push({
      cell,
      fixed: stable ? { visible: visible > 0, preload: preload > 0, retain: true } : undefined,
    });
  }
  return { manifest, planes, entries };
}

export class GraphicsCoverage {
  private plan?: ReturnType<typeof planCells>;
  private current?: {
    manifest: WorldManifest;
    revision: number | undefined;
    area: GraphicsArea | undefined;
    cells: Map<string, CellCoverage>;
    groups: Map<string, GroupCoverage>;
    visibleCells: WorldCellManifest[];
    visibleGroups: GraphicsGroup[];
    preloadCells: string[];
    retainedOnlyCells: string[];
  };
  generation = 0;
  readonly counts: PlanningCounts = {
    coverageBuilds: 0,
    selectionPasses: 0,
    groupEvaluations: 0,
    projections: 0,
    partialPasses: 0,
    stageEvaluations: 0,
    diagnosticEvaluations: 0,
    planningMismatches: 0,
    reasons: {},
  };

  constructor(
    private readonly graphics: CellGraphics,
    private readonly history?: SessionHistory,
  ) {}

  get versioned(): boolean {
    return this.graphics.graphicsCoverageRevision !== undefined;
  }
  get visibleCells(): readonly WorldCellManifest[] {
    return this.current?.visibleCells ?? [];
  }
  get visibleGroups(): readonly GraphicsGroup[] {
    return this.current?.visibleGroups ?? [];
  }
  get preloadCells(): readonly string[] {
    return this.current?.preloadCells ?? [];
  }
  get retainedOnlyCells(): readonly string[] {
    return this.current?.retainedOnlyCells ?? [];
  }
  cell(id: string): CellCoverage {
    return this.current?.cells.get(id) ?? OUTSIDE;
  }
  group(id: string): GroupCoverage {
    return this.current?.groups.get(id) ?? NO_GROUP_COVERAGE;
  }
  countReason(reason: PlanningReason): void {
    const reasons = this.counts.reasons;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  ensure(manifest: WorldManifest, area?: GraphicsArea, refreshLegacy = true): boolean {
    const previous = this.current;
    const revision = this.graphics.graphicsCoverageRevision?.();
    let reason: PlanningReason;
    if (!previous) reason = 'initial';
    else if (previous.manifest !== manifest) reason = 'manifest';
    else if (previous.revision !== revision) reason = 'camera';
    else if (
      !!previous.area !== !!area ||
      (!this.graphics.isGraphicsVisible &&
        (previous.area?.center.x !== area?.center.x ||
          previous.area?.center.z !== area?.center.z ||
          previous.area?.radius !== area?.radius))
    )
      reason = 'area';
    else if (revision === undefined && refreshLegacy) reason = 'legacy';
    else return false;

    const cells = new Map<string, CellCoverage>(),
      groups = new Map<string, GroupCoverage>();
    const visibleCells: WorldCellManifest[] = [],
      visibleGroups: GraphicsGroup[] = [];
    const preloadCells: string[] = [],
      retainedOnlyCells: string[] = [];
    const planes = area && this.graphics.isGraphicsVisible && this.graphics.graphicsViewPlanes?.();
    if (
      planes &&
      (!this.plan ||
        this.plan.manifest !== manifest ||
        !coversView(this.plan.planes, planes, manifest.bounds))
    )
      this.plan = planCells(manifest, planes);
    if (!planes) this.plan = undefined;
    const addCell = (cell: WorldCellManifest, fixed?: CellCoverage) => {
      const flags = fixed ?? this.flags(cell.bounds, area);
      // Without a camera the legacy radius calculation checks all cells.
      const coverage =
        area && this.graphics.isGraphicsVisible
          ? flags
          : {
              ...flags,
              visible: this.graphics.isGraphicsVisible?.(cell.bounds, 0, this.versioned) ?? true,
            };
      cells.set(cell.cellId, coverage);
      if (coverage.visible) visibleCells.push(cell);
      if (coverage.preload) preloadCells.push(cell.cellId);
      else if (coverage.retain) retainedOnlyCells.push(cell.cellId);
    };
    if (this.plan) {
      for (const { cell, fixed } of this.plan.entries) addCell(cell, fixed);
    } else for (const cell of manifest.cells) addCell(cell);
    if (this.graphics.prepareFarGroup)
      for (const group of manifest.graphics?.groups ?? []) {
        const flags = this.flags(group.bounds, area);
        // Legacy graphics may supply their only pin information through the projection.
        const projection =
          flags.retain || !this.graphics.isGraphicsPinned ? this.project(group) : undefined;
        const cameraPinned = projection
          ? !!projection.pinned
          : !!this.graphics.isGraphicsPinned?.(group.bounds, group.groupId, false, this.versioned);
        groups.set(group.groupId, {
          ...flags,
          cameraPinned,
          projection: flags.retain ? projection : undefined,
        });
        if (flags.visible) visibleGroups.push(group);
      }

    this.current = {
      manifest,
      revision,
      area: area && { center: { ...area.center }, radius: area.radius },
      cells,
      groups,
      visibleCells,
      visibleGroups,
      preloadCells,
      retainedOnlyCells,
    };
    this.generation++;
    this.counts.coverageBuilds++;
    this.history?.countPlanning('coverageBuilds');
    this.countReason(reason);
    return true;
  }

  private flags(bounds: Bounds, area: GraphicsArea | undefined): CellCoverage {
    if (
      !area ||
      !inGraphicsArea(
        bounds,
        area,
        GRAPHICS_STREAMING_POLICY.retainMargin,
        this.graphics,
        this.versioned,
      )
    )
      return OUTSIDE;
    const preload = inGraphicsArea(
      bounds,
      area,
      GRAPHICS_STREAMING_POLICY.preloadMargin,
      this.graphics,
      this.versioned,
    );
    return {
      retain: true,
      preload,
      visible: preload && inGraphicsArea(bounds, area, 0, this.graphics, this.versioned),
    };
  }
  private project(group: GraphicsGroup): GraphicsProjection {
    if (!this.graphics.projectGraphicsGroup) return DEFAULT_PROJECTION;
    this.counts.projections++;
    return this.graphics.projectGraphicsGroup(group.bounds, group.groupId, false, this.versioned);
  }
}
