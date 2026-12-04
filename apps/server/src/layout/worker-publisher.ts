import { resolve } from 'node:path';
import {
  canonicalJson,
  changedWorldPublicationCells,
  checkLivePublicationDelta,
  validateGraphicsCoverage,
  type AssembledPublication,
  type WorldDefinition,
} from '@su/contracts';
import {
  ContentStore,
  partitionPublication,
  persistPublication,
  type Partition,
} from '@su/world-release';
import { worldCompatibility } from '../items/store.js';
import { readStoredPublication } from './stored-publication.js';
import {
  applyPreparedLayoutDelta,
  createReleaseLayoutPublisher,
  layoutHash,
  readAuthoringRelease,
  type AuthoringRelease,
  type PublishedLayout,
  type StaticLayoutGeometryDelta,
} from './release.js';
import {
  expectedStaticChange,
  expectedStaticWorldChange,
  staticChangeIds,
} from './static-change.js';
import type { PreparationJob, WorkerPreparedLayout, WorkerProfile } from './preparation-types.js';

function unexpected(): never {
  const e = new Error('Unexpected live static publication change');
  e.name = 'UnexpectedStaticChange';
  throw e;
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
type Entry = { layout: PublishedLayout; parts: Partition };
export class LayoutWorker {
  private release?: AuthoringRelease;
  private publish?: ReturnType<typeof createReleaseLayoutPublisher>;
  private reference?: ReturnType<typeof createReleaseLayoutPublisher>;
  private committed?: Entry;
  private candidate?: Entry;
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
      partitionMs: 0,
      verifyMs: 0,
      storeMs: 0,
      compressMs: 0,
    };
    let last = started;
    const mark = (s: keyof typeof stages) => {
      const now = performance.now();
      stages[s] += now - last;
      last = now;
    };
    const release = (this.release ??= await readAuthoringRelease(job.releaseDirectory));
    if (
      release.directory !== job.releaseDirectory ||
      release.metadata.assetReleaseVersion !== job.assetReleaseVersion
    )
      throw new Error('Preparation asset release changed');
    const store = new ContentStore(resolve(release.directory, 'store')),
      change = job.change;
    let base: Entry | undefined,
      prior: AssembledPublication | undefined,
      world: WorldDefinition | undefined;
    let fallbackReason: string | null = null;
    if (change) {
      const hash = layoutHash(change.beforeSnapshot);
      base = [this.candidate, this.committed].find(
        (b) =>
          b &&
          b.parts.root.sha === change.beforeMapVersion &&
          b.layout.hash === hash &&
          b.layout.snapshot.revision === change.beforeSnapshot.revision,
      );
      if (base) {
        prior = base.parts.assembled;
        world = base.layout.world;
      } else {
        fallbackReason = this.publish ? 'base-miss' : 'cold-start';
        const cached = await readStoredPublication(store, change.beforeMapVersion);
        prior = cached.assembled;
        world = cached.world;
        if (!this.publish && prior.manifest.graphics)
          this.publish = createReleaseLayoutPublisher(release, {
            graphics: prior.manifest.graphics,
            payloads: cached.payloads,
          });
      }
    }
    const publish = (this.publish ??= createReleaseLayoutPublisher(release));
    const reuse = [this.committed, this.candidate].find((b) => b && b !== base)?.layout;
    this.committed = base;
    this.candidate = undefined;
    mark('baseMs');
    const verify = process.env.SU_LAYOUT_VERIFY_FULL === '1',
      ids = change && staticChangeIds(release, change.owner);
    const build = async (incremental: boolean) => {
      const layout = await publish(
        job.snapshot,
        mark,
        incremental && base && change && ids
          ? { base: base.layout, owner: change.owner, ids, reuse, partitioned: true }
          : undefined,
      );
      const compatibilityHash = worldCompatibility(layout.world);
      mark('manifestMs');
      const parts = partitionPublication(
        layout.publication,
        incremental ? base!.parts : undefined,
        ids,
      );
      let assembled = parts.assembled;
      if (prior && !incremental) {
        if (prior.root.catalog !== assembled.root.catalog) unexpected();
        assembled = prior.next(
          parts.root.sha,
          assembled.root,
          parts.cells.flatMap((p, index) =>
            p.sha === prior!.root.cells[index] ? [] : [{ sha: p.sha, index, part: p.value }],
          ),
        );
        parts.assembled = assembled;
      }
      mark('partitionMs');
      let delta: StaticLayoutGeometryDelta | undefined;
      if (change && ids && prior && world) {
        const derived = new Set(ids);
        derived.delete(change.owner.entityId);
        if (
          !expectedStaticWorldChange(world, layout.world, ids) ||
          !checkLivePublicationDelta(prior, assembled, ids, derived)
        )
          unexpected();
        delta = geometryDelta(release, layout, ids);
        if (incremental && assembled.manifest.graphics) {
          const groupIds = new Set(assembled.delta!.changedGroupIds);
          const groups = assembled.manifest.graphics.groups.filter(
            (g) => groupIds.has(g.groupId) || g.memberIds.some((id) => ids.has(id)),
          );
          const members = new Set(groups.flatMap((g) => g.memberIds));
          for (const g of prior.manifest.graphics?.groups ?? [])
            if (groupIds.has(g.groupId)) for (const id of g.memberIds) members.add(id);
          for (const id of ids) members.add(id);
          validateGraphicsCoverage(
            {
              ...layout.world,
              buildings: layout.world.buildings.filter((b) => members.has(b.entityId)),
            },
            assembled.root.grid,
            groups,
          );
        }
        if (!incremental || verify) {
          if (
            canonicalJson(applyPreparedLayoutDelta(release, job.snapshot, world, delta)) !==
            canonicalJson(layout.world)
          )
            throw new Error('Geometry delta mismatch');
        }
        if (verify) {
          const ref = await (this.reference ??= createReleaseLayoutPublisher(release))(
            job.snapshot,
          );
          const full = partitionPublication(ref.publication);
          if (
            full.root.sha !== parts.root.sha ||
            ref.hash !== layout.hash ||
            worldCompatibility(ref.world) !== compatibilityHash ||
            canonicalJson(ref.publication.manifest) !==
              canonicalJson({
                ...assembled.manifest,
                mapVersion: ref.publication.manifest.mapVersion,
              }) ||
            canonicalJson(geometryDelta(release, ref, ids)) !== canonicalJson(delta) ||
            canonicalJson(
              changedWorldPublicationCells(prior.manifest, ref.publication.manifest),
            ) !== canonicalJson(assembled.delta!.changedCellIds) ||
            !expectedStaticChange(
              release,
              { definition: world, manifest: prior.manifest },
              ref,
              change.owner,
            )
          )
            throw new Error('Publication differs from full reference');
        }
      }
      mark('verifyMs');
      return { entry: { layout, parts }, compatibilityHash, delta };
    };
    let incremental = !!base;
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build(incremental);
    } catch (e) {
      if (!incremental) throw e;
      incremental = false;
      fallbackReason = e instanceof Error ? e.message : String(e);
      result = await build(false);
    }
    const { entry, compatibilityHash, delta } = result,
      { parts, layout } = entry,
      { assembled } = parts;
    const buildMs = last - started;
    const zero = { raw: 0, br: 0, gzip: 0 };
    const written =
      job.persist === false
        ? {
            writtenObjects: 0,
            writtenBytes: 0,
            reusedObjects: 0,
            storeMs: 0,
            compressMs: 0,
            variants: [],
            rootBytes: zero,
            partBytes: zero,
          }
        : await persistPublication(store, layout.publication, parts, assembled.addedObjects).catch(
            async (e) => {
              await store.remove(assembled.addedObjects, (h) => prior?.objects.has(h) ?? false);
              throw e;
            },
          );
    stages.storeMs = written.storeMs;
    stages.compressMs = written.compressMs;
    this.candidate = entry;
    return {
      id: job.id,
      operationId: job.operationId,
      worldEpoch: job.worldEpoch,
      assetReleaseVersion: job.assetReleaseVersion,
      rootSha: parts.root.sha,
      root: assembled.root,
      catalog: prior || job.persist === false ? undefined : assembled.catalog,
      changedParts:
        job.persist === false
          ? []
          : assembled.changedIndices.map((index) => ({
              index,
              part: parts.cells[index].value,
              sha: parts.cells[index].sha,
            })),
      addedObjects: job.persist === false ? [] : assembled.addedObjects,
      releasedObjects: assembled.releasedObjects,
      changedCellIds: assembled.delta?.changedCellIds ?? [],
      layoutHash: layout.hash,
      compatibilityHash,
      geometryDelta: delta,
      mode: incremental ? 'incremental' : 'full',
      fallbackReason,
      stages,
      buildMs,
      ...written,
      completedAt: performance.timeOrigin + performance.now(),
    };
  }
}
