/**
 * Этап E плана расширения (docs/plans/city-expansion.md) для ул. Коммунистической вне старой
 * области (X −269…331, Z −745…131): разметка, «зебры», фонари, светофоры и ряды деревьев.
 * Старая область и кольцо не трогаются: там это сделано в PR #60 (`world:ground:streets`).
 *
 *   pnpm world:street:details -- --init     # собрать street-details.json из снимков OSM
 *   pnpm world:street:details -- --dry      # отчёт и dist/preview/street-details.svg
 *   pnpm world:street:details               # разметка и «зебры» в основание (один раз)
 *   pnpm world:street:details -- --base <export.json> --edited <out.json> [--release <dir>]
 *
 * Разметка — слой `markings` рецепта основания, как в старой области: осевая двойная сплошная
 * (кусками 1,5 × 0,15 м) на двусторонних улицах от 4 полос, иначе прерывистая; между полосами —
 * штрихи 3 × 0,15 м с шагом 9 м; у улиц от 6 полос крайние линии (край парковки) сплошные.
 * Полосы шириной 2,75 м от оси OSM, как ширина дороги у генератора этапа A. На перекрёстках
 * и у «зебр» линий нет. «Зебра» — полосы 3 × 0,5 м с шагом 1 м поперёк всей проезжей части.
 *
 * Объекты (фонари `lamp-street`, светофоры `traffic-light-standard`, деревья) — только в
 * расстановке, как павильоны `world:bus:stops`: команда с `--base` берёт экспорт
 * (`make map-export`) и пишет копию для `make map-patch` → `map-check` → `map-apply`; БД и seed
 * не трогает. Высоту Y считает то же правило, что и размещение из игры (ground-anchor:
 * минимум рельефа под пятном опоры), места с перепадом больше допуска модели пропускаются.
 * Повторный запуск на свежем экспорте ничего не добавляет: ID постоянные. Нужен собранный
 * выпуск того же каталога (`make build`); `--preview` разрешает другой выпуск только для
 * просмотра (`--edited` тогда к патчу не годится).
 *
 * Снимки OSM для `--init`: `output/expansion-ground/osm.json` (этап A) и
 * `output/street-details/osm-nodes.json` — узлы Overpass:
 *   [out:json];(node[highway~"^(crossing|traffic_signals)$"](61.6575,50.7905,61.6706,50.8435);
 *   node[crossing](61.6575,50.7905,61.6706,50.8435););out;
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  sampleTerrain,
  validateWorldLayoutSnapshot,
  type StaticObjectInstance,
  type WorldLayoutSnapshot,
} from '@su/contracts';
import { patchRange, rectangle as square, terrainPatch } from '@su/terrain-build';
import {
  validateTerrainPrivateData,
  type TerrainPrivateDataV2,
} from '@su/terrain-build/private-data';
import {
  assetGeometry,
  box,
  Buckets,
  convexOverlap,
  place,
  readJson,
  yawOf,
  type AssetGeometry,
  type ReleaseManifest,
} from './bus-stop-placements.js';
import { OLD_MAX, OLD_MIN } from './widen-roads.js';

type Point2 = [number, number];
type Polygon = Point2[][];

const GROUND = 'content/buildings/ring-block/ring-block-ground/source.json';
const CONFIG = 'content/worlds/ring-block/street-details.json';
const OSM_WAYS = 'output/expansion-ground/osm.json';
const OSM_NODES = 'output/street-details/osm-nodes.json';
/** SHA-256 основания до прохода: разметка добавляется один раз. */
const ORIGINAL_SHA256 = 'fd5e192f3476abe32f290e9ae78f3bede609450f3378e3ae1456616ebcf8066c';
const STREET = 'Коммунистическая улица';

const LANE = 2.75;
const LINE = 0.15;
const SOLID_PIECE = 1.5;
const DASH = 3;
const DASH_PERIOD = 9;
const STRIPE = 0.5;
const STRIPE_PITCH = 1;
const ZEBRA_DEPTH = 3;
/** Без линий разметки ближе этого к «зебре», м. */
const ZEBRA_CLEAR = 2.5;
/** Узел OSM считается переходом через улицу, если лежит не дальше этого от её оси, м. */
const NODE_REACH = 25;
const ROAD_CLASSES = new Set([
  'primary',
  'secondary',
  'tertiary',
  'residential',
  'living_street',
  'unclassified',
  'primary_link',
  'secondary_link',
  'tertiary_link',
  'service',
]);

const LAMP_SPACING = 35;
const LAMP_SETBACK = 0.8;
const LAMP_GAP = 14;
const LIGHT_SETBACK = 0.8;
/** Светофор стоит перед «зеброй» по ходу движения, м. */
const LIGHT_BEFORE = 2.5;
/** Светофоры у узла `traffic_signals` без светофорного перехода рядом: столько от узла, м. */
const JUNCTION_BACK = 12;
const TREE_SPACING = 8;
const TREE_MIN_VERGE = 1.6;
const TREE_VERGE_REACH = 5;
const TREE_POLE_GAP = 3.5;
const TREE_KEEP = 5;
const CROSSING_CLEAR = 6;
const STOP_CLEAR = 9;
const CLEARANCE = 0.3;
export const TREE_MIX: [number, string][] = [
  [0.35, 'tree-birch-large'],
  [0.65, 'tree-birch-medium'],
  [0.85, 'tree-leaf-large'],
  [1, 'tree-leaf-medium'],
];
export const LAMP = 'lamp-street';
export const LIGHT = 'traffic-light-standard';
const POLES = new Set([LAMP, LIGHT, 'lamp-five-globe']);

interface Way {
  id: number;
  lanes: number;
  oneway: boolean;
  line: Point2[];
}
interface Crossing {
  at: Point2;
  /** Направление пересекаемой дороги (единичный вектор). */
  along: Point2;
  signals: boolean;
}
export interface Config {
  formatVersion: 1;
  source: string;
  license: string;
  ways: Way[];
  crossings: Crossing[];
  /** Узлы светофоров на перекрёстках улицы: точка и направление улицы. */
  junctions: { at: Point2; along: Point2 }[];
  /** Примыкания других дорог: точка на оси улицы и радиус без разметки, м. */
  mouths: { at: Point2; radius: number }[];
}

const sub = (a: Point2, b: Point2): Point2 => [a[0] - b[0], a[1] - b[1]];
const add = (a: Point2, b: Point2, k = 1): Point2 => [a[0] + b[0] * k, a[1] + b[1] * k];
const len = (a: Point2) => Math.hypot(a[0], a[1]);
const unit = (a: Point2): Point2 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l];
};
/** Левая нормаль (X — восток, Z — юг): справа от (tx, tz) лежит (−tz, tx). */
const left = (u: Point2): Point2 => [u[1], -u[0]];
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const round = (p: Point2): Point2 => [r3(p[0]), r3(p[1])];
const inOld = ([x, z]: Point2) =>
  x >= OLD_MIN[0] && x <= OLD_MAX[0] && z >= OLD_MIN[1] && z <= OLD_MAX[1];
const roadWidth = (tags: Record<string, string>) =>
  tags.highway === 'service'
    ? 5
    : Math.max(
        Number.parseFloat(tags.width ?? '0') || 0,
        (Number.parseInt(tags.lanes ?? '', 10) ||
          (['primary', 'trunk'].includes(tags.highway)
            ? 4
            : tags.highway.endsWith('_link')
              ? 1
              : 2)) * LANE,
      ) + 3;

function segmentDistance(p: Point2, a: Point2, b: Point2) {
  const d = sub(b, a);
  const t = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / (d[0] ** 2 + d[1] ** 2 || 1)),
  );
  return len(sub(p, add(a, d, t)));
}
function nearestOnLine(p: Point2, line: Point2[]) {
  let best = { distance: Infinity, point: line[0], along: [1, 0] as Point2 };
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i],
      d = sub(line[i + 1], a),
      l2 = d[0] ** 2 + d[1] ** 2;
    if (!l2) continue;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l2));
    const q = add(a, d, t);
    const distance = len(sub(p, q));
    if (distance < best.distance) best = { distance, point: q, along: unit(d) };
  }
  return best;
}
/** Точки вдоль ломаной с шагом `step`, начиная с `offset`, с направлением. */
function* walk(line: Point2[], step: number, offset = step / 2) {
  let carry = offset;
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i],
      d = len(sub(line[i + 1], a)),
      u = unit(sub(line[i + 1], a));
    for (let t = carry; t < d; t += step) yield { at: add(a, u, t), u };
    carry = (((carry - d) % step) + step) % step;
  }
}

/** Быстрая проверка «точка на покрытии». */
export class Surface {
  private readonly items = new Buckets<{ rings: Polygon; box: ReturnType<typeof box> }>();
  constructor(polygons: Polygon[]) {
    for (const rings of polygons) this.items.add({ rings, box: box(rings[0]) });
  }
  has(p: Point2) {
    const b = { minX: p[0], maxX: p[0], minZ: p[1], maxZ: p[1] };
    for (const { rings } of this.items.near(b))
      if (inside(p, rings[0]) && !rings.slice(1).some((h) => inside(p, h))) return true;
    return false;
  }
}
function inside(p: Point2, ring: readonly Point2[]) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i],
      [xj, zj] = ring[j];
    if (zi > p[1] !== zj > p[1] && p[0] < ((xj - xi) * (p[1] - zi)) / (zj - zi) + xi) hit = !hit;
  }
  return hit;
}
/** Расстояние от точки на оси до края покрытия по нормали `n`, м (до `max`). */
function edge(surface: Surface, at: Point2, n: Point2, max = 20) {
  if (!surface.has(at)) return undefined;
  for (let k = 0.25; k <= max; k += 0.25) if (!surface.has(add(at, n, k))) return k - 0.125;
  return undefined;
}
const rect = (c: Point2, u: Point2, length: number, width: number): Point2[] => {
  const n = left(u);
  return [
    add(add(c, u, -length / 2), n, -width / 2),
    add(add(c, u, length / 2), n, -width / 2),
    add(add(c, u, length / 2), n, width / 2),
    add(add(c, u, -length / 2), n, width / 2),
  ].map(round);
};

// ---------- конфигурация из OSM ----------

async function init() {
  const ORIGIN = { lat: 61.66386729706631, lon: 50.815951774241576 };
  const SCALE = { lon: 52837.29, lat: 110573.15 };
  const toGame = (n: { lat: number; lon: number }): Point2 =>
    round([(n.lon - ORIGIN.lon) * SCALE.lon, -(n.lat - ORIGIN.lat) * SCALE.lat]);
  const osm = JSON.parse(await readFile(OSM_WAYS, 'utf8'));
  const nodes = JSON.parse(await readFile(OSM_NODES, 'utf8'));
  const roads = (osm.elements as any[])
    .filter((e) => e.type === 'way' && ROAD_CLASSES.has(e.tags?.highway) && e.tags?.area !== 'yes')
    .map((e) => ({
      tags: e.tags as Record<string, string>,
      id: e.id as number,
      line: (e.geometry ?? []).map(toGame) as Point2[],
    }));
  const ways: Way[] = roads
    .filter(
      (r) =>
        r.tags.name === STREET && r.tags.highway !== 'service' && r.line.some((p) => !inOld(p)),
    )
    .map((r) => ({
      id: r.id,
      lanes: Number.parseInt(r.tags.lanes ?? '2', 10),
      oneway: r.tags.oneway === 'yes',
      line: r.line,
    }))
    .sort((a, b) => a.id - b.id);
  const onStreet = (p: Point2) => Math.min(...ways.map((w) => nearestOnLine(p, w.line).distance));

  const crossings: Crossing[] = [];
  const junctions: Config['junctions'] = [];
  for (const n of nodes.elements as any[]) {
    const at = toGame(n);
    if (inOld(at) || onStreet(at) > NODE_REACH) continue;
    const tags = n.tags ?? {};
    if (tags.highway === 'traffic_signals' && !tags.crossing) {
      const street = ways
        .map((w) => nearestOnLine(at, w.line))
        .sort((a, b) => a.distance - b.distance)[0];
      if (street.distance < 1) junctions.push({ at, along: round(street.along) });
      continue;
    }
    const road = roads
      .map((r) => nearestOnLine(at, r.line))
      .sort((a, b) => a.distance - b.distance)[0];
    if (!road || road.distance > 1) continue;
    const signals = tags.crossing === 'traffic_signals' || tags.highway === 'traffic_signals';
    const twin = crossings.find((c) => len(sub(c.at, at)) < 6);
    if (twin) {
      twin.signals ||= signals;
      continue;
    }
    crossings.push({ at, along: round(road.along), signals });
  }
  // Примыкания: вершины чужих дорог на оси улицы.
  const mouths: Config['mouths'] = [];
  for (const r of roads) {
    if (r.tags.name === STREET) continue;
    for (const p of [r.line[0], r.line.at(-1)!, ...r.line]) {
      if (inOld(p) || onStreet(p) > 0.5) continue;
      if (mouths.some((m) => len(sub(m.at, p)) < 1)) continue;
      mouths.push({ at: p, radius: r3(roadWidth(r.tags) / 2 + 2) });
    }
  }
  const config: Config = {
    formatVersion: 1,
    source: `OpenStreetMap via Overpass API (снимки ${OSM_WAYS}, 14.11.2026, и ${OSM_NODES}, 17.12.2026)`,
    license: 'ODbL 1.0, © OpenStreetMap contributors',
    ways,
    crossings,
    junctions,
    mouths,
  };
  await writeFile(CONFIG, JSON.stringify(config) + '\n');
  console.log(
    `ways ${ways.length}, crossings ${crossings.length} (${crossings.filter((c) => c.signals).length} with signals), ` +
      `junction signals ${junctions.length}, mouths ${mouths.length} → ${CONFIG}`,
  );
}

// ---------- разметка ----------

/** Ширина «зебры» поперёк дороги: [от, до] по нормали к `along`. */
function zebraSpan(road: Surface, c: Crossing): [number, number] | undefined {
  const n = left(c.along);
  const a = edge(road, c.at, n),
    b = edge(road, c.at, [-n[0], -n[1]]);
  return a === undefined || b === undefined ? undefined : [-b, a];
}

export function markings(config: Config, road: Surface) {
  const out: Polygon[] = [];
  const zebraLines: [Point2, Point2][] = [];
  for (const c of config.crossings) {
    const span = zebraSpan(road, c);
    if (!span) continue;
    const n = left(c.along);
    zebraLines.push([add(c.at, n, span[0]), add(c.at, n, span[1])]);
    for (
      let t = span[0] + 0.4 + STRIPE / 2;
      t <= span[1] - 0.4 - STRIPE / 2 + 1e-9;
      t += STRIPE_PITCH
    ) {
      const ring = rect(add(c.at, n, t), c.along, ZEBRA_DEPTH, STRIPE);
      if (!ring.some(inOld)) out.push([ring]);
    }
  }
  const free = (p: Point2) =>
    !inOld(p) &&
    road.has(p) &&
    !config.mouths.some((m) => len(sub(p, m.at)) < m.radius) &&
    !zebraLines.some(([a, b]) => segmentDistance(p, a, b) < ZEBRA_CLEAR);
  const piece = (c: Point2, u: Point2, length: number) => {
    const ring = rect(c, u, length, LINE);
    if (ring.every(free)) out.push([ring]);
  };
  for (const w of config.ways) {
    const lines: { offset: number; solid: boolean }[] = [];
    for (let k = 1; k < w.lanes; k++) {
      const offset = (k - w.lanes / 2) * LANE;
      const centre = !w.oneway && Math.abs(offset) < 1e-9;
      const outer = !w.oneway && w.lanes >= 6 && (k === 1 || k === w.lanes - 1);
      if (centre && w.lanes >= 4)
        lines.push({ offset: -LINE, solid: true }, { offset: LINE, solid: true });
      else lines.push({ offset, solid: outer });
    }
    for (const { offset, solid } of lines)
      for (const { at, u } of walk(
        w.line,
        solid ? SOLID_PIECE : DASH_PERIOD,
        solid ? SOLID_PIECE / 2 : DASH / 2,
      ))
        piece(add(at, left(u), offset), u, solid ? SOLID_PIECE : DASH);
  }
  return out;
}

// ---------- объекты ----------

export interface Terrain {
  grid: TerrainPrivateDataV2['grid'];
  policies: Map<
    string,
    {
      anchor: { x: number; y: number; z: number };
      contactRadius: number;
      maximumTerrainReliefMetres: number;
      contactDatum?: string;
    }
  >;
}
/** Высота как у размещения из игры (`resolveStaticPlacement`, ground-anchor); undefined — нельзя. */
function anchorY(terrain: Terrain, assetId: string, x: number, z: number, yaw: number) {
  const policy = terrain.policies.get(assetId);
  if (!policy) throw new Error(`${assetId} has no ground-anchor placement policy`);
  const ax = x + Math.cos(yaw) * policy.anchor.x + Math.sin(yaw) * policy.anchor.z;
  const az = z - Math.sin(yaw) * policy.anchor.x + Math.cos(yaw) * policy.anchor.z;
  const contact = square(ax, az, policy.contactRadius * 2, policy.contactRadius * 2);
  if (!contact.every(([px, pz]) => sampleTerrain(terrain.grid, px, pz))) return undefined;
  const range = patchRange(terrainPatch(terrain.grid, contact));
  if (range.max - range.min > policy.maximumTerrainReliefMetres + 1e-8) return undefined;
  return (
    (policy.contactDatum === 'minimum' ? range.min : sampleTerrain(terrain.grid, ax, az)!.height) -
    policy.anchor.y
  );
}

export interface Surfaces {
  road: Surface;
  paved: Surface;
  green: Surface;
}
export function planObjects(
  config: Config,
  instances: StaticObjectInstance[],
  assets: Map<string, AssetGeometry>,
  terrain: Terrain,
  s: Surfaces,
) {
  const obstacles = new Buckets<{ polygon: Point2[]; box: ReturnType<typeof box> }>();
  const footprint = (assetId: string, x: number, z: number, yaw: number) =>
    assets.get(assetId)!.footprints.map((f) => place(f, x, z, yaw) as Point2[]);
  const addObstacle = (assetId: string, x: number, z: number, yaw: number) => {
    for (const polygon of footprint(assetId, x, z, yaw))
      obstacles.add({ polygon, box: box(polygon) });
  };
  const enabled = instances.filter((i) => i.enabled);
  for (const i of enabled) addObstacle(i.assetId, i.position.x, i.position.z, yawOf(i.rotation));
  const at = (i: StaticObjectInstance): Point2 => [i.position.x, i.position.z];
  const stops = enabled.filter((i) => i.assetId.startsWith('bus-stop-')).map(at);
  const poles = enabled.filter((i) => POLES.has(i.assetId)).map(at);
  const planted = enabled.filter((i) => /^(tree|bush)-/.test(i.assetId)).map(at);
  const zebras = config.crossings.map((c) => c.at);
  const ids = new Set(instances.map((i) => i.entityId));
  const added: StaticObjectInstance[] = [];
  let skipped = 0;

  const free = (assetId: string, p: Point2, yaw: number) => {
    if (inOld(p) || s.paved.has(p)) return undefined;
    for (const polygon of footprint(assetId, p[0], p[1], yaw)) {
      const b = box(polygon);
      if (
        [...obstacles.near(b, CLEARANCE)].some((o) =>
          convexOverlap(grow(polygon, CLEARANCE), o.polygon),
        )
      )
        return undefined;
    }
    return anchorY(terrain, assetId, p[0], p[1], yaw);
  };
  /** Ставит модель в `p` или со сдвигом вдоль `u` до `reach` м; возвращает место. */
  const put = (
    kind: string,
    assetId: string,
    p: Point2,
    u: Point2,
    yaw: number,
    reach: number,
    ok: (q: Point2) => boolean,
  ): Point2 | undefined => {
    for (let k = 0; k <= reach; k += 0.5)
      for (const sign of k ? [1, -1] : [1]) {
        const q = round(add(p, u, k * sign));
        const entityId = `${kind}-komm-${createHash('sha1').update(`${kind}:${q[0]},${q[1]}`).digest('hex').slice(0, 16)}`;
        // Уже стоит с прошлого запуска: место занято им самим, сдвигать нельзя.
        if (ids.has(entityId)) return q;
        if (!ok(q)) continue;
        const y = free(assetId, q, yaw);
        if (y === undefined) continue;
        added.push({
          entityId,
          assetId,
          position: { x: q[0], y: r3(y), z: q[1] },
          rotation: { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) },
          enabled: true,
          instanceRevision: 1,
        });
        addObstacle(assetId, q[0], q[1], yaw);
        return q;
      }
    skipped++;
    return undefined;
  };
  const near = (list: Point2[], p: Point2, r: number) => list.some((x) => len(sub(p, x)) < r);

  // Светофоры: у светофорных переходов — по одному у каждого бордюра перед «зеброй», лицом к
  // машинам; у светофорных узлов без такого перехода рядом — на улице с обеих сторон.
  const lights: Point2[] = [];
  const signalSites = [
    ...config.crossings.filter((c) => c.signals).map((c) => ({ ...c, back: LIGHT_BEFORE })),
    ...config.junctions
      .filter((j) => !config.crossings.some((c) => c.signals && len(sub(c.at, j.at)) < 30))
      .map((j) => ({ at: j.at, along: j.along, back: JUNCTION_BACK })),
  ];
  for (const c of signalSites)
    for (const side of [1, -1]) {
      const n: Point2 = [left(c.along)[0] * side, left(c.along)[1] * side];
      // Машины у бордюра `n` едут по `d`, справа от которых `n`.
      const d: Point2 = [n[1], -n[0]];
      const base = add(c.at, d, -c.back);
      const kerb = edge(s.road, base, n) ?? edge(s.road, c.at, n);
      if (kerb === undefined) {
        skipped++;
        continue;
      }
      const p = add(base, n, kerb + LIGHT_SETBACK);
      const yaw = Math.atan2(d[1], -d[0]);
      const q = put('light', LIGHT, p, d, yaw, 3, (q) => !near(lights, q, 4));
      if (q) lights.push(q);
    }
  const lamps: Point2[] = [];
  for (const w of config.ways)
    for (const { at: c, u } of walk(w.line, LAMP_SPACING))
      for (const side of [1, -1]) {
        const n: Point2 = [left(u)[0] * side, left(u)[1] * side];
        const kerb = edge(s.road, c, n);
        if (kerb === undefined) continue;
        const p = add(c, n, kerb + LAMP_SETBACK);
        // Плафон (+X модели) — к дороге.
        const yaw = Math.atan2(n[1], -n[0]);
        const q = put(
          'lamp',
          LAMP,
          p,
          u,
          yaw,
          5,
          (q) =>
            !near(zebras, q, CROSSING_CLEAR) &&
            !near(stops, q, STOP_CLEAR) &&
            !near([...poles, ...lights, ...lamps], q, LAMP_GAP),
        );
        if (q) lamps.push(q);
      }
  const trees: Point2[] = [];
  for (const w of config.ways)
    for (const { at: c, u } of walk(w.line, TREE_SPACING))
      for (const side of [1, -1]) {
        const n: Point2 = [left(u)[0] * side, left(u)[1] * side];
        const kerb = edge(s.road, c, n);
        if (kerb === undefined) continue;
        // Газон у бордюра: первый отрезок зелени не дальше TREE_VERGE_REACH м от бордюра.
        let from: number | undefined, to: number | undefined;
        for (let k = 0.25; k <= TREE_VERGE_REACH + 4; k += 0.25) {
          const g = s.green.has(add(c, n, kerb + k)) && !s.paved.has(add(c, n, kerb + k));
          if (g && from === undefined) {
            if (k > TREE_VERGE_REACH) break;
            from = k;
          }
          if (!g && from !== undefined) {
            to = k;
            break;
          }
        }
        if (from === undefined) continue;
        to ??= TREE_VERGE_REACH + 4;
        if (to - from < TREE_MIN_VERGE) continue;
        const p = add(c, n, kerb + Math.min((from + to) / 2, from + 2));
        const roll =
          createHash('sha1')
            .update(`tree:${round(p)}`)
            .digest()
            .readUInt32BE(0) /
          2 ** 32;
        const assetId = TREE_MIX.find(([share]) => roll < share)![1];
        const q = put(
          'tree',
          assetId,
          p,
          u,
          0,
          1.5,
          (q) =>
            s.green.has(q) &&
            !near(zebras, q, CROSSING_CLEAR) &&
            !near(stops, q, STOP_CLEAR) &&
            !near([...poles, ...lights, ...lamps], q, TREE_POLE_GAP) &&
            !near(planted, q, TREE_KEEP) &&
            !near(trees, q, TREE_SPACING * 0.75),
        );
        if (q) trees.push(q);
      }
  return {
    added,
    skipped,
    counts: { lights: lights.length, lamps: lamps.length, trees: trees.length },
  };
}
/** Контур с запасом: растяжение от центра (контуры моделей выпуклые). */
function grow(polygon: Point2[], margin: number): Point2[] {
  const c = polygon.reduce((s, p) => add(s, p, 1 / polygon.length), [0, 0] as Point2);
  return polygon.map((p) => add(p, unit(sub(p, c)), margin));
}

// ---------- запуск ----------

function svg(
  recipe: { color: string; layers: { id: string; color: string; polygons: Polygon[] }[] },
  extra: Polygon[],
  objects: StaticObjectInstance[],
) {
  const path = (ring: Point2[]) => 'M' + ring.map(([x, z]) => `${x} ${z}`).join('L') + 'Z';
  let body = '';
  for (const layer of recipe.layers)
    for (const poly of layer.polygons)
      if (!poly[0].every(inOld))
        body += `<path d="${poly.map(path).join('')}" fill="${layer.color}"/>`;
  for (const poly of extra) body += `<path d="${poly.map(path).join('')}" fill="#ffffff"/>`;
  const colour = (id: string) => (id === LAMP ? '#ffd400' : id === LIGHT ? '#e0453a' : '#0b5d1e');
  for (const o of objects)
    body += `<circle cx="${o.position.x}" cy="${o.position.z}" r="${o.assetId.startsWith('tree') ? 1.4 : 0.9}" fill="${colour(o.assetId)}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1300 -760 2750 1420" width="5500" height="2840" style="background:${recipe.color}">${body}</svg>`;
}

function option(args: string[], name: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  if (args.includes('--init')) return init();
  const sourceText = await readFile(GROUND, 'utf8');
  const recipe = JSON.parse(sourceText);
  const layer = (id: string): Polygon[] => {
    const found = recipe.layers.find((l: { id: string }) => l.id === id);
    if (!found) throw new Error(`No ground layer ${id}`);
    return found.polygons;
  };
  const config = JSON.parse(await readFile(CONFIG, 'utf8')) as Config;
  const road = new Surface(layer('road'));
  const baseFile = option(args, '--base');

  if (!baseFile) {
    const sha = createHash('sha256').update(sourceText.replace(/\r\n/g, '\n')).digest('hex');
    const dry = args.includes('--dry');
    if (sha !== ORIGINAL_SHA256 && !dry)
      throw new Error(`Ground source ${sha} is not the pre-pass version; already applied?`);
    const marks = markings(config, road);
    console.log(`markings: ${marks.length} polygons (${config.crossings.length} crossings)`);
    await mkdir('dist/preview', { recursive: true });
    await writeFile('dist/preview/street-details.svg', svg(recipe, marks, []));
    if (dry) return;
    layer('markings').push(...marks);
    await writeFile(GROUND, JSON.stringify(recipe) + '\n');
    console.log(`written ${GROUND}`);
    return;
  }

  const editedFile = option(args, '--edited');
  const release = option(args, '--release') ?? 'dist/worlds/ring-block';
  if (!editedFile) throw new Error('--base requires --edited <out.json>');
  if (resolve(baseFile) === resolve(editedFile))
    throw new Error('--edited must differ from --base');
  const base: unknown = await readJson(baseFile);
  validateWorldLayoutSnapshot(base);
  const snapshot = base as WorldLayoutSnapshot;
  if (snapshot.worldId !== 'ring-block') throw new Error('Street details exist only in ring-block');
  const authoring = await readJson<{ assetReleaseVersion: string; terrain?: { file: string } }>(
    resolve(release, 'authoring.json'),
  );
  if (authoring.assetReleaseVersion !== snapshot.assetReleaseVersion) {
    const message = `Release ${release} is ${authoring.assetReleaseVersion.slice(0, 12)}, export is ${snapshot.assetReleaseVersion.slice(0, 12)}`;
    if (!args.includes('--preview'))
      throw new Error(`${message}; run make build from the deployed source`);
    console.warn(`${message}: preview only, do not patch with --edited`);
  }
  if (!authoring.terrain) throw new Error('Release has no terrain');
  const terrainData = validateTerrainPrivateData(
    await readJson(resolve(release, authoring.terrain.file)),
  );
  if (terrainData.formatVersion !== 2) throw new Error('Release terrain is not v2');
  const policies: Terrain['policies'] = new Map();
  for (const m of terrainData.placementModels ?? [])
    if (m.policy.kind === 'ground-anchor') policies.set(m.assetId, m.policy);
  const manifest = await readJson<ReleaseManifest>(resolve(release, 'manifest.json'));
  const assets = new Map<string, AssetGeometry>();
  for (const id of new Set([
    LAMP,
    LIGHT,
    ...TREE_MIX.map(([, id]) => id),
    ...snapshot.instances.filter((i) => i.enabled).map((i) => i.assetId),
  ]))
    assets.set(id, await assetGeometry(release, manifest, id));

  const plan = planObjects(
    config,
    snapshot.instances,
    assets,
    { grid: terrainData.grid, policies },
    {
      road,
      paved: new Surface([...layer('road'), ...layer('service'), ...layer('parking')]),
      green: new Surface([...layer('green'), ...layer('park')]),
    },
  );
  const edited: WorldLayoutSnapshot = {
    ...snapshot,
    instances: [...snapshot.instances, ...plan.added],
  };
  validateWorldLayoutSnapshot(edited);
  await mkdir(dirname(resolve(editedFile)), { recursive: true });
  await writeFile(editedFile, `${JSON.stringify(edited, null, 2)}\n`);
  await mkdir('dist/preview', { recursive: true });
  await writeFile('dist/preview/street-details-objects.svg', svg(recipe, [], plan.added));
  console.log(
    `street details: +${plan.counts.lights} traffic lights, +${plan.counts.lamps} lamps, +${plan.counts.trees} trees ` +
      `(${plan.added.length} new, ${plan.skipped} spots without room) → ${editedFile}`,
  );
}

if (process.argv[1]?.endsWith('street-details.ts')) await main();
