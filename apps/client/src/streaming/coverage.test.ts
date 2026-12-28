import { describe, expect, it, vi } from 'vitest';
import type { Bounds, WorldManifest } from '@su/contracts';
import type { CellGraphics } from './cells';
import { GraphicsCoverage } from './coverage';

const center = { x: 0, y: 0, z: 0 };
const area = { center, radius: 125 };
const box = (x: number, y = 0): Bounds => ({
  min: { x, y, z: -1 },
  max: { x: x + 1, y: y + 1, z: 1 },
});
const manifestAt = (...bounds: Bounds[]) =>
  ({
    cells: bounds.map((b, i) => ({ cellId: 'c' + i, bounds: b })),
    graphics: { groups: bounds.map((b, i) => ({ groupId: 'g' + i, bounds: b })) },
  }) as unknown as WorldManifest;

const renderer = (overrides: Partial<CellGraphics> = {}): CellGraphics => ({
  prepareCellAssets: async () => () => {},
  prepareFarGroup: async () => ({ activate() {}, dispose() {} }),
  retainStatic() {},
  releaseStatic() {},
  ...overrides,
});

describe('shared graphics coverage', () => {
  it('CV1 rebuilds only on a camera revision, a manifest or an applicable area change', () => {
    let revision = 0;
    const manifest = manifestAt(box(0));
    const gfx = renderer({
      graphicsCoverageRevision: () => revision,
      isGraphicsVisible: vi.fn(() => true),
    });
    const coverage = new GraphicsCoverage(gfx);
    expect(coverage.ensure(manifest, area)).toBe(true);
    expect(coverage.ensure(manifest, { center: { ...center, x: 999 }, radius: 1000 })).toBe(false);
    revision++;
    expect(coverage.ensure(manifest, area)).toBe(true);
    expect(coverage.ensure({ ...manifest }, area)).toBe(true);
    expect(coverage.generation).toBe(3);
    expect(coverage.counts.reasons).toEqual({ initial: 1, camera: 1, manifest: 1 });

    const radial = new GraphicsCoverage(renderer({ graphicsCoverageRevision: () => 0 }));
    expect(radial.ensure(manifest, area)).toBe(true);
    expect(radial.ensure(manifest, { ...area, center: { ...center, y: 9 } })).toBe(false);
    expect(radial.ensure(manifest, { ...area, center: { ...center, x: 9 } })).toBe(true);
    expect(radial.ensure(manifest, { ...area, radius: 130 })).toBe(true);
  });

  it('CV2 agrees with independent tests at the three margins, including offscreen sight pins', () => {
    const manifest = manifestAt(...[10, 11, 135, 136, 260, 261].map((x) => box(x)), box(0, 10));
    const visible = vi.fn((b: Bounds, margin = 0) => b.min.x <= 10 + margin && b.min.y <= 1);
    const project = vi.fn(() => ({ pixels: 350, visible: true, nearPlane: false }));
    const pinned = vi.fn((_bounds: Bounds, id?: string) => id === 'g5');
    const coverage = new GraphicsCoverage(
      renderer({
        graphicsCoverageRevision: () => 1,
        isGraphicsVisible: visible,
        projectGraphicsGroup: project,
        isGraphicsPinned: pinned,
      }),
    );
    coverage.ensure(manifest, area);
    expect(visible.mock.calls).toHaveLength(2 * (3 + 3 + 3 + 2 + 2 + 1 + 1));
    expect(project).toHaveBeenCalledTimes(5);
    expect(pinned).toHaveBeenCalledTimes(2);
    for (const [i, cell] of manifest.cells.entries()) {
      const { bounds } = cell;
      const expected = {
        visible: visible(bounds),
        preload: visible(bounds, 125),
        retain: visible(bounds, 250),
      };
      expect(coverage.cell(cell.cellId)).toEqual(expected);
      expect(coverage.group('g' + i)).toMatchObject({
        ...expected,
        cameraPinned: i === 5,
        projection: expected.retain ? project.mock.results[0].value : undefined,
      });
    }
    expect(coverage.visibleCells.map((cell) => cell.cellId)).toEqual(['c0']);
    expect(coverage.visibleGroups.map((group) => group.groupId)).toEqual(['g0']);
    expect(coverage.preloadCells).toEqual(['c0', 'c1', 'c2']);
    expect(coverage.retainedOnlyCells).toEqual(['c3', 'c4']);
  });

  it('reuses interior cells while checking the moving edges of all three margins', () => {
    let edge = 10;
    const manifest = manifestAt(...[-90, 10.5, 135.5, 260.5, 900].map((x) => box(x)));
    manifest.bounds = { min: { x: -100, y: -1, z: -2 }, max: { x: 1000, y: 2, z: 2 } };
    const visible = vi.fn((b: Bounds, margin = 0) => b.min.x <= edge + margin);
    const graphics = renderer({
      graphicsCoverageRevision: () => edge,
      isGraphicsVisible: visible,
      prepareFarGroup: undefined,
      graphicsViewPlanes: () => [{ normal: { x: -1, y: 0, z: 0 }, d: edge }],
    });
    const coverage = new GraphicsCoverage(graphics);
    coverage.ensure(manifest, area);
    visible.mockClear();
    edge++;
    coverage.ensure(manifest, area);
    expect(
      visible.mock.calls.some(
        ([bounds]) => bounds === manifest.cells[0].bounds || bounds === manifest.cells[4].bounds,
      ),
    ).toBe(false);
    expect(coverage.visibleCells.map((c) => c.cellId)).toEqual(['c0', 'c1']);
    expect(coverage.preloadCells).toEqual(['c0', 'c1', 'c2']);
    expect(coverage.retainedOnlyCells).toEqual(['c3']);
    edge = 901;
    coverage.ensure(manifest, area);
    expect(coverage.visibleCells).toHaveLength(5);
    coverage.ensure({ ...manifest, cells: manifest.cells.slice(2) }, area);
    expect(coverage.visibleCells).toHaveLength(3);
  });

  it('agrees with a full scan through turns, translations and changes of pitch', () => {
    const manifest = manifestAt(
      ...Array.from({ length: 101 }, (_, i) => box((i - 50) * 10, i % 12)),
    );
    manifest.bounds = { min: { x: -500, y: 0, z: -2 }, max: { x: 501, y: 12, z: 2 } };
    let frame = 0;
    const planes = () =>
      [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2].map((angle) => {
        const yaw = angle + frame * 0.006;
        return {
          normal: { x: Math.cos(yaw), y: Math.sin(frame * 0.04), z: Math.sin(yaw) },
          d: 50 + frame * Math.sin(angle),
        };
      });
    const gfx = renderer({
      graphicsCoverageRevision: () => frame,
      graphicsViewPlanes: planes,
      prepareFarGroup: undefined,
      isGraphicsVisible: ({ min, max }, margin = 0) =>
        planes().every(
          ({ normal: { x, y, z }, d }) =>
            Math.max(x * min.x, x * max.x) +
              Math.max(y * min.y, y * max.y) +
              Math.max(z * min.z, z * max.z) +
              d +
              margin * (Math.abs(x) + Math.abs(z)) >=
            0,
        ),
    });
    const plan = new GraphicsCoverage(gfx);
    const scan = new GraphicsCoverage({ ...gfx, graphicsViewPlanes: undefined });
    for (; frame < 120; frame++) {
      plan.ensure(manifest, area);
      scan.ensure(manifest, area);
      expect(plan.visibleCells).toEqual(scan.visibleCells);
      expect(plan.preloadCells).toEqual(scan.preloadCells);
      expect(plan.retainedOnlyCells).toEqual(scan.retainedOnlyCells);
    }
  });

  it('CV3 preserves legacy refresh points and uses all cells for radial readiness', () => {
    let visible = true;
    const gfx = renderer({
      isGraphicsVisible: () => visible,
      projectGraphicsGroup: () => ({ pixels: 0, visible: false, nearPlane: false, pinned: true }),
    });
    const manifest = manifestAt(box(500));
    const legacy = new GraphicsCoverage(gfx);
    legacy.ensure(manifest, area);
    visible = false;
    expect(legacy.ensure(manifest, area, false)).toBe(false);
    expect(legacy.group('g0').visible).toBe(true);
    expect(legacy.ensure(manifest, area)).toBe(true);
    expect(legacy.group('g0')).toMatchObject({
      retain: false,
      cameraPinned: true,
      projection: undefined,
    });

    const radial = new GraphicsCoverage(renderer());
    radial.ensure(manifest, area);
    expect(radial.cell('c0')).toEqual({ visible: true, preload: false, retain: false });
    expect(radial.visibleGroups).toEqual([]);
  });
});
