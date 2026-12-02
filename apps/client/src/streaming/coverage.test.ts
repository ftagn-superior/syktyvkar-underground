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
