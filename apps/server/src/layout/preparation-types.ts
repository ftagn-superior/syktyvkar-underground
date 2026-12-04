import type {
  StaticObjectInstance,
  WorldLayoutSnapshot,
  WorldPublicationRoot,
  WorldCatalogPart,
  ChangedPart,
} from '@su/contracts';
import type { PublicationStage, Variant } from '@su/world-release';
import type { StaticLayoutGeometryDelta } from './release.js';
export interface StaticPreparationContext {
  beforeSnapshot: WorldLayoutSnapshot;
  beforeMapVersion: string;
  owner: StaticObjectInstance;
}
export interface PreparationJob {
  id: string;
  operationId: string;
  worldEpoch: string;
  releaseDirectory: string;
  assetReleaseVersion: string;
  snapshot: WorldLayoutSnapshot;
  persist?: boolean;
  change?: StaticPreparationContext;
}
export interface WorkerProfile {
  mode: 'full' | 'incremental';
  fallbackReason: string | null;
  stages: Record<
    | PublicationStage
    | 'baseMs'
    | 'supportsMs'
    | 'verifyMs'
    | 'partitionMs'
    | 'storeMs'
    | 'compressMs',
    number
  >;
  writtenObjects: number;
  writtenBytes: number;
  reusedObjects: number;
  rootBytes: { raw: number; br: number; gzip: number };
  partBytes: { raw: number; br: number; gzip: number };
}
export interface WorkerPreparedLayout extends WorkerProfile {
  id: string;
  operationId: string;
  worldEpoch: string;
  assetReleaseVersion: string;
  rootSha: string;
  root: WorldPublicationRoot;
  catalog?: WorldCatalogPart;
  changedParts: ChangedPart[];
  addedObjects: string[];
  releasedObjects: string[];
  variants: Variant[];
  layoutHash: string;
  compatibilityHash: string;
  geometryDelta?: StaticLayoutGeometryDelta;
  changedCellIds: string[];
  buildMs: number;
  completedAt: number;
}
export interface PreparedLayout extends WorkerPreparedLayout {
  dispatchedAt: number;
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
