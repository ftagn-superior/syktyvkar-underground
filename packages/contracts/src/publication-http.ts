import { AssembledPublication } from './world-publication-assembly.js';
import {
  PUBLICATION_LIMITS,
  WORLD_PUBLICATION_FORMAT_VERSION,
  partPath,
  bundlePath,
  publicationBaseIdentity,
  validatePublicationRoot,
  checkPublication,
  type WorldCellPart,
  type WorldCatalogPart,
} from './world-publication-format.js';
import { decodeGraphicsPack } from './graphics-pack.js';
import { WORLD_FORMAT_VERSION } from './world-types.js';

export class WorldVersionMismatch extends Error {
  constructor() {
    super('VERSION_MISMATCH');
  }
}
async function digest(bytes: Uint8Array<ArrayBufferLike>) {
  const view = bytes as Uint8Array<ArrayBuffer>;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', view)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
const parse = (bytes: Uint8Array) =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
export async function fetchPublication(
  url: URL,
  sha: string,
  read: (url: string) => Promise<Response>,
  previous?: AssembledPublication,
  expectedSimulation?: string,
) {
  const start = performance.now();
  const response = await read(url.href);
  async function body(r: Response, max: number) {
    if (!r.ok) throw new Error('World resource unavailable: ' + r.status);
    checkPublication(Number(r.headers.get('content-length')) <= max, 'response length');
    const reader = r.body?.getReader();
    if (!reader) throw new Error('Missing publication body');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        throw new Error('Publication response exceeds byte limit');
      }
      chunks.push(value);
    }
    const result = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      result.set(c, at);
      at += c.length;
    }
    return result;
  }
  const bytes = await body(response, PUBLICATION_LIMITS.root),
    received = performance.now();
  if ((await digest(bytes)) !== sha) throw new WorldVersionMismatch();
  const raw = parse(bytes);
  if (
    raw.formatVersion !== WORLD_PUBLICATION_FORMAT_VERSION ||
    raw.manifestFormatVersion !== WORLD_FORMAT_VERSION
  )
    throw new WorldVersionMismatch();
  const root = validatePublicationRoot(raw);
  if (expectedSimulation && expectedSimulation !== root.simulationConfigHash)
    throw new WorldVersionMismatch();
  const verified = performance.now();
  const sameBase =
    previous && publicationBaseIdentity(previous.root) === publicationBaseIdentity(root);
  const known = new Map(previous?.root.cells.map((h, i) => [h, previous.parts[i]] as const));
  const parts: WorldCellPart[] = new Array(root.cells.length);
  const needed: number[] = [];
  root.cells.forEach((h, i) => {
    const part = known.get(h);
    if (part) parts[i] = part;
    else needed.push(i);
  });
  let catalog = previous?.root.catalog === root.catalog ? previous.catalog : undefined;
  const get = (path: string, max: number) =>
    read(new URL(path, url).href).then((r) => body(r, max));
  let partsVerifyMs = 0,
    partsFetchMs = 0;
  const checked = async (data: Uint8Array, h: string) => {
    if ((await digest(data)) !== h) throw new WorldVersionMismatch();
    const p = parse(data);
    if (p.formatVersion !== 1) throw new WorldVersionMismatch();
    return p;
  };
  // Verify each bounded batch before fetching the next. Timings are disjoint wall-clock stages.
  const jobs: Array<() => Promise<() => Promise<void>>> = [];
  if (!catalog)
    jobs.push(async () => {
      const bytes = await get(partPath(root.catalog), PUBLICATION_LIMITS.catalog);
      return async () => {
        catalog = (await checked(bytes, root.catalog)) as WorldCatalogPart;
      };
    });
  if (previous && (sameBase || needed.length <= 32)) {
    for (const i of needed)
      jobs.push(async () => {
        const bytes = await get(partPath(root.cells[i]), PUBLICATION_LIMITS.cell);
        return async () => {
          parts[i] = await checked(bytes, root.cells[i]);
        };
      });
  } else {
    for (const b of root.bundles)
      if (needed.some((i) => i >= b.first && i < b.first + b.count))
        jobs.push(async () => {
          const data = await get(bundlePath(b.sha), PUBLICATION_LIMITS.bundle);
          return async () => {
            if ((await digest(data)) !== b.sha) throw new WorldVersionMismatch();
            const entries = decodeGraphicsPack(data);
            checkPublication(entries.size === b.count, 'bundle count');
            let i = b.first;
            for (const [path, bytes] of entries) {
              const h = root.cells[i];
              checkPublication(
                path === partPath(h) && bytes.length <= PUBLICATION_LIMITS.cell,
                'bundle entry',
              );
              const part = await checked(bytes, h);
              parts[i] ??= part;
              i++;
            }
          };
        });
  }
  const batch = sameBase ? 8 : 6;
  for (let i = 0; i < jobs.length; i += batch) {
    const start = performance.now();
    const verifiers = await Promise.all(jobs.slice(i, i + batch).map((read) => read()));
    const done = performance.now();
    partsFetchMs += done - start;
    await Promise.all(verifiers.map((verify) => verify()));
    partsVerifyMs += performance.now() - done;
  }
  const fetched = performance.now();
  const publication = sameBase
    ? previous.next(
        sha,
        root,
        root.cells.flatMap((h, index) =>
          h === previous.root.cells[index] ? [] : [{ sha: h, index, part: parts[index] }],
        ),
      )
    : AssembledPublication.full(sha, root, catalog!, parts);
  return {
    publication,
    timings: {
      rootFetchMs: received - start,
      rootVerifyMs: verified - received,
      partsFetchMs,
      partsVerifyMs,
      assembleMs: performance.now() - fetched - publication.diffMs,
      diffMs: publication.diffMs,
      partsFetched: needed.length,
      partsReused: root.cells.length - needed.length,
    },
  };
}
/** Read a server publication by its immutable versioned URL. */
export async function loadPublicationFromHttp(input: string | URL) {
  const url = new URL(input),
    sha = url.pathname.split('/').at(-2)!;
  return (await fetchPublication(url, sha, (href) => fetch(href))).publication.manifest;
}
