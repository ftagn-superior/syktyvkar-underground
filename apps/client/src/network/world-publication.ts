import {
  fetchPublication,
  validateWorldManifest,
  changedWorldPublicationCells,
  canonicalJson,
  loadWorldHeader,
  type WorldInfo,
  type WorldPublicationInfo,
} from '@su/contracts';
export { WorldVersionMismatch } from '@su/contracts';
import type { PublicationPartCache } from './publication-parts';
import { VerifiedResources, type VerifiedByteCache } from '../streaming/resources';

export async function getResponse(
  url: string,
  cache: RequestCache = 'no-cache',
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetch(url, {
    cache,
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
      : AbortSignal.timeout(12_000),
  });
  signal?.throwIfAborted();
  if (!response.ok) throw new Error(`WORLD_NOT_READY: ${response.status}`);
  return response;
}

export async function discoverWorld(signal: AbortSignal): Promise<WorldInfo> {
  const response = await getResponse('/api/world', 'no-cache', signal);
  const info: WorldInfo = await response.json();
  signal.throwIfAborted();
  return info;
}

type Timings = Awaited<ReturnType<typeof fetchPublication>>['timings'];
export async function loadWorldPublication(
  info: WorldInfo | WorldPublicationInfo,
  cache: VerifiedByteCache,
  signal: AbortSignal,
  parts: PublicationPartCache,
  onManifestVerified?: (timings: Timings) => void,
) {
  const url = new URL(info.manifestUrl, location.href);
  const previous = parts.previous(info);
  const { publication, timings } = await fetchPublication(
    url,
    info.mapVersion,
    (href) => getResponse(href, 'default', signal),
    previous,
    info.simulationConfigHash,
  );
  signal.throwIfAborted();
  const manifest = publication.manifest,
    delta = publication.delta;
  if (new URLSearchParams(location.search).get('verifyManifest') === '1') {
    validateWorldManifest(manifest);
    if (
      delta &&
      canonicalJson(delta.changedCellIds) !==
        canonicalJson(changedWorldPublicationCells(delta.from, manifest))
    )
      throw new Error('Verified cell delta mismatch');
  }
  onManifestVerified?.(timings);
  const resources = new VerifiedResources(manifest, new URL('.', url).href, { cache });
  try {
    const definition = await loadWorldHeader(manifest, (path) => resources.read(path, signal));
    signal.throwIfAborted();
    return { url, manifest, resources, definition, publication, delta };
  } catch (error) {
    resources.dispose();
    throw error;
  }
}
