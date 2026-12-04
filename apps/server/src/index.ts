import { rm } from 'node:fs/promises';
import type { Pool } from 'pg';
import { SERVER_BUILD } from './build-identity.js';
import { randomUUID } from 'node:crypto';
import { WorldOwnership } from './world-ownership.js';
import { LayoutPublications } from './layout/live.js';
import { WorldEncodings } from './layout/encoded.js';
import { sendWorldAsset } from './layout/asset-http.js';
import { prepareLayoutWorld } from './layout/prepare.js';
import { readPlacementCatalog } from './layout/placement-catalog.js';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { clientStatic } from './client-static.js';
import {
  bundledReactionVersion,
  loadReactionRelease,
  verifyReactionClientBuild,
  ReactionReleaseError,
} from './reactions/release.js';
import { Server, matchMaker } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import {
  ANIMATION_CATALOG_VERSION,
  assertVoiceRange,
  type ContentCatalogVersions,
  BUS_FILE_MAX_BYTES,
  BUS_MAP_FILE,
  BUS_NETWORK_FILE,
  MAX_PLAYERS,
  PROTOCOL_VERSION,
  selectBusNetwork,
  validateBusNetwork,
  type BusNetwork,
  type WorldInfo,
} from '@su/contracts';
import { readFile, stat } from 'node:fs/promises';
import { WorldRoom } from './world-room.js';
import { readAuthoringRelease } from './layout/release.js';
import { AccountHttp } from './accounts/http.js';
import { AccountStore } from './accounts/store.js';
import { checkDatabaseSchema } from './migrations.js';
import { readDatabaseUrl, readItemCreationEnabled, type AccountConfig } from './config.js';
import { createDatabasePool } from './database.js';
import type { LoginProvider } from './accounts/telegram.js';

import { readVoiceConfig, type VoiceConfig } from './voice/config.js';
import { VoiceMedia } from './voice/media.js';

export interface GameServerOptions {
  voice?: VoiceConfig;
  pool?: Pool;
  port?: number;
  host?: string;
  worldDirectory?: string;
  modelCatalogDirectory?: string;
  clientDirectory?: string;
  reconnectSeconds?: number;
  prepareTimeoutMs?: number;
  layoutPreparationTimeoutMs?: number;
  itemCreationEnabled?: boolean;
  testDiagnostics?: boolean;
  accounts?: { config: AccountConfig; store: AccountStore; provider?: LoginProvider };
  /** Автобусы вместо `bus-network.json` из выпуска мира (тесты); null — без автобусов. */
  busNetwork?: BusNetwork | null;
}
/** Сеть автобусов из выпуска мира, сразу с маршрутами игры; без файла — мир без автобусов. */
async function readBusNetwork(worldDirectory: string): Promise<BusNetwork | undefined> {
  const path = resolve(worldDirectory, BUS_NETWORK_FILE);
  const size = await stat(path).then(
    (s) => s.size,
    () => undefined,
  );
  if (size === undefined) return;
  if (size > BUS_FILE_MAX_BYTES) throw new Error('Bus network file is too large');
  const network = validateBusNetwork(JSON.parse(await readFile(path, 'utf8')));
  if (!network) throw new Error('Invalid bus network. Run pnpm world:build.');
  return selectBusNetwork(network);
}
export async function createGameServer(options: GameServerOptions = {}) {
  assertVoiceRange();
  const media = new VoiceMedia(options.voice ?? readVoiceConfig());
  const itemCreationEnabled = options.itemCreationEnabled ?? readItemCreationEnabled();
  const worldDirectory = resolve(
    options.worldDirectory ?? `dist/worlds/${process.env.SU_WORLD ?? 'ring-block'}`,
  );
  const clientDirectory = resolve(options.clientDirectory ?? 'dist/client');
  const serveClientStatic = await clientStatic(clientDirectory);
  if (bundledReactionVersion)
    await verifyReactionClientBuild(clientDirectory, bundledReactionVersion);
  const reactions = await loadReactionRelease(
    resolve(
      bundledReactionVersion ? `${clientDirectory}/reactions` : 'apps/client/public/reactions',
    ),
  );
  if (bundledReactionVersion && bundledReactionVersion !== reactions.version)
    throw new ReactionReleaseError(
      'Каталог реакций не совпадает со сборкой сервера. Выпустите клиент и сервер вместе.',
    );
  const catalogVersions: ContentCatalogVersions = {
    reactions: reactions.version,
    animations: ANIMATION_CATALOG_VERSION,
  };
  const authored = await readAuthoringRelease(worldDirectory);
  const busNetwork =
    options.busNetwork === undefined
      ? await readBusNetwork(worldDirectory)
      : (options.busNetwork ?? undefined);
  const busNetworkBody = busNetwork ? JSON.stringify(busNetwork) : undefined;
  const busMapPath = resolve(worldDirectory, BUS_MAP_FILE);
  const busMap = busNetwork
    ? await stat(busMapPath).then(
        () => true,
        () => false,
      )
    : false;
  const placementCatalog = await readPlacementCatalog(
    authored,
    resolve(options.modelCatalogDirectory ?? `dist/model-catalogs/${authored.manifest.worldId}`),
  );
  // worldId проверен по шаблону [a-z0-9-] и безопасен как сегмент URL.
  const worldPath = `/worlds/${authored.manifest.worldId}`;
  const ownedPool =
    !options.pool && !options.accounts ? createDatabasePool(readDatabaseUrl()) : undefined;
  const pool = options.pool ?? options.accounts?.store.pool ?? ownedPool!;
  try {
    await checkDatabaseSchema(pool);
  } catch (error) {
    await ownedPool?.end();
    throw error;
  }
  const ownership = new WorldOwnership(pool, authored.definition.worldId, randomUUID());
  let prepared: Awaited<ReturnType<typeof prepareLayoutWorld>>;
  try {
    prepared = await prepareLayoutWorld(worldDirectory, ownership, false, authored);
  } catch (error) {
    await ownership.close();
    await ownedPool?.end();
    throw error;
  }
  const { manifest, definition } = prepared;
  const encodings = new WorldEncodings(prepared.store);
  const layouts = new LayoutPublications(prepared, encodings);
  let room: WorldRoom | undefined;
  const accounts = options.accounts
    ? new AccountHttp(
        options.accounts.config,
        options.accounts.store,
        (id) => room?.revokeAuthSession(id),
        options.accounts.provider,
      )
    : undefined;
  const http = createServer();
  const transport = new WebSocketTransport({
    server: http,
    maxPayload: 4096,
    pingInterval: 3000,
    pingMaxRetries: 2,
    beforeUpgrade: accounts
      ? (context) => {
          const origin = context.headers.get('origin');
          if (origin && origin !== accounts.config.publicOrigin)
            return new Response('Origin is not allowed.', { status: 403 });
        }
      : undefined,
  });
  let ready = false;
  const server = new Server({
    transport,
    greet: false,
    gracefullyShutdown: false,
    express(app) {
      app.disable('x-powered-by');
      app.set('trust proxy', 'loopback');
      if (accounts) app.use(accounts.router);
      else
        app.get('/api/me', (_req, res) => {
          res.setHeader('Cache-Control', 'no-store');
          res.json({ enabled: false, account: null });
        });
      app.get('/health/live', (_req, res) => res.json({ ok: true }));
      app.get('/health/ready', async (_req, res) => {
        let available = ready && !!room?.isReady();
        if (available) {
          try {
            await pool.query('SELECT 1');
          } catch {
            available = false;
          }
        }
        res.status(available ? 200 : 503).json({ ready: available });
      });
      app.get('/api/world', (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!ready || !room?.isReady(false)) {
          res.status(503).json({ code: 'WORLD_NOT_READY' });
          return;
        }
        const info: WorldInfo = {
          serverBuild: SERVER_BUILD,
          roomId: room.roomId,
          ...layouts.info(room.state.worldEpoch),
          protocolVersion: PROTOCOL_VERSION,
          catalogVersions,
          maxPlayers: MAX_PLAYERS,
          available: !room.hasReachedMaxClients(),
          dayStartPhaseMs: room.state.dayStartPhaseMs,
          serverElapsedMs: room.clock.elapsedTime,
          dayClock: {
            offsetMs: room.state.dayOffsetMs,
            frozenHour: room.state.dayFrozenHour,
          },
          ...(placementCatalog ? { placementCatalog: placementCatalog.reference } : {}),
        };
        res.json(info);
      });
      app.get('/reactions/:asset', (req, res) => {
        const bytes = reactions.assets.get(req.params.asset);
        if (!bytes) {
          res.sendStatus(404);
          return;
        }
        if (req.query.v !== undefined && req.query.v !== reactions.version) {
          res.setHeader('Cache-Control', 'no-store');
          res.sendStatus(410);
          return;
        }
        res.setHeader(
          'Cache-Control',
          req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
        res.type('image/svg+xml').send(bytes);
      });
      // Автобусы мира: сеть (маршруты игры) и подложка карты. Нет автобусов — 404.
      app.get('/api/bus-network', (_req, res) => {
        if (!busNetworkBody) {
          res.sendStatus(404);
          return;
        }
        res.setHeader('Cache-Control', 'no-cache');
        res.type('application/json').send(busNetworkBody);
      });
      app.get('/api/bus-map', (_req, res) => {
        if (!busMap) {
          res.sendStatus(404);
          return;
        }
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(busMapPath);
      });
      app.get('/api/diagnostics', async (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!ready || !room?.isReady()) {
          res.status(503).json({ code: 'WORLD_NOT_READY' });
          return;
        }
        const diagnostics = room.diagnostics();
        res.json({
          ...diagnostics,
          voice: { ...diagnostics.voice, worker: (await media.resourceUsage()) ?? null },
          store: { ...prepared.startup, storeNeedsSweep: layouts.storeNeedsSweep },
          worldEncodings: encodings.diagnostics(),
        });
      });
      // Serve the in-memory verified snapshot before the manifest allowlist route.
      app.use(`${worldPath}/placement-catalogs`, (req, res) => {
        res.vary('Accept-Encoding');
        if (
          !placementCatalog ||
          (req.method !== 'GET' && req.method !== 'HEAD') ||
          `${req.baseUrl}${req.path}` !== placementCatalog.reference.url
        ) {
          res.sendStatus(404);
          return;
        }
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.type('application/json').send(placementCatalog.body);
      });
      app.use(worldPath, (req, res, next) => {
        const found = layouts.find(worldPath + req.path);
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !found) {
          res.vary('Accept-Encoding');
          res.sendStatus(404);
          return;
        }
        sendWorldAsset(req, res, next, found.sha, found.file, encodings);
      });
      // These routes come before the SDK matcher: arbitrary room creation is
      // deliberately absent. The sole room is created once during startup.
      app.use('/matchmake', (req, res, next) => {
        if (/^\/(joinById|reconnect)\//.test(req.path)) {
          next();
          return;
        }
        res.status(403).json({ code: 403, error: 'Only the active world may be joined.' });
      });
      app.use(serveClientStatic);
    },
  });
  // Enforced in the matcher too, independently of HTTP middleware ordering.
  matchMaker.controller.exposedMethods = ['joinById', 'reconnect'];
  matchMaker.controller.standardHttpStatus = true;
  server.define('world', WorldRoom, {
    definition,
    manifest,
    media,
    catalogVersions,
    pool,
    ownership,
    itemStore: prepared.items,
    layouts,
    placementCatalog,
    reconnectSeconds: options.reconnectSeconds,
    prepareTimeoutMs: options.prepareTimeoutMs,
    layoutPreparationTimeoutMs: options.layoutPreparationTimeoutMs,
    busNetwork,
    itemCreationEnabled,
    testDiagnostics: options.testDiagnostics,
    accounts,
  });
  try {
    await media.start();
    await server.serverless();
    const listing = await matchMaker.createRoom('world', {});
    room = matchMaker.getLocalRoomById(listing.roomId) as WorldRoom;
    ready = true;
    await new Promise<void>((resolveListen, reject) => {
      http.once('error', reject);
      http.listen(options.port ?? 2567, options.host ?? '127.0.0.1', () => {
        http.off('error', reject);
        resolveListen();
      });
    });
  } catch (error) {
    ready = false;
    media.close();
    await server.gracefullyShutdown(false);
    await ownership.close();
    await ownedPool?.end();
    throw error;
  }
  encodings.enqueue(layouts.current.assembled.objects.keys());
  const migrationCleanup = Promise.all(
    ['layouts', 'encoded'].map(async (name) => {
      const dir = resolve(worldDirectory, name);
      if (
        await stat(dir).then(
          (s) => s.isDirectory(),
          () => false,
        )
      ) {
        await rm(dir, { recursive: true, force: true });
        console.info('Removed obsolete world directory', name);
      }
    }),
  ).catch((e) => console.warn('Obsolete world directory cleanup failed', e));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected listening address');
  let closing: Promise<void> | undefined;
  return {
    server,
    media,
    room,
    http,
    url: `http://${options.host ?? '127.0.0.1'}:${address.port}`,
    close() {
      ready = false;
      return (closing ??= (async () => {
        let saveError: unknown;
        try {
          await room!.shutdownWorld();
        } catch (error) {
          saveError = error;
        }
        try {
          await server.gracefullyShutdown(false);
        } finally {
          media.close();
        }
        await new Promise<void>((done) => {
          if (!http.listening) {
            done();
            return;
          }
          http.close(() => done());
          http.closeAllConnections();
        });
        await encodings.close();
        await migrationCleanup;
        await layouts.close().catch((error) => console.error('Layout cleanup failed', error));
        await ownership.close();
        await ownedPool?.end();
        if (saveError) throw saveError;
      })());
    },
  };
}
