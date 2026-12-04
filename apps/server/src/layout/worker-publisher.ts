import {
  canonicalJson,
  changedWorldPublicationCells,
  type WorldLayoutSnapshot,
} from '@su/contracts';
import { writeStagedPublication } from '@su/world-release';
import { worldCompatibility } from '../items/store.js';
import { readCachedPublication } from './cached-publication.js';
import {
  applyPreparedLayoutDelta,
  createReleaseLayoutPublisher,
  layoutHash,
  readAuthoringRelease,
  type AuthoringRelease,
  type PublishedLayout,
  type StaticLayoutGeometryDelta,
} from './release.js';
import { expectedStaticChange, staticChangeIds } from './static-change.js';
import type { PreparationJob, WorkerPreparedLayout, WorkerProfile } from './preparation-types.js';

type DiskLayout = NonNullable<Awaited<ReturnType<typeof readCachedPublication>>> & {
  snapshot: WorldLayoutSnapshot;
};
type Base = PublishedLayout | DiskLayout;

function unexpectedChange(): never {
  const error = new Error('Unexpected live static publication change');
  error.name = 'UnexpectedStaticChange';
  throw error;
}

function geometryDelta(
  release: AuthoringRelease,
  candidate: PublishedLayout,
  ids: Set<string>,
): StaticLayoutGeometryDelta {
  const buildings = candidate.world.buildings.filter((i) => ids.has(i.entityId));
  return {
    removedIds: [...ids],
    buildings,
    assets: Object.fromEntries(
      buildings
        .filter((i) => !release.definition.buildingAssets[i.assetId])
        .map((i) => [i.assetId, candidate.world.buildingAssets[i.assetId]]),
    ),
  };
}

/** A job identifies the SQL-committed base. The last successful worker reply may still be uncommitted. */
export class LayoutWorker {
  private release?: AuthoringRelease;
  private publish?: ReturnType<typeof createReleaseLayoutPublisher>;
  private reference?: ReturnType<typeof createReleaseLayoutPublisher>;
  private committed?: Base;
  private candidate?: PublishedLayout;

  async prepare(job: PreparationJob): Promise<WorkerPreparedLayout> {
    const started = performance.now();
    const stages: WorkerProfile['stages'] = {
      baseMs: 0,
      validateMs: 0,
      assetsMs: 0,
      supportsMs: 0,
      cellsMs: 0,
      packsMs: 0,
      graphicsMs: 0,
      manifestMs: 0,
      verifyMs: 0,
      writeMs: 0,
      linkMs: 0,
    };
    let last = started;
    const checkpoint = (stage: keyof typeof stages) => {
      const now = performance.now();
      stages[stage] += now - last;
      last = now;
    };
    const release = (this.release ??= await readAuthoringRelease(job.releaseDirectory));
    if (
      release.directory !== job.releaseDirectory ||
      release.metadata.assetReleaseVersion !== job.assetReleaseVersion
    )
      throw new Error('Preparation worker asset release changed');
    const change = job.change;
    let before: Base | undefined;
    let linkBase = job.baseDirectory;
    let mode: WorkerProfile['mode'] = 'full';
    let fallbackReason: string | null = null;
    if (change) {
      const mapVersion = job.beforeMapVersion ?? change.beforeManifest.mapVersion;
      if (mapVersion !== change.beforeManifest.mapVersion) unexpectedChange();
      const hash = layoutHash(change.beforeSnapshot);
      before = [this.candidate, this.committed].find(
        (b) =>
          b?.publication.manifest.mapVersion === mapVersion &&
          b.hash === hash &&
          b.snapshot.revision === change.beforeSnapshot.revision,
      );
      if (before) mode = 'incremental';
      else {
        fallbackReason = this.publish ? 'base-miss' : 'cold-start';
        try {
          const cached = await readCachedPublication(
            release,
            change.beforeSnapshot,
            change.beforeManifest,
          );
          if (cached) before = { ...cached, snapshot: change.beforeSnapshot };
        } catch (error) {
          // Reconstruct from the validated snapshot and authored inputs. A known-bad
          // cached directory cannot provide links, even for apparently equal hashes.
          linkBase = undefined;
          fallbackReason =
            'invalid-base: ' + (error instanceof Error ? error.message : String(error));
        }
      }
    }
    const graphics = before?.publication.manifest.graphics;
    const publish = (this.publish ??= createReleaseLayoutPublisher(
      release,
      graphics && before ? { graphics, payloads: before.publication.payloads } : undefined,
    ));
    if (change && (!before || (mode === 'incremental' && !('state' in before))))
      before = await publish(change.beforeSnapshot);
    if (change && before?.publication.manifest.mapVersion !== change.beforeManifest.mapVersion)
      unexpectedChange();
    // A remove often returns to the preceding visible layout. It can supply verified
    // publication bytes, but it never determines which snapshot is committed.
    const reuse = [this.committed, this.candidate].find(
      (entry): entry is PublishedLayout => !!entry && entry !== before && 'state' in entry,
    );
    this.committed = before;
    this.candidate = undefined;
    checkpoint('baseMs');
    const verify = process.env.SU_LAYOUT_VERIFY_FULL === '1';
    const ids = change && staticChangeIds(release, change.owner);
    const build = async (incremental: boolean) => {
      const next = await publish(
        job.snapshot,
        checkpoint,
        incremental && before && 'state' in before && change && ids
          ? { base: before, owner: change.owner, ids, reuse }
          : undefined,
      );
      checkpoint('manifestMs');
      let delta: StaticLayoutGeometryDelta | undefined;
      if (change && before && ids) {
        if (
          !expectedStaticChange(
            release,
            { definition: before.world, manifest: change.beforeManifest },
            next,
            change.owner,
          )
        )
          unexpectedChange();
        delta = geometryDelta(release, next, ids);
        if (
          (!incremental || verify) &&
          canonicalJson(applyPreparedLayoutDelta(release, job.snapshot, before.world, delta)) !==
            canonicalJson(next.world)
        )
          throw new Error('Prepared layout delta differs from the validated publication');
      }
      checkpoint('verifyMs');
      const compatibilityHash = worldCompatibility(next.world);
      checkpoint('manifestMs');
      const changedCellIds = change
        ? changedWorldPublicationCells(change.beforeManifest, next.publication.manifest)
        : [];
      if (incremental && verify) {
        const reference = await (this.reference ??= createReleaseLayoutPublisher(release))(
          job.snapshot,
        );
        if (
          canonicalJson(reference.publication.manifest) !==
            canonicalJson(next.publication.manifest) ||
          reference.hash !== next.hash ||
          worldCompatibility(reference.world) !== compatibilityHash ||
          canonicalJson(geometryDelta(release, reference, ids!)) !== canonicalJson(delta) ||
          canonicalJson(
            changedWorldPublicationCells(change!.beforeManifest, reference.publication.manifest),
          ) !== canonicalJson(changedCellIds)
        )
          throw new Error('Incremental publication differs from the full reference');
      }
      checkpoint('verifyMs');
      return { next, delta, compatibilityHash, changedCellIds };
    };
    let result: Awaited<ReturnType<typeof build>>;
    if (mode === 'incremental') {
      try {
        result = await build(true);
      } catch (error) {
        checkpoint('verifyMs');
        fallbackReason = error instanceof Error ? error.message : String(error);
        mode = 'full';
        result = await build(false);
      }
    } else result = await build(false);
    const built = last;
    const { next, delta, compatibilityHash, changedCellIds } = result;
    const write = await writeStagedPublication(
      next.publication,
      job.stagingDirectory,
      8,
      linkBase && before
        ? { directory: linkBase, files: before.publication.manifest.files }
        : undefined,
      verify,
    );
    const writeMs = performance.now() - built;
    stages.linkMs = write.linkMs;
    stages.writeMs = writeMs - write.linkMs;
    this.candidate = next;
    return {
      id: job.id,
      operationId: job.operationId,
      worldEpoch: job.worldEpoch,
      assetReleaseVersion: job.assetReleaseVersion,
      manifest: next.publication.manifest,
      layoutHash: next.hash,
      compatibilityHash,
      geometryDelta: delta,
      changedCellIds,
      stagingDirectory: job.stagingDirectory,
      buildMs: built - started,
      writeMs,
      completedAt: performance.timeOrigin + performance.now(),
      mode,
      fallbackReason,
      stages,
      writtenFiles: write.writtenFiles,
      writtenBytes: write.writtenBytes,
      linkedFiles: write.linkedFiles,
      linkedBytes: write.linkedBytes,
      fileCount: write.writtenFiles + write.linkedFiles,
      bytes: write.writtenBytes + write.linkedBytes,
    };
  }
}
