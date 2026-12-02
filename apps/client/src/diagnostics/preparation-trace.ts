export const PREPARATION_TIERS = ['gate', 'required', 'cover', 'visible', 'periphery'] as const;
export type PreparationTier = (typeof PREPARATION_TIERS)[number];
export const tierCounts = () => ({ gate: 0, required: 0, cover: 0, visible: 0, periphery: 0 });
export type TierCounts = ReturnType<typeof tierCounts>;

const phaseTotals = () => ({
  httpWaitMs: 0,
  httpMs: 0,
  verifyMs: 0,
  decodeMs: 0,
  compileMs: 0,
  warmMs: 0,
  sharedWaitMs: 0,
});
export type PreparationPhase = keyof ReturnType<typeof phaseTotals>;

/** Wall time for one preparation, even when several downloads and workers overlap.
 * Each interval is split among its distinct active phases. Concurrent calls within
 * a phase count once. Unattributed time includes orchestration and JSON/physics work.
 */
export class PreparationTrace {
  private readonly totals = phaseTotals();
  private readonly active = new Map<PreparationPhase, number>();
  private at: number;
  private finished = false;

  constructor(private readonly clock: () => number) {
    this.at = clock();
  }

  private advance(now: number) {
    if (this.active.size) {
      const share = (now - this.at) / this.active.size;
      for (const phase of this.active.keys()) this.totals[phase] += share;
    }
    this.at = now;
  }

  begin(phase: PreparationPhase): (() => void) | undefined {
    if (this.finished) return;
    this.advance(this.clock());
    this.active.set(phase, (this.active.get(phase) ?? 0) + 1);
    return () => {
      if (this.finished) return;
      this.advance(this.clock());
      const remaining = this.active.get(phase)! - 1;
      if (remaining) this.active.set(phase, remaining);
      else this.active.delete(phase);
    };
  }

  finish(at: number) {
    this.advance(at);
    this.finished = true;
    this.active.clear();
    // Rounding exported fields individually must not inflate their sum.
    for (const phase of Object.keys(this.totals) as PreparationPhase[])
      this.totals[phase] = Math.floor(this.totals[phase] * 1000) / 1000;
    return this.totals;
  }
}

export type PreparationObservation = { tier: PreparationTier; trace?: PreparationTrace };
export type PreparationRequest = {
  requestedAt: number;
  startedAt: number;
  tier: PreparationTier;
  publication?: boolean;
};
export type PreparationAbortReason =
  | 'unwanted'
  | 'level-changed'
  | 'slot-preempted'
  | 'physics-promotion'
  | 'publication'
  | 'publication-cancelled'
  | 'publication-failed'
  | 'disposed';
export type PreparationBlocker = { id: string; stage: string; requestedAt?: number };

const cancellations = new WeakMap<AbortSignal, { reason: PreparationAbortReason; at: number }>();

export function abortPreparation(
  controller: AbortController | undefined,
  reason: PreparationAbortReason,
  clock: () => number,
) {
  if (!controller || controller.signal.aborted) return;
  cancellations.set(controller.signal, { reason, at: clock() });
  controller.abort();
}

export function cancellationFields(startedAt: number, endedAt: number, signals: AbortSignal[]) {
  let first: { reason: PreparationAbortReason; at: number } | undefined;
  for (const signal of signals) {
    const cancellation = cancellations.get(signal);
    if (cancellation && (!first || cancellation.at < first.at)) first = cancellation;
  }
  return first || signals.some((signal) => signal.aborted)
    ? {
        abortReason: first?.reason ?? 'cancelled',
        wastedMs: Math.max(0, Math.min(endedAt, first?.at ?? endedAt) - startedAt),
      }
    : undefined;
}
