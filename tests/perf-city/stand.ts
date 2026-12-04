import { loadPublicationFromHttp } from '../../packages/contracts/src/index.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDatabasePool } from '../../apps/server/src/database.js';
import { layoutHash } from '../../apps/server/src/layout/release.js';
import type {
  WorldInfo,
  WorldLayoutSnapshot,
  WorldManifest,
} from '../../packages/contracts/src/index.js';
import { sha256, type ImportedLayout } from './layout.js';
import type { Label, Options } from './options.js';
import { expectSuccess, startChild, stopChild, until, writeJson, type Child } from './process.js';

export const root = fileURLToPath(new URL('../..', import.meta.url));
export const buildCache = join(root, 'output/perf-city/builds');
const layoutWorker = fileURLToPath(new URL('layout-worker.ts', import.meta.url));
const execute = promisify(execFile);

export async function git(args: string[], cwd = root) {
  const { stdout } = await execute('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

export type Ref = { ref: string; label: Label; sha: string; directory: string; worktree: boolean };
export async function resolveRefs(refs: string[]): Promise<Ref[]> {
  return Promise.all(
    refs.map(async (ref, index) => {
      const worktree = ref === 'WORKTREE';
      const sha = await git([
        'rev-parse',
        '--verify',
        '--end-of-options',
        (worktree ? 'HEAD' : ref) + '^{commit}',
      ]);
      return {
        ref,
        label: index ? 'B' : 'A',
        sha,
        directory: worktree ? root : join(buildCache, sha),
        worktree,
      };
    }),
  );
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );
export async function prepareBuild(ref: Ref, signal: AbortSignal) {
  const directory = ref.directory;
  const server = join(directory, 'dist/server/main.mjs');
  if (ref.worktree) {
    if (!(await exists(server))) throw new Error('WORKTREE requires an existing pnpm build');
    return;
  }
  await mkdir(buildCache, { recursive: true });
  const marker = join(directory, 'dist/perf-city-build.json');
  const log = join(buildCache, ref.sha + '.log');
  const expected = {
    sha: ref.sha,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  };
  if (await exists(directory)) {
    if (
      (await realpath(directory)) !==
      (await realpath(await git(['rev-parse', '--show-toplevel'], directory)))
    )
      throw new Error('Invalid build worktree directory');
    if (
      (await git(['rev-parse', 'HEAD'], directory)) !== ref.sha ||
      (await git(['status', '--porcelain'], directory))
    )
      throw new Error(`Build cache has unexpected checkout state: ${relative(root, directory)}`);
  } else {
    await git(['worktree', 'add', '--detach', directory, ref.sha]);
  }
  const cached = await readFile(marker, 'utf8')
    .then((json) => JSON.parse(json))
    .catch(() => null);
  if (
    JSON.stringify(cached) === JSON.stringify(expected) &&
    (await exists(server)) &&
    (await exists(join(directory, 'dist/client/index.html')))
  )
    return;
  await rm(marker, { force: true });
  console.log(`Building ${ref.ref} (${ref.sha.slice(0, 8)}) in an isolated worktree`);
  const env = { ...process.env };
  for (const key of ['SU_BUILD_SHA', 'SU_BUILD_ID', 'SU_BUILT_AT']) delete env[key];
  const options = { cwd: directory, env, shell: process.platform === 'win32', signal };
  await expectSuccess(await startChild('pnpm', ['install', '--frozen-lockfile'], log, options));
  await expectSuccess(await startChild('pnpm', ['build'], log, options));
  await writeJson(marker, expected);
}

export async function freePort() {
  const listener = createServer();
  return new Promise<number>((resolvePort, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      listener.close((error) =>
        error
          ? reject(error)
          : resolvePort(typeof address === 'object' && address ? address.port : 0),
      );
    });
  });
}

async function readWorld(origin: string, signal: AbortSignal, server?: Child) {
  const info = await until(
    async () => {
      const response = await fetch(origin + '/api/world', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        redirect: 'error',
      }).catch(() => null);
      return response?.ok ? ((await response.json()) as WorldInfo) : null;
    },
    'Local game server did not publish /api/world',
    180_000,
    signal,
    server,
  );
  const manifestUrl = new URL(info.manifestUrl, origin);
  if (manifestUrl.origin !== origin)
    throw new Error('Manifest must be served by the same isolated stand');
  const response = await fetch(manifestUrl, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Published manifest request failed (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const raw = JSON.parse(bytes.toString('utf8'));
  const manifest: WorldManifest =
    raw.formatVersion === 1 ? await loadPublicationFromHttp(manifestUrl) : raw;
  return { info, manifest, manifestSha256: sha256(bytes) };
}

export type Stand = Awaited<ReturnType<typeof readWorld>> & {
  url: string;
  serverPid: number | null;
  imported: ImportedLayout | null;
};

function ensurePublished(ref: Ref, options: Options, snapshot: WorldLayoutSnapshot, stand: Stand) {
  const { info, imported, manifest } = stand;
  if (!ref.worktree && (info.serverBuild?.commit !== ref.sha || info.serverBuild.dirty !== false))
    throw new Error('Server build does not match the clean requested Git SHA');
  if (
    manifest.worldId !== snapshot.worldId ||
    info.layoutRevision !== snapshot.revision ||
    info.assetReleaseVersion !== (imported?.assetReleaseVersion ?? snapshot.assetReleaseVersion) ||
    info.layoutHash !== (imported?.hash ?? layoutHash(snapshot))
  )
    throw new Error('Published layout identity differs from the verified snapshot');
  if (manifest.worldId !== options.route.world) throw new Error('Unexpected published world');
}

export function testDatabase(value = process.env.SU_TEST_DATABASE_URL) {
  if (!value) throw new Error('SU_TEST_DATABASE_URL is required for a managed stand');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid SU_TEST_DATABASE_URL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.pathname.slice(1))
    throw new Error('SU_TEST_DATABASE_URL must name a PostgreSQL test database');
  return url;
}

export async function withStand<T>(
  ref: Ref,
  options: Options,
  snapshot: WorldLayoutSnapshot,
  stagedLayout: string,
  port: number,
  out: string,
  signal: AbortSignal,
  run: (stand: Stand) => Promise<T>,
) {
  if (options.url) {
    const stand = {
      ...(await readWorld(options.url, signal)),
      url: options.url,
      serverPid: null,
      imported: null,
    };
    ensurePublished(ref, options, snapshot, stand);
    return run(stand);
  }
  const schema = 'su_perf_' + randomBytes(12).toString('hex');
  const url = testDatabase();
  const admin = createDatabasePool(url.href);
  let created = false;
  let server: Child | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    url.searchParams.set('options', '-c search_path=' + schema);
    const origin = 'http://127.0.0.1:' + port;
    const env = {
      ...process.env,
      DATABASE_URL: url.href,
      HOST: '127.0.0.1',
      PORT: String(port),
      SU_WORLD: snapshot.worldId,
      PUBLIC_ORIGIN: '',
      CLIENT_ID: '',
      CLIENT_SECRET: '',
    };
    const importJson = join(out, 'import.json');
    await expectSuccess(
      await startChild(
        process.execPath,
        [
          '--import',
          'tsx',
          layoutWorker,
          ref.directory,
          stagedLayout,
          options.layoutSha,
          options.route.world,
          schema,
          String(options.allowWorldDiff),
          importJson,
        ],
        join(out, 'import.log'),
        { cwd: root, env, signal },
      ),
    );
    const imported: ImportedLayout = JSON.parse(await readFile(importJson, 'utf8'));
    server = await startChild(process.execPath, ['dist/server/main.mjs'], join(out, 'server.log'), {
      cwd: ref.directory,
      env,
    });
    // The port is reused for a warm entry, so wait for this specific child to bind it.
    await until(
      async () => ((await readFile(server!.log, 'utf8')).includes(origin) ? true : null),
      'Game server did not bind the perf-city port',
      180_000,
      signal,
      server,
    );
    const stand = {
      ...(await readWorld(origin, signal, server)),
      url: origin,
      serverPid: server.child.pid ?? null,
      imported,
    };
    ensurePublished(ref, options, snapshot, stand);
    return await run(stand);
  } finally {
    try {
      if (server) await stopChild(server, 15_000);
    } finally {
      try {
        if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    }
  }
}

export async function createOutput(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await mkdir(path);
}
