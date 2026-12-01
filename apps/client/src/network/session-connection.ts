import { Client, CloseCode, type Room } from '@colyseus/sdk';
import {
  matchingCatalogVersions,
  PROTOCOL_VERSION,
  type AvatarSkinId,
  type WorldInfo,
} from '@su/contracts';
import { WorldState } from '@su/protocol';
import { CLIENT_CATALOG_VERSIONS } from '../presentation/catalog-versions';
import { readableError } from './errors';

export type ConnectionState =
  | 'loading'
  | 'ready'
  | 'connecting'
  | 'preparing'
  | 'waiting'
  | 'playing'
  | 'reconnecting'
  | 'error';

export type StoredSession = { token: string; epoch: string; actionId: number; accountId?: string };
const storageKey = 'su:session:v1';

function readStored(): StoredSession | undefined {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (typeof stored?.token === 'string' && typeof stored?.epoch === 'string')
      return { ...stored, actionId: Number.isSafeInteger(stored.actionId) ? stored.actionId : 0 };
  } catch {
    /* Storage can be disabled in private browser policies. */
  }
}

function writeStored(value?: StoredSession): void {
  try {
    if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
    else sessionStorage.removeItem(storageKey);
  } catch {
    /* The live session remains usable without reload restoration. */
  }
}

export function compatibleWorld(info: WorldInfo): boolean {
  return (
    info.protocolVersion === PROTOCOL_VERSION &&
    matchingCatalogVersions(CLIENT_CATALOG_VERSIONS, info.catalogVersions)
  );
}

interface ConnectionHost {
  current(): {
    info: WorldInfo;
    state: ConnectionState;
    room?: Room<WorldState>;
    accountId?: string;
    guestSkinId: AvatarSkinId;
  };
  discover(signal: AbortSignal): Promise<WorldInfo>;
  changePublication(info: WorldInfo): Promise<void>;
  markVersionMismatch(): void;
  acceptRestartInfo(info: WorldInfo): void;
  applyInfo(info: WorldInfo): void;
  cancelPublication(): void;
  preparePhysics(signal: AbortSignal): Promise<void>;
  setActionId(actionId: number): void;
  attach(room: Room<WorldState>): void;
  cleanup(preserveRecovery?: boolean): void;
  setState(state: ConnectionState): void;
  notice(message: string): void;
}

/** Owns matchmaking, reload restoration and recovery of the SDK room connection. */
export class SessionConnection {
  private lifetime = new AbortController();
  private joining?: AbortSignal;
  private recovery?: AbortController;

  constructor(private readonly host: ConnectionHost) {}

  get signal() {
    return this.lifetime.signal;
  }
  reset(): void {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.joining = undefined;
    this.stopRecovery();
  }

  async restore(): Promise<void> {
    const stored = readStored();
    if (!stored) return;
    const { accountId, info } = this.host.current();
    if (stored.accountId !== accountId) {
      writeStored();
      return;
    }
    if (stored.epoch !== info.worldEpoch) {
      writeStored();
      this.host.notice('Мир был перезапущен. Войдите снова; предметы сохранены.');
      return;
    }
    await this.join(stored);
  }

  async join(restore?: StoredSession): Promise<void> {
    if (this.host.current().room || this.joining) return;
    this.reset();
    this.host.cancelPublication();
    const signal = this.signal;
    this.joining = signal;
    const state = restore ? 'reconnecting' : 'connecting';
    this.host.setState(state);
    try {
      const info = await this.host.discover(signal);
      await this.reserve(info, state, signal, restore);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error && error.message.includes('VERSION_MISMATCH')) {
        try {
          const latest = await this.host.discover(signal);
          signal.throwIfAborted();
          if (!compatibleWorld(latest)) this.host.markVersionMismatch();
          else if (latest.mapVersion !== this.host.current().info.mapVersion) {
            await this.reserve(latest, state, signal, restore);
            return;
          }
        } catch (retryError) {
          error = retryError;
        }
      }
      if (signal.aborted) return;
      this.host.cleanup();
      writeStored();
      this.host.setState('ready');
      this.host.notice(
        restore
          ? 'Предыдущая сессия завершилась. Войдите, чтобы начать заново.'
          : readableError(error),
      );
    } finally {
      if (this.joining === signal) this.joining = undefined;
    }
  }

  private async reserve(
    info: WorldInfo,
    state: 'connecting' | 'reconnecting',
    signal: AbortSignal,
    restore?: StoredSession,
  ): Promise<void> {
    signal.throwIfAborted();
    if (!compatibleWorld(info)) {
      this.host.markVersionMismatch();
      throw new Error('VERSION_MISMATCH');
    }
    if (info.mapVersion !== this.host.current().info.mapVersion) {
      await this.host.changePublication(info);
      signal.throwIfAborted();
      if (info.mapVersion !== this.host.current().info.mapVersion)
        throw new Error('VERSION_MISMATCH');
      this.host.setState(state);
    }
    this.host.applyInfo(info);
    // Advisory preflight improves feedback; the server still reserves atomically.
    if (!restore && !info.available) throw new Error('WORLD_FULL');
    await this.host.preparePhysics(signal);
    signal.throwIfAborted();
    this.host.setActionId(restore?.actionId ?? 0);
    if (!restore) writeStored();
    const { accountId, guestSkinId } = this.host.current();
    const client = new Client(location.origin.replace(/^http/, 'ws'), {
      fetchFn: async (url, init) => {
        const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
        const response = await fetch(url, { ...init, signal: requestSignal });
        requestSignal.throwIfAborted();
        return response;
      },
    });
    const room = restore
      ? await client.reconnect<WorldState>(restore.token, WorldState)
      : await client.joinById<WorldState>(
          info.roomId,
          {
            protocolVersion: PROTOCOL_VERSION,
            catalogVersions: CLIENT_CATALOG_VERSIONS,
            mapVersion: info.mapVersion,
            simulationConfigHash: info.simulationConfigHash,
            accountMode: accountId ? 'account' : 'guest',
            expectedAccountId: accountId,
            skinId: accountId ? undefined : guestSkinId,
          },
          WorldState,
        );
    // The SDK handshake may already have reached the WebSocket when it was cancelled.
    if (signal.aborted) await room.leave();
    else this.host.attach(room);
  }

  bind(
    room: Room<WorldState>,
    hooks: {
      drop(): void;
      reconnect(): void;
      leave(code: number): string | undefined;
      save(): void;
    },
  ): void {
    // The SDK compares Date.now() with the join time, including clock jumps backwards.
    room.reconnection.minUptime = Number.NEGATIVE_INFINITY;
    room.reconnection.maxRetries = 30;
    room.reconnection.minDelay = 300;
    room.reconnection.maxDelay = 1500;
    room.reconnection.maxEnqueuedMessages = 0;
    const active = () => this.host.current().room === room;
    room.onDrop(() => {
      if (!active()) return;
      hooks.drop();
      this.beginRecovery();
    });
    room.onReconnect(() => {
      if (!active()) return;
      this.stopRecovery();
      hooks.reconnect();
      // The SDK publishes a replacement token and sends JOIN acknowledgement after this callback.
      queueMicrotask(() => {
        if (!active()) return;
        hooks.save();
        room.send('requestArea');
      });
    });
    room.onLeave((code) => {
      if (!active()) return;
      const notice = hooks.leave(code);
      const recovering =
        this.host.current().state === 'reconnecting' || code === CloseCode.SERVER_SHUTDOWN;
      this.host.cleanup(recovering);
      writeStored();
      if (recovering) {
        this.host.setState('reconnecting');
        this.beginRecovery();
      } else {
        this.host.setState('ready');
        this.host.notice(notice ?? 'Соединение завершено. Можно войти снова.');
      }
    });
    room.onError((_code, message) => {
      if (active() && this.host.current().state !== 'reconnecting')
        this.host.notice(readableError(message));
    });
  }

  save(actionId: number): void {
    const { room, info, accountId } = this.host.current();
    if (room)
      writeStored({ token: room.reconnectionToken, epoch: info.worldEpoch, actionId, accountId });
  }

  async leave(message?: string): Promise<void> {
    const { room } = this.host.current();
    this.host.cleanup();
    writeStored();
    const signal = this.signal;
    if (room) await room.leave();
    if (signal.aborted) return;
    this.host.setState('ready');
    if (message) this.host.notice(message);
  }

  beginRecovery(): void {
    if (this.recovery) return;
    const previousEpoch = this.host.current().info.worldEpoch;
    const controller = new AbortController();
    this.recovery = controller;
    const signal = AbortSignal.any([this.signal, controller.signal]);
    let timer: ReturnType<typeof setTimeout>;
    const deadline = setTimeout(() => {
      if (this.host.current().state === 'reconnecting')
        void this.leave('Время восстановления истекло. Войдите снова.');
    }, 30_000);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(deadline);
        clearTimeout(timer);
      },
      { once: true },
    );
    const probe = async (): Promise<void> => {
      let info: WorldInfo | undefined;
      try {
        const response = await fetch('/api/world', {
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
        });
        if (response.ok) info = await response.json();
      } catch {
        // The server may still be starting, or the network may remain offline.
      }
      if (signal.aborted || this.host.current().state !== 'reconnecting') return;
      if (typeof info?.worldEpoch === 'string' && info.worldEpoch !== previousEpoch) {
        this.host.acceptRestartInfo(info);
        await this.leave(
          compatibleWorld(info)
            ? 'Мир был перезапущен. Войдите снова; предметы сохранены.'
            : 'Мир был перезапущен с новой версией. Перезагрузите страницу.',
        );
      } else {
        timer = setTimeout(() => void probe(), 1000);
      }
    };
    void probe();
  }

  private stopRecovery(): void {
    this.recovery?.abort();
    this.recovery = undefined;
  }
}
