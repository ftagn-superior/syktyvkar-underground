import assert from 'node:assert/strict';
import type { LayoutEditTrace } from '../../apps/client/src/diagnostics/layout-profile.js';

/** Chromium may report a negative body size on a cached response. */
export function encodedResponseBytes(reported: number, contentLength: number) {
  return reported > 0 ? reported : contentLength;
}

export function percentile(values: number[], p: number) {
  assert.ok(values.length && values.every(Number.isFinite), 'Expected finite samples');
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

export function summarize(rows: Record<string, number | null>[]) {
  return Object.fromEntries(
    Object.keys(rows[0]).map((key) => {
      const values = rows.map((row) => row[key]).filter((v): v is number => v !== null);
      if (!values.length) return [key, { samples: 0, p50: null, p90: null, max: null }];
      return [
        key,
        {
          samples: values.length,
          p50: percentile(values, 0.5),
          p90: percentile(values, 0.9),
          max: Math.max(...values),
          ...(key === 'server.pauseMs' ? { p95: percentile(values, 0.95) } : {}),
        },
      ];
    }),
  );
}

function frameWindow(frames: number[], start: number, end: number, measured: boolean) {
  const complete = frames[0] <= start && frames.at(-1)! >= end;
  assert.ok(complete || !measured, 'Rendered frame history must cover both equal-length windows');
  const durations: number[] = [];
  const longFrames = [];
  for (let i = 1; i < frames.length; i++) {
    if (frames[i] <= start || frames[i] > end) continue;
    const ms = frames[i] - frames[i - 1];
    durations.push(ms);
    if (ms > 50) longFrames.push({ at: frames[i], ms });
  }
  return {
    start,
    end,
    complete,
    frameCount: durations.length,
    longFrames,
    p95Ms: durations.length ? percentile(durations, 0.95) : null,
    p99Ms: durations.length ? percentile(durations, 0.99) : null,
  };
}

export function browserMetrics(
  trace: LayoutEditTrace,
  frames: number[],
  sentAt: number,
  confirmedAt: number,
  role: string,
  place: boolean,
  measured: boolean,
) {
  const { receivedAt, swappedAt, firstFrameAt, readyAt, controlsAt } = trace;
  assert.ok(
    receivedAt &&
      swappedAt &&
      firstFrameAt &&
      readyAt &&
      receivedAt <= swappedAt &&
      swappedAt <= firstFrameAt &&
      swappedAt <= readyAt,
  );
  const end = readyAt + 1000;
  const operation = frameWindow(frames, sentAt, end, measured);
  const control = frameWindow(frames, sentAt - (end - sentAt), sentAt, measured);
  const values: Record<string, number | null> = {
    updateToFirstFrameMs: firstFrameAt - receivedAt,
    confirmToFirstFrameMs: firstFrameAt - confirmedAt,
    updateToReadyMs: readyAt - receivedAt,
    confirmToReadyMs: readyAt - confirmedAt,
    swapToFirstFrameMs: firstFrameAt - swappedAt,
    manifestMs: trace.manifestMs!,
    rootFetchMs: trace.rootFetchMs ?? null,
    rootVerifyMs: trace.rootVerifyMs ?? null,
    partsFetchMs: trace.partsFetchMs ?? null,
    partsVerifyMs: trace.partsVerifyMs ?? null,
    assembleMs: trace.assembleMs ?? null,
    diffMs: trace.diffMs ?? null,
    partsFetched: trace.partsFetched ?? null,
    partsReused: trace.partsReused ?? null,

    fullManifestChecks: trace.fullManifestChecks ?? null,
    publicationOverheadMs: trace.publicationOverheadMs ?? null,
    updateToManifestStartMs: trace.updateToManifestStartMs ?? null,
    manifestResponseMs: trace.manifestResponseMs ?? null,
    manifestBodyReadMs: trace.manifestBodyReadMs ?? null,
    manifestJsonParseMs: trace.manifestJsonParseMs ?? null,
    manifestValidateMs: trace.manifestValidateMs ?? null,
    manifestSha256Ms: trace.manifestSha256Ms ?? null,
    manifestShaCanonicalMs: trace.manifestShaCanonicalMs ?? null,
    manifestShaDigestMs: trace.manifestShaDigestMs ?? null,
    manifestTransferBytes: trace.manifestTransferBytes ?? null,
    manifestEncodedBytes: trace.manifestEncodedBytes ?? null,
    manifestDecodedBytes: trace.manifestDecodedBytes ?? null,
    manifestContentLengthBytes: trace.manifestContentLengthBytes ?? null,
    headerMs: trace.headerMs!,
    baseIdentityCheckMs: trace.baseIdentityCheckMs ?? null,
    changedCellsDescribeMs: trace.changedCellsDescribeMs ?? null,
    describeLiveChangeMs: trace.describeLiveChangeMs ?? null,
    snapshotWaitMs: trace.snapshotWaitMs!,
    transitionBaseIdentityMs: trace.transitionBaseIdentityMs ?? null,
    changedCellsTransitionMs: trace.changedCellsTransitionMs ?? null,
    transitionSetupMs: trace.transitionSetupMs ?? null,
    changedCellsMs: trace.changedCellsMs ?? null,
    cellsMs: trace.cellsMs!,
    groupsWaitMs: trace.groupsWaitMs!,
    groupsMs: trace.groupsMs!,
    adoptWaitMs: trace.adoptWaitMs!,
    swapMs: trace.swapMs!,
    ...(place
      ? { estimatedConfirmToFullyVisibleMs: firstFrameAt - confirmedAt + trace.appearMs! }
      : {}),
    ...(role === 'author'
      ? {
          confirmToSendMs: sentAt - confirmedAt,
          confirmToControlsMs: controlsAt! - confirmedAt,
          updateToControlsMs: controlsAt! - receivedAt,
          confirmToResultMs: trace.resultAt! - confirmedAt,
        }
      : {}),
    longFrames: operation.longFrames.length,
    frameP95Ms: operation.p95Ms,
    frameP99Ms: operation.p99Ms,
    controlLongFrames: control.longFrames.length,
    controlFrameP95Ms: control.p95Ms,
    controlFrameP99Ms: control.p99Ms,
  };
  assert.ok(
    Object.values(values).every((v) => v === null || (Number.isFinite(v) && v >= 0)),
    `Incomplete or unordered ${role} trace: ${JSON.stringify(trace)}`,
  );
  return { trace, windows: { operation, control }, values };
}
