import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import sourceCatalog from '../content/items/catalog.json';
import { hash } from '../packages/world-release/src/index.js';
import type { ItemCatalog } from '../packages/contracts/src/items.js';
import { ITEM_CATALOG_FILE } from '../tools/items/catalog.js';
import { replaceItemFiles } from '../tools/items/files.js';
import { decideItemsSync, rewriteExpected } from '../tools/items/sync.js';
import { buildWorld } from '../tools/world-build/src/index.js';

const command = resolve('tools/items/command.ts');
const worldFile = 'content/worlds/sync-test/world.json';
const pinFile = 'content/worlds/sync-test/terrain-release.json';
let template: string, root: string;

const save = async (path: string, value: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
};
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));

beforeAll(async () => {
  template = await mkdtemp(join(tmpdir(), 'su-item-sync-template-'));
  const directory = join(template, dirname(worldFile));
  const source = await json('content/worlds/physics-lab/world.json');
  const bounds = { min: { x: -4, y: -5, z: -4 }, max: { x: 4, y: 10, z: 4 } };
  const header = {
    bounds,
    spawnPoints: [-3, 3].flatMap((z) => [-3, -1, 1, 3].map((x) => ({ x, y: 0, z }))),
    initialItems: [],
  };
  Object.assign(source, header, {
    worldId: 'sync-test',
    cells: ['cell.json'],
    entities: [],
    cellSize: 8,
    assetCatalog: 'assets/catalog.json',
  });
  const statics = [
    {
      entityId: 'test-static',
      kind: 'obstacle' as const,
      position: { x: 0, y: 0.5, z: 0 },
      size: { x: 1, y: 1, z: 1 },
      mass: 0,
      friction: 0.6,
      restitution: 0.05,
      color: '#999999',
    },
  ];
  await save(join(template, ITEM_CATALOG_FILE), sourceCatalog);
  const sourcePath = join(template, worldFile);
  await save(sourcePath, source);
  await save(join(directory, 'cell.json'), {
    formatVersion: 2,
    cellId: '0_0',
    bounds,
    statics: [],
    buildings: [
      {
        entityId: 'ground',
        assetId: 'test-ground',
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ],
  });
  await save(join(directory, 'assets/catalog.json'), {
    formatVersion: 1,
    assets: { 'test-ground': 'asset.json', 'test-house': 'house.json' },
  });
  await save(join(directory, 'assets/asset.json'), {
    formatVersion: 1,
    assetId: 'test-ground',
    metadata: { name: 'Основание', description: 'Тест.', category: 'ground', tags: ['test'] },
    source: { kind: 'ground', file: 'ground.json' },
  });
  await save(join(directory, 'assets/ground.json'), {
    formatVersion: 1,
    min: [-4, -4],
    max: [4, 4],
    depth: 1,
    color: '#999999',
    merge: true,
    layers: [],
  });
  await save(join(directory, 'assets/house.json'), {
    formatVersion: 1,
    assetId: 'test-house',
    metadata: { name: 'Дом', description: 'Тест.', category: 'buildings', tags: ['test'] },
    source: { kind: 'footprint', file: 'footprint.json' },
  });
  await save(join(directory, 'assets/footprint.json'), {
    formatVersion: 1,
    outline: [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ],
    height: 3,
    floors: 1,
    windows: false,
    wallColor: '#999999',
    roofColor: '#666666',
    windowColor: '#222222',
  });
  const output = join(template, 'draft');
  const groundTerrain = {
    spacing: 4 as const,
    supports: [],
    placementModels: [
      { assetId: 'test-house', policy: { kind: 'foundation' as const, maximumVisibleHeight: 3 } },
    ],
    seedY: {},
    header,
    statics,
  };
  const manifest = await buildWorld(sourcePath, output, { groundTerrain });
  const metadata = await json(join(output, 'authoring.json'));
  const grid = await json(join(output, metadata.terrain.file));
  const gridBytes = JSON.stringify(grid.grid);
  await writeFile(join(directory, 'grid.json'), gridBytes);
  await save(join(template, pinFile), {
    formatVersion: 1,
    worldId: 'sync-test',
    physicsPacks: false,
    groundTerrain: { ...groundTerrain, grid: { file: 'grid.json', sha256: hash(gridBytes) } },
    expected: {
      assetReleaseVersion: metadata.assetReleaseVersion,
      seedVersion: metadata.seedVersion,
      mapVersion: manifest.mapVersion,
    },
  });
  await save(sourcePath, { ...source, terrainRelease: 'terrain-release.json' });
  await rm(output, { force: true, recursive: true });
});
afterAll(async () => {
  if (template) await rm(template, { force: true, recursive: true });
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'su-item-sync-'));
  await cp(template, root, { recursive: true });
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

function git(...args: string[]) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
function record(message: string) {
  git('add', 'content');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    message,
  );
}
function sync(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), command, 'sync', ...args],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  if (result.error) throw result.error;
  return result;
}
function withBoxes(...ids: string[]): ItemCatalog {
  const catalog: ItemCatalog = structuredClone(sourceCatalog) as ItemCatalog;
  for (const typeId of ids)
    catalog.types[typeId] = { ...catalog.types['wooden-crate'], typeId, name: typeId };
  return catalog;
}
async function assertNoSideFiles() {
  expect((await readdir(root)).sort()).toEqual(['.git', 'content']);
  expect((await readdir(join(root, dirname(pinFile)))).sort()).toEqual([
    'assets',
    'cell.json',
    'grid.json',
    'terrain-release.json',
    'world.json',
  ]);
}

describe('items:sync on a pinned world', () => {
  beforeEach(() => {
    git('init', '-qb', 'main');
    record('pin');
  });

  it('updates only expected after proof and leaves a repeatable ordinary build', async () => {
    const path = join(root, pinFile);
    const original = await readFile(path, 'utf8');
    const before = JSON.parse(original);
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('new-box'));
    const dryRun = sync('--dry-run');
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).toContain('SYNCED');
    expect(await readFile(path, 'utf8')).toBe(original);
    const write = sync();
    expect(write.status, write.stderr).toBe(0);
    expect(write.stdout).toContain(git('rev-parse', 'HEAD'));
    const after = await json(path);
    expect(after).toEqual({ ...before, expected: after.expected });
    expect(after.expected.seedVersion).toBe(before.expected.seedVersion);
    for (const key of ['assetReleaseVersion', 'mapVersion'])
      expect(after.expected[key]).not.toBe(before.expected[key]);
    let updated = await readFile(path, 'utf8');
    for (const key of ['assetReleaseVersion', 'mapVersion'])
      updated = updated.replace(after.expected[key], before.expected[key]);
    expect(updated).toBe(original);
    expect(git('diff', '--name-only').split('\n')).toEqual([ITEM_CATALOG_FILE, pinFile]);
    await assertNoSideFiles();
    const manifest = await buildWorld(join(root, worldFile), join(root, 'built'));
    expect(manifest.mapVersion).toBe(after.expected.mapVersion);
    record('catalog update');
    expect(sync().stdout).toContain('ALREADY_IN_SYNC');
  });

  it('rejects a catalog edit mixed with a static movement', async () => {
    const path = join(root, pinFile);
    const pin = await json(path);
    pin.groundTerrain.statics[0].position.x += 1;
    await save(path, pin);
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('new-box'));
    const before = await readFile(path);
    const result = sync();
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('ITEMS_SYNC_UNEXPLAINED');
    expect(result.stderr).toContain(pin.expected.mapVersion);
    expect(await readFile(path)).toEqual(before);
    await assertNoSideFiles();
  });

  it('refuses a terrain grid change even before computing the candidate identities', async () => {
    const path = join(root, pinFile);
    const original = await readFile(path);
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('new-box'));
    const gridFile = join(root, dirname(pinFile), 'grid.json');
    await writeFile(gridFile, (await readFile(gridFile, 'utf8')) + '\n');
    const result = sync();
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('Canonical terrain grid hash mismatch');
    expect(result.stderr).toContain((await json(path)).expected.mapVersion);
    expect(await readFile(path)).toEqual(original);
    await assertNoSideFiles();
  });

  it.each(['remove', 'change'] as const)('rejects an unused type %s', async (edit) => {
    const path = join(root, pinFile);
    const before = await readFile(path);
    const catalog = withBoxes();
    if (edit === 'remove') delete catalog.types['giant-soap'];
    else catalog.types['giant-soap'].mass += 1;
    await save(join(root, ITEM_CATALOG_FILE), catalog);
    const result = sync();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('ITEMS_SYNC_INCOMPATIBLE');
    expect(result.stderr).toContain('giant-soap');
    expect(await readFile(path)).toEqual(before);
    await assertNoSideFiles();
  });

  it('refuses an unpublished pin and a read-only pin without touching their bytes', async () => {
    const path = join(root, pinFile);
    const pin = await json(path);
    const original = await readFile(path);
    pin.expected.mapVersion = 'a'.repeat(64);
    await save(path, pin);
    const before = await readFile(path);
    const missing = sync();
    expect(missing.status).toBe(5);
    expect(missing.stderr).toContain('ITEMS_SYNC_NO_HISTORY');
    expect(await readFile(path)).toEqual(before);

    await writeFile(path, original);
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('new-box'));
    await chmod(path, 0o444);
    try {
      const readonly = sync();
      expect(readonly.status).toBe(7);
      expect(readonly.stderr).toContain('ITEMS_SYNC_WRITE_FAILED');
      expect(await readFile(path)).toEqual(original);
      await assertNoSideFiles();
    } finally {
      await chmod(path, 0o644);
    }
  });

  it('replays a conflicting branch on the accepted upstream pin', async () => {
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'topic');
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('red-box'));
    expect(sync().status).toBe(0);
    record('red box and pin');
    const topic = git('rev-parse', 'HEAD');

    git('checkout', '-q', 'main');
    expect(git('rev-parse', 'HEAD')).toBe(base);
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('blue-box'));
    expect(sync().status).toBe(0);
    record('blue box and pin');
    const upstream = git('rev-parse', 'HEAD');
    const conflict = spawnSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'cherry-pick', topic],
      { cwd: root, encoding: 'utf8' },
    );
    expect(conflict.status).not.toBe(0);
    expect(git('diff', '--name-only', '--diff-filter=U').split('\n')).toContain(pinFile);
    git('checkout', upstream, '--', pinFile);
    await save(join(root, ITEM_CATALOG_FILE), withBoxes('red-box', 'blue-box'));
    const combined = sync();
    expect(combined.status, combined.stderr).toBe(0);
    expect(combined.stdout).toContain(upstream);
    const manifest = await buildWorld(join(root, worldFile), join(root, 'built'));
    expect(manifest.mapVersion).toBe((await json(join(root, pinFile))).expected.mapVersion);
  });
});

describe('pin proof and batch write safeguards', () => {
  const expected = {
    assetReleaseVersion: 'a'.repeat(64),
    seedVersion: 'b'.repeat(64),
    mapVersion: 'c'.repeat(64),
  };
  it('uses all three hashes and rejects ambiguity and a changed seed', () => {
    const catalog = withBoxes();
    const matching = { commit: 'old', catalog, identity: expected };
    const wrongMap = { ...matching, identity: { ...expected, mapVersion: 'd'.repeat(64) } };
    const changedSeed = { identity: { ...expected, seedVersion: 'e'.repeat(64) } };
    expect(decideItemsSync(expected, [], catalog, matching)).toMatchObject({ exitCode: 5 });
    expect(decideItemsSync(expected, [wrongMap], catalog, matching)).toMatchObject({ exitCode: 4 });
    expect(decideItemsSync(expected, [matching], catalog, changedSeed)).toMatchObject({
      exitCode: 6,
    });
    const ambiguous = { ...matching, commit: 'other', catalog: withBoxes('other-box') };
    expect(decideItemsSync(expected, [matching, ambiguous], catalog, matching)).toMatchObject({
      exitCode: 6,
    });
    expect(decideItemsSync(expected, [matching], catalog, matching)).toMatchObject({
      exitCode: 0,
      unchanged: true,
    });
    const deleted = withBoxes();
    delete deleted.types['wooden-crate'];
    expect(
      decideItemsSync(expected, [matching], deleted, { problem: new Error('unknown seed type') }),
    ).toMatchObject({ exitCode: 3 });
  });

  it('refuses to patch a hash also present outside expected', () => {
    const original = Buffer.from(JSON.stringify({ expected, outside: expected.mapVersion }));
    expect(() => rewriteExpected({ file: pinFile, original }, expected)).toThrow(
      'ITEMS_SYNC_WRITE_FAILED',
    );
  });

  it('restores all targets if the final write cannot be verified', async () => {
    const first = join(root, pinFile);
    const second = join(root, 'second.json');
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    await writeFile(first, original);
    await writeFile(second, original);
    await expect(
      replaceItemFiles(
        [
          { file: first, original, updated },
          {
            file: second,
            original,
            updated,
            verify: () => {
              throw new Error('verification failed');
            },
          },
        ],
        [],
        7,
      ),
    ).rejects.toThrow('verification failed');
    expect(await readFile(first)).toEqual(original);
    expect(await readFile(second)).toEqual(original);
    expect((await readdir(root)).sort()).toEqual(['content', 'second.json']);
    expect(
      (await readdir(dirname(first))).filter((file) => file.startsWith('terrain-release')),
    ).toEqual(['terrain-release.json']);
  });
});
