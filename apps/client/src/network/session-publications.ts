import type { Room } from '@colyseus/sdk';
import {
  canonicalJson,
  changedWorldPublicationCells,
  worldPublicationBaseIdentity,
  worldManifestCheckCount,
  type LayoutChanged,
  type WorldHeader,
  type WorldInfo,
  type WorldManifest,
  type WorldPublicationInfo,
} from '@su/contracts';
import type { WorldState } from '@su/protocol';
import type { LayoutProfile } from '../diagnostics/layout-profile';
import type { CellStreamer } from '../streaming/cells';
import type { VerifiedByteCache } from '../streaming/resources';
import type { ConnectionState } from './session-connection';
import { loadWorldPublication, WorldVersionMismatch } from './world-publication';

type PublicationInfo = WorldInfo | WorldPublicationInfo;
export type LoadedPublication = Awaited<ReturnType<typeof loadWorldPublication>>;

interface PublicationHost {
  profile?(): LayoutProfile | undefined;
  current(): {
    info: WorldInfo;
    state: ConnectionState;
    definition: WorldHeader;
    manifest: WorldManifest;
    room?: Room<WorldState>;
    liveStreamer?: CellStreamer;
  };
  discover(signal: AbortSignal): Promise<WorldInfo>;
  canApplyInfo(info: WorldInfo): boolean;
  assertCompatible(info: WorldInfo): void;
  versionMismatch(): never;
  setState(state: ConnectionState): void;
  applyInfo(info: WorldInfo): void;
  install(
    publication: LoadedPublication,
    info: PublicationInfo,
    kind: 'initial' | 'full' | 'live',
  ): void;
  beginFullChange(playing: boolean): void;
  preparePhysics(signal: AbortSignal): Promise<void>;
  describeLiveChange(changed: readonly string[], verified: boolean): void;
  liveChangeFailed(streamer: CellStreamer): void;
  finishChange(info: PublicationInfo, full: boolean, started: number): void;
  acknowledge(): void;
}

/** Owns the current resource request and coordinates layout replacement with room snapshots. */
export class SessionPublications {
  private context = new AbortController();
  private pending?: { target: string; task: Promise<void> };
  private snapshotWait?: { revision: number; resolve: () => void };

  constructor(
    private readonly host: PublicationHost,
    private readonly cache: VerifiedByteCache,
  ) {}

  get signal() {
    return this.context.signal;
  }
  get target() {
    return this.pending?.target;
  }
  get task() {
    return this.pending?.task;
  }
  get switching() {
    return this.pending !== undefined;
  }
  reset(): void {
    this.context.abort();
    this.context = new AbortController();
    this.pending = undefined;
  }
  async load(): Promise<void> {
    const signal = this.signal;
    this.host.setState('loading');
    try {
      const info = await this.host.discover(signal);
      signal.throwIfAborted();
      this.host.assertCompatible(info);
      const publication = await loadWorldPublication(info, this.cache, signal);
      if (signal.aborted) {
        publication.resources.dispose();
        return;
      }
      this.host.install(publication, info, 'initial');
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof WorldVersionMismatch) this.host.versionMismatch();
      throw error;
    }
  }
  async refresh(callerSignal?: AbortSignal): Promise<void> {
    if (
      ['connecting', 'reconnecting'].includes(this.host.current().state) ||
      this.switching ||
      document.hidden
    )
      return;
    const contextSignal = this.signal;
    const signal = callerSignal ? AbortSignal.any([contextSignal, callerSignal]) : contextSignal;
    let info: WorldInfo;
    try {
      info = await this.host.discover(signal);
      signal.throwIfAborted();
    } catch (error) {
      callerSignal?.throwIfAborted();
      if (contextSignal.aborted) return;
      throw error;
    }
    if (!this.host.canApplyInfo(info)) return;
    this.host.assertCompatible(info);
    if (info.mapVersion !== this.host.current().info.mapVersion) await this.change(info);
    else this.host.applyInfo(info);
  }
  change(info: PublicationInfo, change?: LayoutChanged): Promise<void> {
    const { info: current, room, liveStreamer } = this.host.current();
    const sameRelease =
      info.worldEpoch === current.worldEpoch &&
      info.assetReleaseVersion === current.assetReleaseVersion;
    if (sameRelease && info.layoutRevision < current.layoutRevision) return Promise.resolve();
    if (this.pending?.target === info.mapVersion) return this.pending.task;
    if (current.mapVersion === info.mapVersion && !this.switching) return Promise.resolve();
    if (
      change &&
      room &&
      liveStreamer &&
      sameRelease &&
      change.previousMapVersion === current.mapVersion &&
      change.previousLayoutRevision === current.layoutRevision
    )
      return this.startChange(info, (signal) =>
        this.changeLive(change, room, liveStreamer, signal),
      );
    return this.startFullChange(info);
  }
  private startFullChange(info: PublicationInfo): Promise<void> {
    return this.startChange(info, (signal) => this.changeFull(info, signal));
  }
  private startChange(
    info: PublicationInfo,
    change: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    this.reset();
    const signal = this.signal;
    const task = Promise.resolve()
      .then(() => {
        if (!signal.aborted) return change(signal);
      })
      .finally(() => {
        if (!signal.aborted) this.pending = undefined;
      })
      .then(() => {
        if (!signal.aborted) this.host.acknowledge();
      });
    this.pending = { target: info.mapVersion, task };
    return task;
  }
  private async changeFull(info: PublicationInfo, signal: AbortSignal): Promise<void> {
    const started = performance.now();
    const playing = !!this.host.current().room;
    this.host.beginFullChange(playing);
    try {
      const publication = await loadWorldPublication(info, this.cache, signal);
      if (signal.aborted) {
        publication.resources.dispose();
        return;
      }
      this.host.install(publication, info, 'full');
      if (playing) await this.host.preparePhysics(signal);
      signal.throwIfAborted();
      this.host.finishChange(info, true, started);
      if (!playing) this.host.setState('ready');
    } catch (error) {
      if (signal.aborted) return;
      if (!playing) this.host.setState('ready');
      if (error instanceof WorldVersionMismatch) this.host.versionMismatch();
      throw error;
    }
  }
  private async changeLive(
    change: LayoutChanged,
    room: Room<WorldState>,
    streamer: CellStreamer,
    signal: AbortSignal,
  ): Promise<void> {
    const info = change.publication;
    const started = performance.now();
    this.host.describeLiveChange(change.changedCellIds, false);
    let publication: LoadedPublication | undefined;
    try {
      const profile = this.host.profile?.();
      const trace = profile?.current(info, change.operationId);
      const checks = worldManifestCheckCount();
      const manifestStarted = trace ? performance.now() : 0;
      if (trace && trace.receivedAt !== undefined) {
        trace.updateToManifestStartMs = performance.timeOrigin + manifestStarted - trace.receivedAt;
      }
      const loaded = await loadWorldPublication(
        info,
        this.cache,
        signal,
        trace
          ? (details) => {
              trace.manifestMs = performance.now() - manifestStarted;
              Object.assign(trace, details);
            }
          : undefined,
      );
      if (trace) trace.headerMs = performance.now() - manifestStarted - trace.manifestMs!;
      publication = loaded;
      signal.throwIfAborted();
      const current = this.host.current();
      const baseStarted = trace ? performance.now() : 0;
      const incompatible =
        canonicalJson(publication.definition) !== canonicalJson(current.definition) ||
        canonicalJson(worldPublicationBaseIdentity(publication.manifest)) !==
          canonicalJson(worldPublicationBaseIdentity(current.manifest));
      const baseDone = trace ? performance.now() : 0;
      if (incompatible) return this.startFullChange(info);
      const changedCells = changedWorldPublicationCells(current.manifest, publication.manifest);
      const changedDone = trace ? performance.now() : 0;
      this.host.describeLiveChange(changedCells, true);
      const describeDone = trace ? performance.now() : 0;
      if (trace) {
        trace.baseIdentityCheckMs = baseDone - baseStarted;
        trace.changedCellsDescribeMs = changedDone - baseDone;
        trace.describeLiveChangeMs = describeDone - changedDone;
      }
      if (trace) trace.snapshotWaitMs = 0;
      if (room.state.layoutRevision < info.layoutRevision) {
        const waiting = trace ? performance.now() : 0;
        await this.waitForSnapshot(info.layoutRevision, signal);
        if (trace) trace.snapshotWaitMs = performance.now() - waiting;
      }
      signal.throwIfAborted();
      const { manifest, resources } = publication;
      const cancel = () => streamer.cancelTransition(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await streamer.transition(
          manifest,
          resources,
          () => {
            this.host.install(loaded, info, 'live');
            this.host.finishChange(info, false, started);
            if (trace) {
              trace.fullManifestChecks = worldManifestCheckCount() - checks;
              profile!.swapped(trace);
            }
          },
          trace,
        );
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (streamer.failed) this.host.liveChangeFailed(streamer);
      throw error;
    } finally {
      if (publication && streamer.resources !== publication.resources)
        publication.resources.dispose();
    }
  }
  receiveSnapshot(revision: number): void {
    if (this.snapshotWait && revision >= this.snapshotWait.revision) this.snapshotWait.resolve();
  }
  private waitForSnapshot(revision: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.snapshotWait = undefined;
        reject(signal.reason);
      };
      this.snapshotWait = {
        revision,
        resolve: () => {
          signal.removeEventListener('abort', abort);
          this.snapshotWait = undefined;
          resolve();
        },
      };
      signal.addEventListener('abort', abort, { once: true });
    });
  }
}
