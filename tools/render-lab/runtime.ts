import { frame, houses, type Frame, type Route, type Tracks } from './camera';
import type { City, Tile } from './format';
import { webgl } from './webgl';

export type Mode = '0' | 'A' | 'B' | 'C';
export type Stats = {
  calls: number;
  triangles: number;
  loaded: number;
  bufferBytes: number;
  cull: number;
  shadow: number;
  refreshed: boolean;
  submit: number;
  upload: number;
  edit: number | null;
  work: number;
  plan: number;
  loadToSubmit?: number;
  gpu?: number;
};
export type Backend = {
  stage: (tiles: Tile[], read: (file: string) => Promise<ArrayBuffer>) => Promise<() => void>;
  ready?: () => Promise<void>;
  complete?: () => boolean;
  draw: (f: Frame, stats: Stats) => void;
};
export async function read(file: string) {
  const response = await fetch(file);
  if (!response.ok) throw Error('Missing ' + file);
  return response.arrayBuffer();
}
export async function json<T>(file: string): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await read(file)));
}

// Observe actual driver commands, including shadow passes and instanced trees.
function counters(gl: WebGL2RenderingContext) {
  let calls = 0,
    triangles = 0,
    bufferBytes = 0;
  const bound = new Map<number, WebGLBuffer | null>(),
    sizes = new Map<WebGLBuffer, number>();
  function wrap(name: string, before: (...args: any[]) => void) {
    const target = gl as unknown as Record<string, (...args: any[]) => unknown>;
    const original = target[name].bind(gl);
    target[name] = (...args) => {
      before(...args);
      return original(...args);
    };
  }
  wrap('bindBuffer', (target, buffer) => bound.set(target, buffer));
  wrap('bufferData', (target, data, _usage, _offset, length) => {
    // Element bindings are VAO-local, so consult GL only at allocation.
    const buffer =
      target === gl.ELEMENT_ARRAY_BUFFER
        ? gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING)
        : bound.get(target);
    if (!buffer) throw Error('Unbound buffer');
    const size =
      typeof data === 'number' ? data : length ? length * data.BYTES_PER_ELEMENT : data.byteLength;
    bufferBytes += size - (sizes.get(buffer) ?? 0);
    sizes.set(buffer, size);
  });
  wrap('deleteBuffer', (buffer) => {
    bufferBytes -= sizes.get(buffer) ?? 0;
    sizes.delete(buffer);
  });
  function count(mode: number, n: number, instances = 1) {
    calls++;
    if (mode === gl.TRIANGLES) triangles += (n / 3) * instances;
  }
  wrap('drawArrays', (mode, _start, n) => count(mode, n));
  wrap('drawArraysInstanced', (mode, _start, n, instances) => count(mode, n, instances));
  wrap('drawElements', (mode, n) => count(mode, n));
  wrap('drawElementsInstanced', (mode, n, _type, _offset, instances) => count(mode, n, instances));
  return {
    reset() {
      calls = triangles = 0;
    },
    snapshot() {
      return { calls, triangles, bufferBytes };
    },
  };
}

export async function open(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mode: Mode,
  measure: boolean,
) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    stencil: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  }) as WebGL2RenderingContext | null;
  if (!gl) throw Error('WebGL2 unavailable');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
  const timer =
    measure && !/swiftshader|llvmpipe|software/i.test(renderer)
      ? gl.getExtension('EXT_disjoint_timer_query_webgl2')
      : null;
  const meter = counters(gl);
  const [city, tracks, backend] = await Promise.all([
    json<City>('city.json'),
    json<Tracks>('tracks.json'),
    mode === '0'
      ? (await import('./original')).original(gl)
      : mode === 'A'
        ? (await import('./babylon')).babylon(gl)
        : webgl(gl),
  ]);
  if (city.version !== 1) throw Error('Unsupported tile version');
  const ids = new Set(
    city.tiles.flatMap((t) => t.layers.flatMap((l) => l.entries.map((e) => e.entityId))),
  );
  if (houses.some((id) => !ids.has(id))) throw Error('Route refers to an absent house');
  const resident = new Set<string>();
  const pixel = new Uint8Array(4);
  let first = true;
  return {
    renderer,
    mapVersion: city.mapVersion,
    timer: !!timer,
    async step(route: Route, index: number, fade?: boolean) {
      const start = performance.now();
      const p = tracks[route][index];
      const f = frame(fade === undefined ? p : { ...p, fade });
      const missing = city.tiles.filter((t) => {
        if (resident.has(t.id)) return false;
        const b = t.bounds;
        const dx = Math.max(0, b[0] - p.x, p.x - b[3]),
          dz = Math.max(0, b[2] - p.z, p.z - b[5]);
        return dx * dx + dz * dz <= (f.radius + 32) ** 2;
      });
      const plan = performance.now() - start;
      const stats: Stats = {
        ...meter.snapshot(),
        loaded: missing.length,
        cull: 0,
        shadow: 0,
        refreshed: false,
        submit: 0,
        upload: 0,
        edit: null,
        work: 0,
        plan,
      };
      // I/O and asynchronous decoding are outside the synchronous render interval.
      const upload = missing.length ? await backend.stage(missing, read) : undefined;
      const begin = performance.now();
      if (upload) {
        upload();
        for (const t of missing) resident.add(t.id);
        stats.upload = performance.now() - begin;
      }
      if (first) await backend.ready?.();
      const renderStart = performance.now();
      const query = timer ? gl!.createQuery() : null;
      if (query) gl!.beginQuery(timer.TIME_ELAPSED_EXT, query);
      meter.reset();
      backend.draw(f, stats);
      const end = performance.now();
      if (query) gl!.endQuery(timer.TIME_ELAPSED_EXT);
      stats.work = plan + stats.upload + (end - renderStart);
      if (upload) stats.loadToSubmit = end - start;
      Object.assign(stats, meter.snapshot());
      // Drain outside the interval: SwiftShader must not stall the NEXT sample.
      if (first || measure) {
        gl!.readPixels(0, 0, 1, 1, gl!.RGBA, gl!.UNSIGNED_BYTE, pixel);
        const error = gl!.getError();
        if (error || gl!.isContextLost() || !stats.triangles)
          throw Error('Incomplete frame: ' + error + ' ' + JSON.stringify(stats));
      }
      if (query) {
        for (let i = 0; i < 100 && !gl!.getQueryParameter(query, gl!.QUERY_RESULT_AVAILABLE); i++)
          await new Promise((resolve) => setTimeout(resolve, 1));
        if (
          gl!.getQueryParameter(query, gl!.QUERY_RESULT_AVAILABLE) &&
          !gl!.getParameter(timer.GPU_DISJOINT_EXT)
        )
          stats.gpu = gl!.getQueryParameter(query, gl!.QUERY_RESULT) / 1e6;
        gl!.deleteQuery(query);
      }
      if (first && backend.complete) {
        const deadline = performance.now() + 30000;
        while (!backend.complete()) {
          if (performance.now() > deadline) throw Error('Initial scene did not settle');
          await new Promise((resolve) => setTimeout(resolve, 16));
          backend.draw(f, stats);
          gl!.readPixels(0, 0, 1, 1, gl!.RGBA, gl!.UNSIGNED_BYTE, pixel);
        }
      }
      first = false;
      return stats;
    },
  };
}
