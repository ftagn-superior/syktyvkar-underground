import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeGraphicsPack, type WorldManifest } from '@su/contracts';
import { VerifiedByteCache, VerifiedResources } from './resources';
import { PreparationTrace } from '../diagnostics/preparation-trace';
const bytes = new TextEncoder().encode('verified');
const manifest = {
  files: Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `${i}`,
      createHash('sha256').update(bytes).digest('hex'),
    ]),
  ),
} as WorldManifest;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
function packedFixture(entries?: [string, Uint8Array][]) {
  const model = new Uint8Array([1, 2, 3, 4]);
  const parts = new Uint8Array([5, 6, 7]);
  const packed = encodeGraphicsPack(
    entries ?? [
      ['model.glb', model],
      ['parts.json', parts],
    ],
  );
  const payloads = new Map([
    ['graphics/a.pack', packed],
    ['model.glb', model],
    ['parts.json', parts],
  ]);
  const manifest = {
    cells: [{ cellId: '0_0', assetIds: ['a'], graphicsPacks: ['graphics/a.pack'] }],
    assets: {
      a: { modelFile: 'model.glb', partsFile: 'parts.json', collisionFile: 'collision.json' },
    },
    files: Object.fromEntries([...payloads].map(([path, value]) => [path, digest(value)])),
  } as unknown as WorldManifest;
  return { manifest, payloads, model, parts, packed };
}

describe('a server that is away for a moment', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  /** Pauses run on a fake clock without their random share; hashing stays real. */
  function served(answer: (call: number) => Response) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const calls: string[] = [];
    const resources = new VerifiedResources(manifest, '/', {
      fetch: async (url) => {
        calls.push(String(url));
        return answer(calls.length);
      },
    });
    const after = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 20; i++) await tick();
    };
    return { resources, calls, after };
  }
  const lost = (): Response => {
    throw new TypeError('Failed to fetch');
  };

  it.each([
    ['no connection', lost],
    ['a proxy without its server', () => new Response('', { status: 502 })],
    ['an unavailable server', () => new Response('', { status: 503 })],
    ['a gateway timeout', () => new Response('', { status: 504 })],
  ])('asks again after longer and longer pauses: %s', async (_name, fail) => {
    const { resources, calls, after } = served((call) => (call < 4 ? fail() : new Response(bytes)));
    const file = resources.read('0');
    await after(0);
    expect(calls).toHaveLength(1);
    await after(499);
    expect(calls).toHaveLength(1);
    await after(1);
    expect(calls).toHaveLength(2);
    await after(999);
    expect(calls).toHaveLength(2);
    await after(1);
    expect(calls).toHaveLength(3);
    await after(2000);
    expect(await file).toEqual(bytes);
    expect(calls).toHaveLength(4);
    resources.dispose();
  });
  it('gives up while the server still waits for the area, and lets other files pass meanwhile', async () => {
    const { resources, calls, after } = served((call) =>
      calls[call - 1] === '/11' ? new Response(bytes) : lost(),
    );
    const failed = Array.from({ length: 4 }, (_, i) =>
      resources.read(`${i}`).catch((error: Error) => error.message),
    );
    const good = resources.read('11');
    await after(0);
    expect(await good).toEqual(bytes);
    await after(500 + 1000 + 2000 + 3999);
    expect(resources.counters().pending).toBe(4);
    await after(1);
    expect(await Promise.all(failed)).toEqual(Array(4).fill('Failed to fetch'));
    expect(calls).toHaveLength(4 * 5 + 1);
    await after(60_000);
    expect(calls).toHaveLength(4 * 5 + 1);
    resources.dispose();
  });
  it.each([
    ['a missing file', () => new Response('', { status: 404 }), 'HTTP 404', 1],
    ['a wrong file', () => new Response(new Uint8Array([0])), 'SHA-256', 2],
  ])('reports %s at once', async (_name, answer, message, requests) => {
    const { resources, calls, after } = served(answer);
    const file = resources.read('0').catch((error: Error) => error.message);
    await after(0);
    expect(await file).toContain(message);
    await after(60_000);
    expect(calls).toHaveLength(requests);
    resources.dispose();
  });
  it('asks at once when the server is back, and never for a cancelled file', async () => {
    let up = false;
    const { resources, calls, after } = served(() => (up ? new Response(bytes) : lost()));
    const reader = new AbortController();
    const cancelled = resources.read('1', reader.signal).catch((error: Error) => error.name);
    const file = resources.read('0');
    await after(0);
    reader.abort();
    expect(await cancelled).toBe('AbortError');
    up = true;
    resources.retry();
    await after(0);
    expect(await file).toEqual(bytes);
    await after(60_000);
    expect(calls).toEqual(['/1', '/0', '/0']);
    up = false;
    resources.invalidate('0');
    const late = resources.read('2').catch((error: Error) => error.name);
    await after(0);
    resources.dispose();
    expect(await late).toBe('AbortError');
    await after(60_000);
    expect(calls).toHaveLength(4);
  });
});

describe('verified resources', () => {
  it('attributes queue, HTTP and verification time once with independent shared consumers', async () => {
    let now = 0;
    const body = (path: number) => Uint8Array.of(path);
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [i, digest(body(i))]));
    const finish = new Map<number, () => void>();
    let started!: () => void;
    const startedLast = new Promise<void>((resolve) => (started = resolve));
    const resources = new VerifiedResources({ files } as unknown as WorldManifest, '/', {
      fetch: async (url) => {
        const path = Number(String(url).slice(1));
        await new Promise<void>((resolve) => {
          finish.set(path, resolve);
          if (path === 4) started();
        });
        return new Response(body(path));
      },
    });
    const hash = vi
      .spyOn(crypto.subtle, 'digest')
      .mockImplementation(async (_algorithm, buffer) => {
        const data = new Uint8Array(buffer as ArrayBuffer);
        if (data[0] === 4) now += 4;
        return Uint8Array.from(createHash('sha256').update(data).digest()).buffer;
      });
    try {
      const blockers = Array.from({ length: 4 }, (_, i) => resources.read(String(i)));
      now = 2;
      const trace = new PreparationTrace(() => now);
      const pending = resources.read('4', undefined, 0, { tier: 'visible', trace });
      now = 4;
      const abort = new AbortController();
      const shared = new PreparationTrace(() => now);
      const cancelled = resources.read('4', abort.signal, 0, { tier: 'gate', trace: shared });
      expect(resources.queueSample()).toMatchObject({
        httpQueued: 1,
        httpPendingByTier: { gate: 1, visible: 0 },
      });
      now = 6;
      abort.abort();
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
      expect(resources.queueSample().httpPendingByTier).toMatchObject({ gate: 0, visible: 1 });
      now = 10;
      finish.get(0)!();
      await startedLast;
      expect(resources.queueSample().httpQueued).toBe(0);
      now = 20;
      finish.get(4)!();
      expect(await pending).toEqual(body(4));
      expect(trace.finish(now)).toMatchObject({ httpWaitMs: 8, httpMs: 10, verifyMs: 4 });
      expect(shared.finish(now)).toMatchObject({ httpWaitMs: 2, httpMs: 0, verifyMs: 0 });
      for (const id of [1, 2, 3]) finish.get(id)!();
      await Promise.all(blockers);
    } finally {
      hash.mockRestore();
      resources.dispose();
    }
  });
  it('shares verified hashes across immutable contexts without granting unlisted paths or sharing cancellation', async () => {
    const cache = new VerifiedByteCache(16);
    const fetches: string[] = [];
    const first = new VerifiedResources(
      { files: { 'old.bin': digest(bytes) } } as unknown as WorldManifest,
      '/old/',
      {
        cache,
        fetch: async (url) => {
          fetches.push(String(url));
          return new Response(bytes);
        },
      },
    );
    expect(await first.read('old.bin')).toEqual(bytes);
    const changed = new Uint8Array([1, 2, 3]);
    const next = new VerifiedResources(
      {
        files: { 'new.bin': digest(bytes), 'changed.bin': digest(changed) },
      } as unknown as WorldManifest,
      '/next/',
      {
        cache,
        fetch: async (url) => {
          fetches.push(String(url));
          return new Response(changed);
        },
      },
    );
    first.dispose();
    expect(await next.read('new.bin')).toEqual(bytes);
    await expect(next.read('old.bin')).rejects.toThrow('Unlisted');
    expect(await next.read('changed.bin')).toEqual(changed);
    expect(fetches).toEqual(['/old/old.bin', '/next/changed.bin']);
    expect(next.diagnostics()).toMatchObject({ cacheHits: 1, cacheBytes: 11 });
    next.dispose();
    expect(cache.diagnostics().cacheBytes).toBe(11);
    cache.clear();
    expect(cache.diagnostics().cacheBytes).toBe(0);
  });

  it('does not repopulate a permanently disposed session cache from late downloads', async () => {
    const cache = new VerifiedByteCache();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const resources = new VerifiedResources(manifest, '/', {
      cache,
      fetch: async () => {
        await gate;
        return new Response(bytes);
      },
    });
    const pending = resources.read('0');
    cache.dispose();
    finish();
    expect(await pending).toEqual(bytes);
    expect(cache.diagnostics()).toEqual({ cacheBytes: 0, cacheEntries: 0 });
    resources.dispose();
  });

  it('enforces one LRU budget across generations and distinct paths with the same hash', async () => {
    const cache = new VerifiedByteCache(bytes.length + 1);
    const options = { cache, fetch: async () => new Response(bytes) };
    const first = new VerifiedResources(manifest, '/old/', options);
    await first.read('0');
    await first.read('1');
    expect(cache.diagnostics()).toEqual({ cacheBytes: bytes.length, cacheEntries: 1 });
    const extra = new Uint8Array([7, 8, 9]);
    const next = new VerifiedResources(
      { files: { x: digest(extra) } } as unknown as WorldManifest,
      '/new/',
      {
        cache,
        fetch: async () => new Response(extra),
      },
    );
    await next.read('x');
    expect(cache.diagnostics()).toEqual({ cacheBytes: extra.length, cacheEntries: 1 });
    first.dispose();
    next.dispose();
    cache.clear();
  });

  it('loads verified physics packs into original collision entries and retains individual-file fallback', async () => {
    const collision = new Uint8Array([7, 8, 9]);
    const fixture = packedFixture();
    const packed = encodeGraphicsPack([['collision.json', collision]]);
    fixture.payloads.set('collision.json', collision);
    fixture.payloads.set('physics/a.pack', packed);
    fixture.manifest.cells[0].physicsPacks = ['physics/a.pack'];
    fixture.manifest.files['collision.json'] = digest(collision);
    fixture.manifest.files['physics/a.pack'] = digest(packed);
    const calls: string[] = [];
    const resources = new VerifiedResources(fixture.manifest, '/', {
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(Uint8Array.from(fixture.payloads.get(String(url).slice(1))!).buffer);
      },
    });
    await resources.prefetchPhysics('0_0');
    expect(await resources.read('collision.json')).toEqual(collision);
    expect(calls).toEqual(['/physics/a.pack']);
    expect(resources.diagnostics()).toMatchObject({ cacheBytes: 3, cacheEntries: 1 });
    resources.invalidate('collision.json');
    expect(await resources.read('collision.json')).toEqual(collision);
    expect(calls).toEqual(['/physics/a.pack', '/collision.json']);
    delete fixture.manifest.cells[0].physicsPacks;
    await resources.prefetchPhysics('0_0');
    expect(calls).toHaveLength(2);
    resources.dispose();
  });

  it('rejects corrupt or non-collision physics pack entries without publishing partial cache state', async () => {
    for (const entries of [
      [['collision.json', new Uint8Array([99])]],
      [['model.glb', new Uint8Array([1, 2, 3, 4])]],
    ] as [string, Uint8Array][][]) {
      const fixture = packedFixture();
      const packed = encodeGraphicsPack(entries);
      fixture.manifest.cells[0].physicsPacks = ['physics/a.pack'];
      fixture.manifest.files['physics/a.pack'] = digest(packed);
      fixture.manifest.files['collision.json'] = digest(new Uint8Array([7]));
      const resources = new VerifiedResources(fixture.manifest, '/', {
        fetch: async () => new Response(Uint8Array.from(packed).buffer),
      });
      await expect(resources.prefetchPhysics('0_0')).rejects.toThrow(
        /SHA-256|Unexpected physics pack entry/,
      );
      expect(resources.diagnostics().cacheBytes).toBe(0);
      resources.dispose();
    }
  });

  it('keeps a shared physics pack alive for a surviving cell and discards the last cancelled consumer', async () => {
    const fixture = packedFixture();
    const collision = new Uint8Array([7]);
    const packed = encodeGraphicsPack([['collision.json', collision]]);
    fixture.manifest.cells[0].physicsPacks = ['physics/a.pack'];
    fixture.manifest.cells.push({ ...fixture.manifest.cells[0], cellId: '1_0' });
    fixture.manifest.files['physics/a.pack'] = digest(packed);
    fixture.manifest.files['collision.json'] = digest(collision);
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    const resources = new VerifiedResources(fixture.manifest, '/', {
      fetch: async (_url, options) => {
        signal = options!.signal as AbortSignal;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return new Response(Uint8Array.from(packed).buffer);
      },
    });
    const first = new AbortController();
    const cancelled = resources.prefetchPhysics('0_0', first.signal).catch((e: Error) => e.name);
    const retained = resources.prefetchPhysics('1_0');
    first.abort();
    expect(await cancelled).toBe('AbortError');
    expect(signal!.aborted).toBe(false);
    finish();
    await retained;
    expect(await resources.read('collision.json')).toEqual(collision);
    resources.invalidate('collision.json');
    const last = new AbortController();
    const abandoned = resources.prefetchPhysics('0_0', last.signal).catch((e: Error) => e.name);
    last.abort();
    expect(await abandoned).toBe('AbortError');
    finish();
    await tick();
    await tick();
    expect(resources.diagnostics().cacheBytes).toBe(0);
    resources.dispose();
  });

  it('transfers verified graphics and physics pack witnesses across contexts without downloading unchanged packs', async () => {
    const fixture = packedFixture();
    const collision = new Uint8Array([7, 8, 9]);
    fixture.payloads.set('collision.json', collision);
    fixture.payloads.set('physics/a.pack', encodeGraphicsPack([['collision.json', collision]]));
    fixture.manifest.cells[0].physicsPacks = ['physics/a.pack'];
    for (const [path, bytes] of fixture.payloads) fixture.manifest.files[path] = digest(bytes);
    const cache = new VerifiedByteCache();
    const calls: string[] = [];
    const fetcher: typeof fetch = async (url) => {
      calls.push(String(url));
      return new Response(
        Uint8Array.from(fixture.payloads.get(String(url).split('/').slice(2).join('/'))!).buffer,
      );
    };
    const previous = new VerifiedResources(fixture.manifest, '/old/', { cache, fetch: fetcher });
    await previous.prefetchGraphics('0_0');
    await previous.prefetchPhysics('0_0');
    const next = structuredClone(fixture.manifest);
    const modelB = new Uint8Array([10, 11]),
      partsB = new Uint8Array([12]),
      collisionB = new Uint8Array([13]);
    fixture.payloads.set('b.glb', modelB);
    fixture.payloads.set('b.parts', partsB);
    fixture.payloads.set('b.collision', collisionB);
    fixture.payloads.set(
      'graphics/b.pack',
      encodeGraphicsPack([
        ['b.glb', modelB],
        ['b.parts', partsB],
      ]),
    );
    fixture.payloads.set('physics/b.pack', encodeGraphicsPack([['b.collision', collisionB]]));
    for (const [path, bytes] of fixture.payloads) next.files[path] = digest(bytes);
    next.assets.b = {
      ...next.assets.a,
      modelFile: 'b.glb',
      partsFile: 'b.parts',
      collisionFile: 'b.collision',
    };
    next.cells[0].assetIds.push('b');
    next.cells[0].graphicsPacks!.push('graphics/b.pack');
    next.cells[0].physicsPacks!.push('physics/b.pack');
    const current = new VerifiedResources(next, '/next/', { cache, fetch: fetcher });
    previous.dispose();
    await current.prefetchGraphics('0_0');
    await current.prefetchPhysics('0_0');
    expect(calls).toEqual([
      '/old/graphics/a.pack',
      '/old/physics/a.pack',
      '/next/graphics/b.pack',
      '/next/physics/b.pack',
    ]);
    expect(await current.read('b.collision')).toEqual(collisionB);
    current.dispose();
    cache.dispose();
  });

  it('checks current entry hashes and cell membership before sharing a pack witness', async () => {
    const fixture = packedFixture();
    const cache = new VerifiedByteCache();
    const original = new VerifiedResources(fixture.manifest, '/old/', {
      cache,
      fetch: async () => new Response(Uint8Array.from(fixture.packed).buffer),
    });
    await original.prefetchGraphics('0_0');
    const changed = structuredClone(fixture.manifest);
    changed.files['model.glb'] = 'f'.repeat(64);
    const current = new VerifiedResources(changed, '/new/', {
      cache,
      fetch: async () => new Response(Uint8Array.from(fixture.packed).buffer),
    });
    await expect(current.prefetchGraphics('0_0')).rejects.toThrow('SHA-256');
    const unrelated = structuredClone(fixture.manifest);
    unrelated.assets.b = { ...unrelated.assets.a, modelFile: 'b.glb', partsFile: 'b.parts' };
    unrelated.files['b.glb'] = digest(new Uint8Array([21]));
    unrelated.files['b.parts'] = digest(new Uint8Array([22]));
    unrelated.cells[0].assetIds = ['b'];
    const unauthorized = new VerifiedResources(unrelated, '/other/', {
      cache,
      fetch: async () => new Response(Uint8Array.from(fixture.packed).buffer),
    });
    await expect(unauthorized.prefetchGraphics('0_0')).rejects.toThrow(
      'Unexpected graphics pack entry',
    );
    original.dispose();
    current.dispose();
    unauthorized.dispose();
    cache.dispose();
  });

  it('unpacks one verified request into independent cached assets without retaining the envelope', async () => {
    const fixture = packedFixture();
    const calls: string[] = [];
    const resources = new VerifiedResources(fixture.manifest, '/', {
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(Uint8Array.from(fixture.payloads.get(String(url).slice(1))!).buffer);
      },
    });
    await resources.prefetchGraphics('0_0');
    const model = await resources.read('model.glb');
    model.fill(99);
    expect(await resources.read('model.glb')).toEqual(fixture.model);
    expect(await resources.read('parts.json')).toEqual(fixture.parts);
    await resources.prefetchGraphics('0_0');
    expect(calls).toEqual(['/graphics/a.pack']);
    expect(resources.diagnostics()).toMatchObject({ cacheBytes: 7, cacheEntries: 2, downloads: 1 });
    resources.dispose();
  });

  it('coalesces concurrent packs while allowing one consumer to cancel', async () => {
    const fixture = packedFixture();
    let finish!: () => void;
    let calls = 0;
    let requestSignal: AbortSignal | undefined;
    const resources = new VerifiedResources(fixture.manifest, '/', {
      fetch: async (_url, options) => {
        calls++;
        requestSignal = options!.signal as AbortSignal;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return new Response(Uint8Array.from(fixture.packed).buffer);
      },
    });
    const controller = new AbortController();
    const cancelled = resources
      .prefetchGraphics('0_0', controller.signal)
      .catch((e: Error) => e.name);
    const remaining = resources.prefetchGraphics('0_0');
    controller.abort();
    expect(await cancelled).toBe('AbortError');
    expect(requestSignal!.aborted).toBe(false);
    finish();
    await remaining;
    expect(calls).toBe(1);
    expect(await resources.read('model.glb')).toEqual(fixture.model);
    resources.dispose();
  });

  it('reuses a shared pack for a partially uncached neighboring cell and reloads it after eviction', async () => {
    const fixture = packedFixture();
    const extra = new Uint8Array([8, 9]);
    const ownPack = encodeGraphicsPack([
      ['b.glb', extra],
      ['b.json', extra],
    ]);
    fixture.payloads.set('b.glb', extra);
    fixture.payloads.set('b.json', extra);
    fixture.payloads.set('graphics/b.pack', ownPack);
    fixture.manifest.assets.b = {
      ...fixture.manifest.assets.a,
      modelFile: 'b.glb',
      partsFile: 'b.json',
    };
    fixture.manifest.cells.push({
      ...fixture.manifest.cells[0],
      cellId: '1_0',
      assetIds: ['a', 'b'],
      graphicsPacks: ['graphics/a.pack', 'graphics/b.pack'],
    });
    for (const [path, bytes] of fixture.payloads) fixture.manifest.files[path] = digest(bytes);
    const calls: string[] = [];
    const resources = new VerifiedResources(fixture.manifest, '/', {
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(Uint8Array.from(fixture.payloads.get(String(url).slice(1))!).buffer);
      },
    });
    await resources.prefetchGraphics('0_0');
    await resources.prefetchGraphics('1_0');
    expect(calls).toEqual(['/graphics/a.pack', '/graphics/b.pack']);
    resources.invalidate('model.glb');
    await resources.prefetchGraphics('1_0');
    expect(calls).toEqual(['/graphics/a.pack', '/graphics/b.pack', '/graphics/a.pack']);
    expect(await resources.read('model.glb')).toEqual(fixture.model);
    resources.dispose();
  });

  it('rejects corrupt or unrelated entries even if the envelope hash is valid', async () => {
    for (const entries of [
      [
        ['model.glb', new Uint8Array([99])],
        ['parts.json', new Uint8Array([5, 6, 7])],
      ],
      [['collision.json', new Uint8Array([1])]],
    ] as [string, Uint8Array][][]) {
      const fixture = packedFixture(entries);
      const resources = new VerifiedResources(fixture.manifest, '/', {
        fetch: async () => new Response(Uint8Array.from(fixture.packed).buffer),
      });
      await expect(resources.prefetchGraphics('0_0')).rejects.toThrow(
        /SHA-256|Unexpected graphics pack entry/,
      );
      expect(resources.diagnostics().cacheBytes).toBe(0);
      resources.dispose();
    }
  });

  it('falls back to standalone files after eviction and on old manifests', async () => {
    const fixture = packedFixture();
    const calls: string[] = [];
    const resources = new VerifiedResources(fixture.manifest, '/', {
      cacheBytes: 4,
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(Uint8Array.from(fixture.payloads.get(String(url).slice(1))!).buffer);
      },
    });
    await resources.prefetchGraphics('0_0');
    expect(resources.diagnostics().cacheBytes).toBeLessThanOrEqual(4);
    expect(await resources.read('model.glb')).toEqual(fixture.model);
    expect(calls).toEqual(['/graphics/a.pack', '/model.glb']);
    resources.dispose();
    delete fixture.manifest.cells[0].graphicsPacks;
    const old = new VerifiedResources(fixture.manifest, '/', {
      fetch: async () => {
        throw new Error('must not fetch');
      },
    });
    await old.prefetchGraphics('0_0');
    expect(old.diagnostics().downloads).toBe(0);
    old.dispose();
  });

  it('does not publish late pack bytes after its last consumer is cancelled', async () => {
    const fixture = packedFixture();
    let finish!: () => void;
    const resources = new VerifiedResources(fixture.manifest, '/', {
      fetch: async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return new Response(Uint8Array.from(fixture.packed).buffer);
      },
    });
    const controller = new AbortController();
    const cancelled = resources
      .prefetchGraphics('0_0', controller.signal)
      .catch((e: Error) => e.name);
    controller.abort();
    expect(await cancelled).toBe('AbortError');
    finish();
    await tick();
    await tick();
    expect(resources.diagnostics()).toMatchObject({ cacheBytes: 0, cacheEntries: 0 });
    resources.dispose();
  });
  it('coalesces reads, permits one consumer to cancel, limits HTTP to four and evicts LRU bytes', async () => {
    const gates: (() => void)[] = [];
    const signals: AbortSignal[] = [];
    let calls = 0;
    const resources = new VerifiedResources(manifest, '/', {
      cacheBytes: bytes.length * 2,
      fetch: async (_url, options) => {
        calls++;
        signals.push(options!.signal as AbortSignal);
        await new Promise<void>((resolve) => gates.push(resolve));
        return new Response(bytes);
      },
    });
    const controller = new AbortController();
    const cancelled = resources.read('0', controller.signal).catch((error: Error) => error.name);
    const duplicate = resources.read('0');
    const requests = Array.from({ length: 8 }, (_, i) => resources.read(`${i + 1}`));
    expect(calls).toBe(4);
    controller.abort();
    expect(await cancelled).toBe('AbortError');
    expect(signals[0].aborted).toBe(false);
    while (resources.diagnostics().pending) {
      for (const resolve of gates.splice(0)) resolve();
      await tick();
    }
    await Promise.all([duplicate, ...requests]);
    expect(calls).toBe(9);
    expect(resources.diagnostics()).toMatchObject({ httpPeak: 4, cacheEntries: 1, cacheBytes: 8 });
    resources.dispose();
    expect(resources.diagnostics().cacheBytes).toBe(0);
  });
  it('retries corrupt HTTP cache once with reload and keeps private copies of verified bytes', async () => {
    const modes: RequestCache[] = [];
    const resources = new VerifiedResources(manifest, '/', {
      fetch: async (_url, options) => {
        modes.push(options!.cache!);
        return new Response(modes.length === 1 ? new Uint8Array([0]) : bytes);
      },
    });
    const result = await resources.read('0');
    result.fill(0);
    expect(await resources.read('0')).toEqual(bytes);
    expect(modes).toEqual(['default', 'reload']);
    expect(resources.diagnostics().integrityRetries).toBe(1);
    resources.dispose();
  });
  it('rejects repeated corruption, supports explicit retry after HTTP failure and aborts the last reader', async () => {
    let corrupt = true;
    const resources = new VerifiedResources(manifest, '/', {
      fetch: async () => new Response(corrupt ? new Uint8Array([0]) : bytes),
    });
    await expect(resources.read('0')).rejects.toThrow('SHA-256');
    await tick();
    corrupt = false;
    expect(await resources.read('0')).toEqual(bytes);
    resources.dispose();
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    const slow = new VerifiedResources(manifest, '/', {
      fetch: async (_url, options) => {
        signal = options!.signal as AbortSignal;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return new Response(bytes);
      },
    });
    const pending = slow.read('0').catch((error: Error) => error.name);
    slow.dispose();
    expect(await pending).toBe('AbortError');
    expect(signal!.aborted).toBe(true);
    finish();
    await tick();
    expect(slow.diagnostics().cacheBytes).toBe(0);
  });
});
