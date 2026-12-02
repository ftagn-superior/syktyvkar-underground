import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import routeS89 from './route-s89.json';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import { baselineLayoutSha, baselineSha, sha256 } from './layout.js';

export type Mode = 'gpu' | 'control' | 'cpu';
export type Entry = 'cold' | 'warm';
export type Quality = 'standard' | 'economy';
export type Label = 'A' | 'B';
export type Segment = {
  name: string;
  holdMs: number;
  keys?: string[];
  look?: { yawDeg: number };
  orbitDeg?: number;
  visual?: boolean;
  drainHistoryAtMs?: number;
};
export type Route = {
  id: string;
  version: number;
  world: string;
  url: { initialZoom: number; time: number; weather: string };
  quality: Quality;
  camera?: 'overview' | 'first-person';
  settleAfterPlayingMs: number;
  segments: Segment[];
};

export const baselineRouteSha = sha256(canonicalJson(routeS89));

export const usage = `Usage: pnpm perf:city --layout <snapshot.json> [options]
  --ref <git-ref|WORKTREE>      repeat once for A/B (default: ${baselineSha.slice(0, 8)})
  --url <loopback-stand>        prestarted isolated stand, one ref only
  --repeats <N>                 pairs per ref (default: 3)
  --entries cold,warm          use a cold primer if only warm is selected
  --mode gpu,control,cpu       comma list (default: gpu; cpu defaults to warm)
  --quality standard|economy   defaults to the route profile
  --route <file>               defaults to route-s89.json
  --width 1920 --height 1080   native kiosk viewport in CSS pixels
  --refresh-hz 60|48           expected native refresh rate (default: 60)
  --delay-resource <glob>=<ms> hold the first matching world request after settle
  --cooldown 60                seconds between runs; --pre-cooldown 120 before the series
  --chrome <path>              installed Chrome executable
  --layout-sha256 <hex>        default: the S-64 snapshot SHA-256
  --allow-world-diff           allow differing authored releases with the same placements
  --out <new-directory>        new root for JSON, screenshots and traces
  --reference <series.json>    check baseline drift against a previously measured A/A series
  --smoke                      collect local SwiftShader evidence with a nonzero exit status

Options may also be set via SU_PERF_<UPPER_SNAKE_CASE>; SU_PERF_REF uses comma separation.
Managed stands require SU_TEST_DATABASE_URL (an isolated PostgreSQL test database).`;

function number(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(result) || result < min || result > max)
    throw new Error(`--${name} must be an integer in [${min}, ${max}]`);
  return result;
}

function list<T extends string>(value: string, allowed: readonly T[], name: string): T[] {
  const chosen = value.split(',') as T[];
  if (new Set(chosen).size !== chosen.length || chosen.some((v) => !allowed.includes(v)))
    throw new Error(`Invalid --${name}; choose from ${allowed.join(', ')}`);
  return chosen;
}

function validateRoute(route: Route) {
  const id = /^[a-z0-9][a-z0-9-]{0,63}$/;
  if (
    !id.test(route.id) ||
    !id.test(route.world) ||
    !Number.isSafeInteger(route.version) ||
    route.version < 1 ||
    !Number.isFinite(route.url.initialZoom) ||
    !Number.isFinite(route.url.time) ||
    route.url.time < 0 ||
    route.url.time >= 24 ||
    !id.test(route.url.weather) ||
    !Number.isInteger(route.settleAfterPlayingMs) ||
    route.settleAfterPlayingMs < 1 ||
    !Array.isArray(route.segments) ||
    (route.camera !== undefined && !['overview', 'first-person'].includes(route.camera)) ||
    !route.segments.some((s) => s.keys?.length || s.look) ||
    new Set(['settle', ...route.segments.map((s) => s.name)]).size !== route.segments.length + 1
  )
    throw new Error('Invalid perf-city route header or segments');
  for (const segment of route.segments) {
    if (
      !id.test(segment.name) ||
      !Number.isInteger(segment.holdMs) ||
      segment.holdMs < 1 ||
      (segment.keys &&
        (!Array.isArray(segment.keys) ||
          new Set(segment.keys).size !== segment.keys.length ||
          segment.keys.some((key) => !/^(?:ShiftLeft|Key[WASDQE])$/.test(key)))) ||
      (segment.look !== undefined &&
        (route.camera !== 'first-person' ||
          segment.keys?.length ||
          !Number.isFinite(segment.look?.yawDeg) ||
          Math.abs(segment.look.yawDeg) > 360 ||
          segment.look.yawDeg === 0)) ||
      (segment.orbitDeg !== undefined &&
        (route.camera === 'first-person' ||
          segment.keys?.length !== 1 ||
          !['KeyQ', 'KeyE'].includes(segment.keys[0]) ||
          !Number.isFinite(segment.orbitDeg) ||
          segment.orbitDeg <= 0 ||
          segment.orbitDeg > 360)) ||
      (segment.visual && (segment.keys?.length || segment.look || segment.holdMs < 1000)) ||
      (segment.drainHistoryAtMs !== undefined &&
        (segment.keys?.length ||
          segment.look ||
          segment.visual ||
          !Number.isInteger(segment.drainHistoryAtMs) ||
          segment.drainHistoryAtMs < 0 ||
          segment.drainHistoryAtMs >= segment.holdMs))
    )
      throw new Error(`Invalid perf-city segment: ${segment.name}`);
  }
}

export function parseResourceDelay(value: string | undefined) {
  if (value === undefined) return null;
  const split = value.lastIndexOf('=');
  const glob = value.slice(0, split);
  const ms = value.slice(split + 1);
  if (split < 1 || !/^\d+$/.test(ms)) throw new Error('Expected --delay-resource <glob>=<ms>');
  return { glob, ms: number(ms, 'delay-resource time', 3000, 1, 60_000) };
}

export function loopbackStand(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('--url must be a loopback HTTP origin');
  return url.origin;
}

export async function readOptions(args: string[], env = process.env) {
  const { values } = parseArgs({
    args: args[0] === '--' ? args.slice(1) : args,
    options: {
      ref: { type: 'string', multiple: true },
      url: { type: 'string' },
      repeats: { type: 'string' },
      entries: { type: 'string' },
      mode: { type: 'string' },
      quality: { type: 'string' },
      route: { type: 'string' },
      width: { type: 'string' },
      height: { type: 'string' },
      'refresh-hz': { type: 'string' },
      'delay-resource': { type: 'string' },
      cooldown: { type: 'string' },
      'pre-cooldown': { type: 'string' },
      chrome: { type: 'string' },
      layout: { type: 'string' },
      'layout-sha256': { type: 'string' },
      'allow-world-diff': { type: 'boolean' },
      out: { type: 'string' },
      reference: { type: 'string' },
      smoke: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return null;
  const fromEnv = (key: string) => env['SU_PERF_' + key.toUpperCase().replaceAll('-', '_')];
  type StringOption = {
    [K in keyof typeof values]-?: string extends (typeof values)[K] ? K : never;
  }[keyof typeof values];
  const get = (key: StringOption) => values[key] ?? fromEnv(key);
  const refs = values.ref ?? fromEnv('ref')?.split(',') ?? [baselineSha];
  const url = get('url');
  if (refs.length > 2 || refs.some((ref) => !ref.trim()) || (url && refs.length !== 1))
    throw new Error('Expected one or two Git refs, or one ref with --url');
  const routePath = get('route');
  const routeText = routePath ? await readFile(routePath, 'utf8') : JSON.stringify(routeS89);
  const route: Route = JSON.parse(routeText);
  validateRoute(route);
  const [quality, ...otherQualities] = list(
    get('quality') ?? route.quality,
    ['standard', 'economy'] as const,
    'quality',
  );
  if (otherQualities.length) throw new Error('Choose one --quality');
  const layout = get('layout');
  const layoutSha = (get('layout-sha256') ?? baselineLayoutSha).toLowerCase();
  if (!layout || !/^[a-f0-9]{64}$/.test(layoutSha))
    throw new Error('--layout and its expected SHA-256 are required');
  const requestedEntries = get('entries');
  const out = get('out');
  const seriesId = new Date().toISOString().replaceAll(':', '-');
  const refreshHz = number(get('refresh-hz'), 'refresh-hz', 60, 48, 60);
  if (refreshHz !== 48 && refreshHz !== 60) throw new Error('Choose --refresh-hz 60 or 48');
  return {
    refs,
    refreshHz,
    resourceDelay: parseResourceDelay(get('delay-resource')),
    url: url ? loopbackStand(url) : null,
    repeats: number(get('repeats'), 'repeats', 3, 1, 50),
    entries: list(requestedEntries ?? 'cold,warm', ['cold', 'warm'] as const, 'entries'),
    cpuEntries: list(requestedEntries ?? 'warm', ['cold', 'warm'] as const, 'entries'),
    modes: list(get('mode') ?? 'gpu', ['gpu', 'control', 'cpu'] as const, 'mode'),
    quality,
    route,
    routeSha: sha256(canonicalJson(route)),
    width: number(get('width'), 'width', 1920, 320, 7680),
    height: number(get('height'), 'height', 1080, 240, 4320),
    cooldownMs: number(get('cooldown'), 'cooldown', 60, 0, 3600) * 1000,
    preCooldownMs: number(get('pre-cooldown'), 'pre-cooldown', 120, 0, 3600) * 1000,
    chrome: get('chrome'),
    layout: resolve(layout),
    layoutSha,
    allowWorldDiff: values['allow-world-diff'] ?? fromEnv('allow-world-diff') === '1',
    smoke: values.smoke ?? fromEnv('smoke') === '1',
    reference: get('reference'),
    out: resolve(out ?? `output/perf-city/${seriesId}`),
    seriesId,
  };
}

export type Options = NonNullable<Awaited<ReturnType<typeof readOptions>>>;
export type Slot = {
  mode: Mode;
  label: Label;
  repeat: number;
  entry: Entry;
  primer: boolean;
};

export function schedule(
  options: Pick<Options, 'modes' | 'entries' | 'cpuEntries' | 'repeats'>,
  refs: { label: Label; sha: string }[],
) {
  const slots: Slot[] = [];
  for (const mode of options.modes) {
    // Only the A/A GPU series needs separate samples for both labels.
    const candidates =
      mode !== 'gpu'
        ? refs.filter((ref, index) => refs.findIndex((other) => other.sha === ref.sha) === index)
        : refs;
    const entries = mode === 'cpu' ? options.cpuEntries : options.entries;
    for (let repeat = 1; repeat <= options.repeats; repeat++) {
      const order = repeat % 2 ? candidates : [...candidates].reverse();
      for (const { label } of order) {
        slots.push({ mode, label, repeat, entry: 'cold', primer: !entries.includes('cold') });
        if (entries.includes('warm'))
          slots.push({ mode, label, repeat, entry: 'warm', primer: false });
      }
    }
  }
  return slots;
}
