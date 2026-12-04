import type {
  LayoutChanged,
  PlaceStaticRequest,
  RemoveStaticRequest,
  RemoveStaticResult,
  WorldPublicationInfo,
} from '@su/contracts';
import { Ring } from './session-history';

export type TransitionTimings = {
  updateToManifestStartMs?: number;
  fullManifestChecks?: number;
  publicationOverheadMs?: number;
  rootFetchMs?: number;
  rootVerifyMs?: number;
  partsFetchMs?: number;
  partsVerifyMs?: number;
  assembleMs?: number;
  diffMs?: number;
  partsFetched?: number;
  partsReused?: number;
  manifestMs?: number;
  manifestResponseMs?: number;
  manifestBodyReadMs?: number;
  manifestJsonParseMs?: number;
  manifestValidateMs?: number;
  manifestSha256Ms?: number;
  manifestShaCanonicalMs?: number;
  manifestShaDigestMs?: number;
  manifestTransferBytes?: number;
  manifestEncodedBytes?: number;
  manifestDecodedBytes?: number;
  manifestContentLengthBytes?: number;
  manifestContentEncoding?: string;
  headerMs?: number;
  baseIdentityCheckMs?: number;
  changedCellsDescribeMs?: number;
  describeLiveChangeMs?: number;
  snapshotWaitMs?: number;
  transitionBaseIdentityMs?: number;
  changedCellsTransitionMs?: number;
  transitionSetupMs?: number;
  changedCellsMs?: number;
  cellsMs?: number;
  groupsWaitMs?: number;
  groupsMs?: number;
  adoptWaitMs?: number;
  swapMs?: number;
};
export interface LayoutEditTrace extends TransitionTimings {
  operationId: string;
  revision: number;
  worldEpoch: string;
  confirmedAt?: number;
  sentAt?: number;
  receivedAt?: number;
  swappedAt?: number;
  firstFrameAt?: number;
  readyAt?: number;
  resultAt?: number;
  controlsAt?: number;
  appearMs?: number;
  firstFrameTargetVisible?: boolean;
  request?: PlaceStaticRequest | RemoveStaticRequest;
  result?: RemoveStaticResult;
}
// UTC-aligned monotonic clocks allow a local browser's frame window to start at the author's send.
export const profileNow = () => performance.timeOrigin + performance.now();

/** Enabled only by the live-layout profiler. Replays keep their first timestamps. */
export class LayoutProfile {
  readonly edits = new Ring<LayoutEditTrace>(64);
  lastFrameAt = 0;
  readonly frames = new Ring<number>(16_384);
  inspectFrame?: (trace: LayoutEditTrace) => boolean | undefined;
  private confirmedAt?: number;
  private submitted?: LayoutEditTrace;
  private update?: LayoutEditTrace;
  private pendingFrame?: LayoutEditTrace;

  confirm() {
    this.confirmedAt = profileNow();
  }
  sent(request: PlaceStaticRequest | RemoveStaticRequest) {
    this.submitted = {
      operationId: request.operationId,
      worldEpoch: request.worldEpoch,
      revision: request.expectedLayoutRevision + 1,
      request,
      confirmedAt: this.confirmedAt,
      sentAt: profileNow(),
    };
    this.confirmedAt = undefined;
    this.edits.push(this.submitted);
  }
  reset() {
    this.confirmedAt = undefined;
    this.submitted = this.update = this.pendingFrame = undefined;
    this.inspectFrame = undefined;
  }
  received(change: LayoutChanged) {
    const { worldEpoch, layoutRevision: revision } = change.publication;
    if (change.operationId === 'reconnect') return;
    if (this.update?.operationId === change.operationId && this.current(change.publication)) return;
    this.update =
      this.submitted?.operationId === change.operationId &&
      this.submitted.worldEpoch === worldEpoch &&
      this.submitted.revision === revision
        ? this.submitted
        : { operationId: change.operationId, revision, worldEpoch };
    this.update.receivedAt = profileNow();
    if (this.update !== this.submitted) this.edits.push(this.update);
  }
  current(info: Pick<WorldPublicationInfo, 'worldEpoch' | 'layoutRevision'>, operationId?: string) {
    if (
      this.update?.worldEpoch === info.worldEpoch &&
      this.update.revision === info.layoutRevision &&
      (operationId === undefined || this.update.operationId === operationId)
    )
      return this.update;
  }
  swapped(trace: LayoutEditTrace) {
    trace.swappedAt = profileNow();
    this.pendingFrame = trace;
  }
  afterRender(appearMs: number) {
    const now = profileNow();
    this.lastFrameAt = now;
    this.frames.push(now);
    if (this.pendingFrame) {
      this.pendingFrame.firstFrameAt = now;
      this.pendingFrame.appearMs = appearMs;
      this.pendingFrame.firstFrameTargetVisible = this.inspectFrame?.(this.pendingFrame);
      this.inspectFrame = undefined;
      this.pendingFrame = undefined;
    }
  }
  result(result: RemoveStaticResult) {
    const trace = this.submitted;
    if (trace?.operationId !== result.operationId) return;
    trace.resultAt = profileNow();
    trace.result = result;
  }
}
