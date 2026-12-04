import type { StaticObjectInstance, WorldLayoutSnapshot, WorldManifest } from '@su/contracts';

import type { PublicationStage } from '@su/world-release';
import type { StaticLayoutGeometryDelta } from './release.js';
export interface StaticPreparationContext {
  baseDirectory?: string;
  beforeSnapshot: WorldLayoutSnapshot;
  beforeManifest: WorldManifest;
  owner: StaticObjectInstance;
}
export interface PreparationJob {
  id: string;
  operationId: string;
  worldEpoch: string;
  releaseDirectory: string;
  assetReleaseVersion: string;
  snapshot: WorldLayoutSnapshot;
  stagingDirectory: string;
  change?: StaticPreparationContext;
  baseDirectory?: string;
  beforeMapVersion?: string;
}
export interface WorkerProfile {
  mode: 'full' | 'incremental';
  fallbackReason: string | null;
  stages: Record<
    PublicationStage | 'baseMs' | 'supportsMs' | 'verifyMs' | 'writeMs' | 'linkMs',
    number
  >;
  writtenFiles: number;
  writtenBytes: number;
  linkedFiles: number;
  linkedBytes: number;
}
export interface WorkerPreparedLayout extends WorkerProfile {
  id: string;
  operationId: string;
  worldEpoch: string;
  assetReleaseVersion: string;
  manifest: WorldManifest;
  layoutHash: string;
  compatibilityHash: string;
  geometryDelta?: StaticLayoutGeometryDelta;
  changedCellIds: string[];
  stagingDirectory: string;
  buildMs: number;
  writeMs: number;
  completedAt: number;
  fileCount: number;
  bytes: number;
}
export interface PreparedLayout extends WorkerPreparedLayout {
  /** Main-thread timestamp immediately after the job was posted to the worker. */
  dispatchedAt: number;
  /** Main-thread message arrival, excluding probe, adoption and directory cleanup. */
  workerReturnMs: number;
}
export type PreparationReply =
  | { ok: true; value: WorkerPreparedLayout }
  | {
      ok: false;
      id: string;
      code: 'CONTENT_LIMIT' | 'STORAGE_UNAVAILABLE' | 'COMMAND_DISABLED';
      message: string;
    };
