import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AssetGeometry } from '../tools/world-build/src/bus-stop-placements.js';
import {
  LAMP,
  LIGHT,
  markings,
  planObjects,
  Surface,
  TREE_MIX,
  type Config,
  type Terrain,
} from '../tools/world-build/src/street-details.js';

type P = [number, number];
const release = JSON.parse(
  readFileSync('content/worlds/ring-block/terrain-release.json', 'utf8'),
) as { groundTerrain: { placementModels: { assetId: string; policy: any }[] } };
const terrain: Terrain = {
  grid: {
    formatVersion: 1,
    origin: { x: 900, z: 900 },
    spacing: 20,
    columns: 21,
    rows: 21,
    bottom: -10,
    heights: new Array(441).fill(0),
  },
  policies: new Map(
    release.groundTerrain.placementModels
      .filter((m) => m.policy.kind === 'ground-anchor')
      .map((m) => [m.assetId, m.policy]),
  ),
};
const square = (minX: number, minZ: number, maxX: number, maxZ: number): P[][] => [
  [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ],
  ],
];
const pole: AssetGeometry = {
  bounds: { minX: -0.1, minZ: -0.1, maxX: 0.1, maxZ: 0.1 },
  footprints: square(-0.1, -0.1, 0.1, 0.1),
};
const assets = new Map<string, AssetGeometry>(
  [LAMP, LIGHT, ...TREE_MIX.map(([, id]) => id)].map((id) => [id, pole]),
);
// Дорога 19,5 м вдоль X (6 полос, двусторонняя), газон 3 м в 1 м от бордюра с обеих сторон.
// Юг — +Z, движение правостороннее: на южной половине машины едут на восток, на северной — на запад.
const road = new Surface([square(1000, 990.25, 1200, 1009.75)]);
const surfaces = {
  road,
  paved: road,
  green: new Surface([square(1000, 1010.75, 1200, 1013.75), square(1000, 986.25, 1200, 989.25)]),
};
const config: Config = {
  formatVersion: 1,
  source: 'test',
  license: 'test',
  ways: [
    {
      id: 1,
      lanes: 6,
      oneway: false,
      line: [
        [1000, 1000],
        [1200, 1000],
      ],
    },
  ],
  crossings: [{ at: [1100, 1000], along: [1, 0], signals: true }],
  junctions: [],
  mouths: [],
};

describe('street details', () => {
  it('paints lanes and a zebra inside the carriageway only', () => {
    const marks = markings(config, road);
    expect(marks.every((m) => m[0].every(([, z]) => z >= 990.25 && z <= 1009.75))).toBe(true);
    const stripes = marks.filter(
      (m) => Math.abs(m[0][1][0] - m[0][0][0]) > 2.9 && Math.abs(m[0][2][1] - m[0][1][1]) > 0.45,
    );
    expect(stripes).toHaveLength(19);
    // Двойная сплошная по оси и ни одной линии на «зебре».
    expect(marks.some((m) => m[0].every(([, z]) => z > 1000.05 && z < 1000.25))).toBe(true);
    const lines = marks.filter((m) => !stripes.includes(m));
    expect(lines.some((m) => m[0].some(([x]) => Math.abs(x - 1100) < 2.5))).toBe(false);
  });

  it('places lights facing traffic, lamps and trees off the asphalt, once', () => {
    const plan = planObjects(config, [], assets, terrain, surfaces);
    const lights = plan.added.filter((i) => i.assetId === LIGHT);
    expect(lights).toHaveLength(2);
    for (const l of lights) {
      const yaw = 2 * Math.atan2(l.rotation.y, l.rotation.w);
      // Сигнал (+X модели) смотрит навстречу машинам своей половины.
      const facing: P = [Math.cos(yaw), -Math.sin(yaw)];
      expect(facing[0]).toBeCloseTo(l.position.z > 1000 ? -1 : 1);
      // За бордюром (9,75 м) с отступом 0,8 м, с точностью шага поиска бордюра.
      expect(Math.abs(Math.abs(l.position.z - 1000) - 10.55)).toBeLessThan(0.3);
    }
    const lamps = plan.added.filter((i) => i.assetId === LAMP);
    expect(lamps.length).toBeGreaterThanOrEqual(8);
    expect(lamps.every((l) => !road.has([l.position.x, l.position.z]))).toBe(true);
    const trees = plan.added.filter((i) => i.assetId.startsWith('tree-'));
    expect(trees.length).toBeGreaterThan(30);
    expect(trees.every((t) => surfaces.green.has([t.position.x, t.position.z]))).toBe(true);
    expect(plan.added.every((i) => i.position.y === 0)).toBe(true);
    expect(planObjects(config, plan.added, assets, terrain, surfaces).added).toHaveLength(0);
  });
});
