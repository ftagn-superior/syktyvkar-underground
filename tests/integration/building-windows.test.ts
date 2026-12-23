import { describe, expect, it } from 'vitest';
import { SURFACE_KIND, validateClosedMeshTopology } from '../../packages/contracts/src/index.js';
import { generateFootprint, type FootprintRecipe } from '../../tools/world-build/src/city.js';
import { encodeStaticGlb } from '../../tools/world-build/src/glb.js';
import { edgesOf } from '../../tools/world-build/src/facade.js';
import { meshPart } from '../../tools/world-build/src/house.js';
import { quadWithHoles, windowHoles } from '../../tools/world-build/src/windows.js';
import type { Point2 } from '../../tools/world-build/src/triangulate.js';

const box: FootprintRecipe = {
  formatVersion: 1,
  outline: [
    [-6, -4],
    [6, -4],
    [6, 4],
    [-6, 4],
  ] as Point2[],
  height: 9,
  floors: 3,
  windows: true,
  wallColor: '#d8c8a8',
  roofColor: '#555555',
  windowColor: '#223344',
};

/** Площадь треугольников части в плоскости фасада. */
function area(positions: number[], indices: number[]): number {
  let sum = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = indices.slice(i, i + 3).map((k) => positions.slice(k * 3, k * 3 + 3));
    const u = b.map((n, j) => n - a[j]),
      v = c.map((n, j) => n - a[j]);
    sum +=
      Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) /
      2;
  }
  return sum;
}

describe('окна зданий по контуру', () => {
  it('без раскладки сохраняют прежние шаг и размеры', () => {
    const holes = windowHoles(12, 0, 3, 3, undefined, () => false);
    // floor((12 − 1) / 2,8) = 3 окна на этаж, ширина min(1,3; 3·0,5), высота min(1,4; 3·0,48).
    expect(holes).toHaveLength(9);
    expect(holes[0].s1 - holes[0].s0).toBeCloseTo(1.3);
    expect(holes[0].y1 - holes[0].y0).toBeCloseTo(1.4);
    expect(holes[0].y0).toBeCloseTo(0.96);
    expect((holes[0].s0 + holes[0].s1) / 2).toBeCloseTo(2);
  });

  it('стена с проёмами теряет ровно площадь окон', () => {
    const [edge] = edgesOf(box.outline);
    const holes = windowHoles(edge.length, 0, 3, 3, { group: 2, spacing: 4 }, () => false);
    const part = meshPart('wall', 'wall', '#ffffff');
    quadWithHoles(part, edge, 0, edge.length, 0, 9, 0, holes);
    const cut = holes.reduce((s, h) => s + (h.s1 - h.s0) * (h.y1 - h.y0), 0);
    expect(area(part.positions, part.indices)).toBeCloseTo(edge.length * 9 - cut, 6);
  });

  it('проёмы дают откосы и стекло в глубине; recess 0 возвращает плоские окна', () => {
    const recessed = generateFootprint('test-windows', box);
    const flat = generateFootprint('test-windows', { ...box, windowLayout: { recess: 0 } });
    expect(recessed.parts.map((p) => p.partId)).toContain('window-reveals');
    expect(flat.parts.map((p) => p.partId)).toEqual(['walls', 'roof', 'windows']);
    const glassDepth = (parts: typeof flat.parts) => {
      const glass = parts.find((p) => p.partId === 'windows')!;
      // Южная стена z = 4: стекло на 3 см снаружи или на глубине проёма внутри.
      return Math.max(...glass.positions.filter((_, i) => i % 3 === 2));
    };
    expect(glassDepth(flat.parts)).toBeCloseTo(4.03);
    expect(glassDepth(recessed.parts)).toBeCloseTo(4 - 0.2 + 0, 5);
    // Столкновение не зависит от проёмов.
    expect(recessed.physics.colliders).toEqual(flat.physics.colliders);
  });

  it('материал стены попадает в вершины, слияние и TEXCOORD_1', () => {
    const merged = generateFootprint('test-brick', { ...box, wallMaterial: 'brick', merge: true });
    const [part] = merged.parts;
    const kinds = new Set(
      part.surface!.filter((_, i) => i % 2 === 0).map((u) => Math.floor(u / 1000)),
    );
    // Стены и откосы — кирпич, стекло и крыша — без материала.
    expect([...kinds].sort()).toEqual([0, SURFACE_KIND.brick]);
    const glb = Buffer.from(encodeStaticGlb(merged.parts));
    expect(glb.toString('latin1')).toContain('"TEXCOORD_1"');
    expect(() =>
      generateFootprint('test-bad', { ...box, wallMaterial: 'marble' as never }),
    ).toThrow(/wallMaterial/);
    // glTF требует TEXCOORD_0 при TEXCOORD_1, даже у стен без ночного свечения.
    const plain = Buffer.from(
      encodeStaticGlb(generateFootprint('test-brick', { ...box, wallMaterial: 'brick' }).parts),
    );
    const json = JSON.parse(plain.subarray(20, 20 + plain.readUInt32LE(12)).toString('utf8'));
    const primitives = json.meshes.flatMap((m: { primitives: object[] }) => m.primitives);
    for (const { attributes } of primitives as { attributes: Record<string, number> }[])
      if ('TEXCOORD_1' in attributes) expect(attributes).toHaveProperty('TEXCOORD_0');
  });

  it('переопределения раскладки меняют окна только на своих фасадах', () => {
    const plain = generateFootprint('test-overrides', box);
    const sparse = generateFootprint('test-overrides', {
      ...box,
      windowLayout: {
        overrides: [
          { facing: ['E', 'W'], none: true },
          { facing: ['N'], spacing: 5 },
        ],
      },
    });
    const glassAt = (
      parts: typeof plain.parts,
      x: (v: number) => boolean,
      z: (v: number) => boolean,
    ) => {
      const glass = parts.find((p) => p.partId === 'windows')!.positions;
      let n = 0;
      for (let i = 0; i < glass.length; i += 3) if (x(glass[i]) && z(glass[i + 2])) n++;
      return n / 4;
    };
    const east = (parts: typeof plain.parts) =>
      glassAt(
        parts,
        (x) => x > 5.5,
        () => true,
      );
    const north = (parts: typeof plain.parts) =>
      glassAt(
        parts,
        () => true,
        (z) => z < -3.5,
      );
    const south = (parts: typeof plain.parts) =>
      glassAt(
        parts,
        () => true,
        (z) => z > 3.5,
      );
    expect(east(plain.parts)).toBeGreaterThan(0);
    expect(east(sparse.parts)).toBe(0);
    // Север 12 м: floor((12 − 1) / 5) = 2 окна на этаж вместо 3.
    expect(north(sparse.parts)).toBe(2 * 3);
    expect(south(sparse.parts)).toBe(south(plain.parts));
    expect(() =>
      generateFootprint('test-bad', {
        ...box,
        windowLayout: { overrides: [{ facing: [], spacing: 3 }] },
      }),
    ).toThrow(/override/);
  });

  it('ворота гаражей идут с шагом по фасаду и чередуют цвета', () => {
    const { parts } = generateFootprint('test-garages', {
      ...box,
      height: 3,
      floors: 1,
      windows: false,
      details: {
        garageDoors: { facing: ['S'], width: 2.6, every: 3.4, colors: ['#7a4a33', '#6f757a'] },
      },
    });
    const doors = parts.filter((p) => p.partId.startsWith('garage-doors'));
    // Южный фасад 12 м: floor((12 − 0,4) / 3,4) = 3 ворот, цвета по очереди: 2 + 1.
    expect(doors.map((p) => p.positions.length / 12)).toEqual([2, 1]);
    expect(() =>
      generateFootprint('test-bad', {
        ...box,
        details: { garageDoors: { facing: ['S'], colors: [] } },
      }),
    ).toThrow(/garage/);
  });

  it('торговая пристройка выступает от стены и получает столкновение', () => {
    const shop = {
      facing: ['S' as const],
      height: 3.4,
      glassColor: '#223344',
      signColor: '#cc2222',
    };
    const flush = generateFootprint('test-shop', { ...box, details: { shopfront: shop } });
    const annex = generateFootprint('test-shop', {
      ...box,
      details: { shopfront: { ...shop, depth: 3 } },
    });
    const maxZ = (parts: typeof flush.parts, id: string) =>
      Math.max(...parts.find((p) => p.partId === id)!.positions.filter((_, i) => i % 3 === 2));
    // Южная стена z = 4: витрины на стене или на лицевой стороне пристройки в 3 м.
    expect(maxZ(flush.parts, 'shop-glass')).toBeCloseTo(4.04);
    expect(maxZ(annex.parts, 'shop-glass')).toBeCloseTo(7.04);
    expect(annex.physics.colliders.length).toBe(flush.physics.colliders.length + 1);
  });

  it('панели размечаются в шагах окон и этажах', () => {
    const { parts } = generateFootprint('test-panel', { ...box, wallMaterial: 'panel' });
    const walls = parts.find((p) => p.partId === 'walls')!;
    const v = walls.surface!.filter((_, i) => i % 2 === 1);
    // Высота 9 м и три этажа: верх стены — третий шов.
    expect(Math.max(...v)).toBeCloseTo(3);
  });
});

describe('цоколь внутри модели (socle)', () => {
  it('поднимает здание и продолжает коллайдер корпуса до низа цоколя', () => {
    const plain = generateFootprint('socle-test', box);
    const raised = generateFootprint('socle-test', { ...box, socle: 2.5 });
    expect(raised.physics.bounds.min.y).toBeCloseTo(0);
    expect(raised.physics.bounds.max.y).toBeCloseTo(plain.physics.bounds.max.y + 2.5);
    // Одна призма на всю высоту: стык двух тел в плоскости стены подбрасывал персонажа.
    const heights = (r: typeof plain) =>
      r.physics.colliders.map((c) => {
        if (c.kind !== 'mesh') throw new Error('mesh expected');
        expect(validateClosedMeshTopology(c.vertices, c.indices)).toBe(true);
        const ys = c.vertices.filter((_, i) => i % 3 === 1);
        return [c.id, c.position.y + Math.min(...ys), c.position.y + Math.max(...ys)];
      });
    expect(heights(raised)).toEqual([['body', 0, 11.5]]);
    // Корпуса одного контура друг на друге — тоже одна призма, уступ остаётся отдельным телом.
    const inner = box.outline.map(([x, z]) => [x / 2, z / 2] as Point2);
    const stacked = generateFootprint('socle-test', {
      ...box,
      socle: 2,
      sections: [
        { id: 'base', outline: box.outline, height: 3, floors: 1 },
        { id: 'upper', outline: box.outline, elevation: 3 },
        { id: 'tower', outline: inner, elevation: 9, height: 12, floors: 1 },
      ],
    });
    expect(heights(stacked)).toEqual([
      ['base-body', 0, 11],
      ['tower-body', 11, 14],
    ]);
    // Окна поднимаются вместе с этажами.
    const lowest = (r: typeof plain) =>
      Math.min(
        ...r.parts
          .filter((p) => /windows/.test(p.partId))
          .flatMap((p) => p.positions.filter((_, i) => i % 3 === 1)),
      );
    expect(lowest(raised)).toBeCloseTo(lowest(plain) + 2.5);
    expect(() => generateFootprint('socle-test', { ...box, socle: 2, elevation: 1 })).toThrow(
      'exclusive',
    );
  });
});
