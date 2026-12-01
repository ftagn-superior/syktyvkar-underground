import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDatabasePool } from '../../apps/server/src/database.js';
import {
  canonicalJson,
  validateWorldLayoutSnapshot,
  type WorldLayoutSnapshot,
} from '../../packages/contracts/src/index.js';

export const baselineSha = '1104c52b5c8b4b8cb599978fc6883c5b917b48fa';
export const baselineLayoutSha = 'dddab3cd209b2cdc15d982e3d997671c7ebfa5ee4e79310b2f75aea6e5e60113';

export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function readLayout(file: string, expectedSha: string, world: string) {
  const bytes = await readFile(file);
  const digest = sha256(bytes);
  if (digest !== expectedSha) throw new Error(`Layout SHA-256 mismatch: got ${digest}`);
  const snapshot: unknown = JSON.parse(bytes.toString('utf8'));
  validateWorldLayoutSnapshot(snapshot);
  if (snapshot.worldId !== world) throw new Error('Route and layout use different worlds');
  return { bytes, snapshot, digest };
}

export function layoutIdentity(snapshot: WorldLayoutSnapshot) {
  return {
    revision: snapshot.revision,
    seedVersion: snapshot.seedVersion,
    assetReleaseVersion: snapshot.assetReleaseVersion,
    placements: snapshot.instances.length,
    enabled: snapshot.instances.filter((instance) => instance.enabled).length,
  };
}

export type ImportedLayout = ReturnType<typeof layoutIdentity> & {
  hash: string;
  sourceAssetReleaseVersion: string;
  authoredManifestSha256: string;
};

/** Seed a newly created test schema using the target revision's world and item validation. */
export async function importLayout(
  build: string,
  snapshot: WorldLayoutSnapshot,
  url: string,
  schema: string,
  allowWorldDiff: boolean,
): Promise<ImportedLayout> {
  if (!/^su_perf_[a-f0-9]{24}$/.test(schema)) throw new Error('Expected a perf-city schema');
  const from = (file: string) => pathToFileURL(resolve(build, 'apps/server/src', file)).href;
  const { migrateDatabase }: typeof import('../../apps/server/src/migrations.js') = await import(
    from('migrations.ts')
  );
  const {
    createLayoutPublication,
    editableStaticAssetIds,
    readAuthoringRelease,
  }: typeof import('../../apps/server/src/layout/release.js') = await import(
    from('layout/release.ts')
  );
  const { WorldOwnership }: typeof import('../../apps/server/src/world-ownership.js') =
    await import(from('world-ownership.ts'));
  const { ItemStore }: typeof import('../../apps/server/src/items/store.js') = await import(
    from('items/store.ts')
  );
  const { StaticLayoutStore }: typeof import('../../apps/server/src/layout/store.js') =
    await import(from('layout/store.ts'));

  const pool = createDatabasePool(url);
  const owner = new WorldOwnership(pool, snapshot.worldId, randomUUID());
  try {
    const current = await pool.query<{ schema: string; empty: boolean }>(
      `SELECT current_schema() AS schema,
       NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema()) AS empty`,
    );
    if (current.rows[0].schema !== schema || !current.rows[0].empty)
      throw new Error('PostgreSQL must use the newly created, empty perf-city schema');
    await migrateDatabase(pool);
    const worldDirectory = resolve(build, 'dist/worlds', snapshot.worldId);
    const release = await readAuthoringRelease(worldDirectory);
    const assetReleaseVersion = release.metadata.assetReleaseVersion;
    if (snapshot.assetReleaseVersion !== assetReleaseVersion && !allowWorldDiff)
      throw new Error(
        `Snapshot asset release ${snapshot.assetReleaseVersion} differs from build ${assetReleaseVersion}`,
      );
    const candidate = { ...snapshot, assetReleaseVersion };
    const { world, hash } = await createLayoutPublication(release, candidate);
    const assets = editableStaticAssetIds(release);
    const fixed = [
      ...release.metadata.fixedInstanceIds,
      ...release.definition.entities.map((entity) => entity.entityId),
    ].sort();
    const store = new StaticLayoutStore(owner, release);
    await new ItemStore(pool, world, owner.epoch, owner, async () => {
      // ItemStore opens this transaction and seeds the usual fresh-world items.
      const db = owner.db;
      await db.query(
        `INSERT INTO world_layouts(world_id,asset_release_version,seed_version,asset_ids,
          fixed_entity_ids,revision,validated_revision,validated_hash) VALUES ($1,$2,$3,$4,$5,$6,$6,$7)`,
        [
          candidate.worldId,
          assetReleaseVersion,
          candidate.seedVersion,
          assets,
          fixed,
          candidate.revision,
          hash,
        ],
      );
      // The edit triggers generate new revisions. Only bypass them in this empty fixture
      // transaction so the restore can retain exact revisions, including disabled rows.
      await db.query(`ALTER TABLE "${schema}".world_static_instances DISABLE TRIGGER USER`);
      await db.query(
        `INSERT INTO world_static_instances(world_id,entity_id,asset_id,position_x,position_y,
          position_z,rotation_x,rotation_y,rotation_z,rotation_w,enabled,instance_revision,source_ref)
        SELECT $1,x->>'entityId',x->>'assetId',
          (x->'position'->>'x')::float8,(x->'position'->>'y')::float8,(x->'position'->>'z')::float8,
          (x->'rotation'->>'x')::float8,(x->'rotation'->>'y')::float8,(x->'rotation'->>'z')::float8,
          (x->'rotation'->>'w')::float8,(x->>'enabled')::boolean,(x->>'instanceRevision')::int,x->'sourceRef'
        FROM jsonb_array_elements($2::jsonb) AS x`,
        [candidate.worldId, JSON.stringify(candidate.instances)],
      );
      await db.query(`ALTER TABLE "${schema}".world_static_instances ENABLE TRIGGER USER`);
      const normalize = (value: WorldLayoutSnapshot) =>
        canonicalJson({
          ...value,
          instances: [...value.instances].sort((a, b) =>
            a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0,
          ),
        });
      const restored = await store.readCandidate();
      if (normalize(restored.snapshot) !== normalize(candidate))
        throw new Error('Database layout differs from the verified snapshot');
    }).initialize();
    return {
      ...layoutIdentity(candidate),
      hash,
      sourceAssetReleaseVersion: snapshot.assetReleaseVersion,
      authoredManifestSha256: sha256(await readFile(resolve(worldDirectory, 'manifest.json'))),
    };
  } finally {
    try {
      await owner.close();
    } finally {
      await pool.end();
    }
  }
}
