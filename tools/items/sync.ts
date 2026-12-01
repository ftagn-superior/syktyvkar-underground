import { readFile, readdir } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { canonicalJson, type ItemCatalog } from '../../packages/contracts/src/index.js';
import { WorldPublicationContentLimitError } from '../../packages/world-release/src/index.js';
import { prepareWorldBuild, releaseIdentity } from '../world-build/src/index.js';
import {
  TERRAIN_RELEASE_IDENTITY_KEYS,
  assertTerrainReleaseIdentity,
  isTerrainReleaseIdentity,
  terrainReleasePath,
  sameTerrainReleaseIdentity,
  type TerrainReleaseIdentity,
} from '../world-build/src/terrain-release-source.js';
import {
  git,
  gitCommit,
  incompatibleItemTypes,
  inspectItemCatalog,
  ITEM_CATALOG_FILE,
  readItemCatalog,
} from './catalog.js';
import {
  assertItemFileUnchanged,
  replaceItemFiles,
  withItemsLock,
  type ItemFileSnapshot,
} from './files.js';
import { decodeJson, isRecord, ItemAuthoringError, jsonDocument, jsonField } from './json.js';

type IdentityAttempt =
  | { identity: TerrainReleaseIdentity; problem?: undefined }
  | { identity?: undefined; problem: Error };
interface CatalogCandidate {
  commit: string;
  catalog: ItemCatalog;
}
type CandidateProof = CatalogCandidate & IdentityAttempt;

export function decideItemsSync(
  pin: TerrainReleaseIdentity,
  candidates: CandidateProof[],
  catalog: ItemCatalog,
  current: IdentityAttempt,
) {
  if (!candidates.length)
    return {
      exitCode: 5 as const,
      message:
        'ITEMS_SYNC_NO_HISTORY pin: каталог прежнего выпуска недоступен. Используйте git fetch --deepen=200, восстановите принятый pin или передайте --base <git-rev>.',
    };
  const matching = candidates.filter(
    ({ identity }) => identity && sameTerrainReleaseIdentity(identity, pin),
  );
  if (matching.length === 0)
    return {
      exitCode: 4 as const,
      message:
        'ITEMS_SYNC_UNEXPLAINED pin: прежний каталог не воспроизводит все хеши выпуска. Проверьте изменения города по docs/operations.md.',
    };
  if (matching.length > 1 || (current.identity && current.identity.seedVersion !== pin.seedVersion))
    return {
      exitCode: 6 as const,
      message: 'ITEMS_SYNC_AMBIGUOUS pin: совпало несколько каталогов или изменился seedVersion.',
    };
  const previous = matching[0];
  const incompatible = incompatibleItemTypes(previous.catalog, catalog);
  if (incompatible.length)
    return {
      exitCode: 3 as const,
      message: `ITEMS_SYNC_INCOMPATIBLE ${incompatible.map((id) => `types.${id}`).join(', ')}: типы удалены или изменена их физика. Для другой физики создайте новый ID.`,
    };
  if (!current.identity) {
    if (
      current.problem instanceof WorldPublicationContentLimitError &&
      current.problem.resource.startsWith('header.')
    )
      return {
        exitCode: 1 as const,
        message: 'ITEM_CATALOG_BUDGET header: заголовок выпуска превышает 262144 байта.',
      };
    return {
      exitCode: 4 as const,
      message: `ITEMS_SYNC_UNEXPLAINED pin: текущий выпуск не собирается (${current.problem.message}).`,
    };
  }
  return {
    exitCode: 0 as const,
    unchanged: sameTerrainReleaseIdentity(current.identity, pin),
    previous,
    identity: current.identity,
  };
}

function pinDocument(snapshot: ItemFileSnapshot) {
  const document = jsonDocument(decodeJson(snapshot.original, snapshot.file), snapshot.file);
  if (document.duplicates.length) throw new Error(document.duplicates.join('\n'));
  if (!isRecord(document.value) || !isTerrainReleaseIdentity(document.value.expected))
    throw new Error(`${snapshot.file}: неверный блок expected`);
  return { ...document, value: document.value, expected: document.value.expected };
}

export function rewriteExpected(snapshot: ItemFileSnapshot, identity: TerrainReleaseIdentity) {
  const { root, source, value, expected } = pinDocument(snapshot);
  const text = source.text;
  const expectedNode = jsonField(root, 'expected')!;
  const edits = TERRAIN_RELEASE_IDENTITY_KEYS.map((key) => {
    const literal = jsonField(expectedNode, key);
    const from = (literal?.getStart(source) ?? -1) + 1;
    const to = (literal?.getEnd() ?? -1) - 1;
    const old = expected[key];
    if (
      !literal ||
      !ts.isStringLiteral(literal) ||
      text.slice(from, to) !== old ||
      text.indexOf(old) !== from ||
      text.lastIndexOf(old) !== from
    )
      throw new ItemAuthoringError(
        7,
        `ITEMS_SYNC_WRITE_FAILED expected.${key}: прежний хеш должен встретиться ровно один раз в expected`,
      );
    return { from, to, newHash: identity[key] };
  }).sort((a, b) => b.from - a.from);
  let updated = text;
  for (const { from, to, newHash } of edits)
    updated = updated.slice(0, from) + newHash + updated.slice(to);
  const result = JSON.parse(updated);
  if (canonicalJson(result) !== canonicalJson({ ...value, expected: identity }))
    throw new Error(`${snapshot.file}: правка вышла за пределы expected`);
  return Buffer.from(updated);
}

async function findCandidates(
  root: string,
  file: string,
  expected: TerrainReleaseIdentity,
  base?: string,
): Promise<CatalogCandidate[]> {
  const pin = relative(root, file).split(sep).join('/');
  let commits: string[];
  try {
    commits =
      base === undefined
        ? (await git(root, ['log', '--format=%H', '-n', '50', '--', pin]))
            .trim()
            .split('\n')
            .filter(Boolean)
        : [await gitCommit(root, base)];
  } catch {
    return [];
  }
  const candidates = new Map<string, CatalogCandidate>();
  for (const commit of commits) {
    try {
      if (base === undefined) {
        const historical = JSON.parse(await git(root, ['show', `${commit}:${pin}`]));
        if (
          !isTerrainReleaseIdentity(historical?.expected) ||
          !sameTerrainReleaseIdentity(historical.expected, expected)
        )
          continue;
      }
      const path = `${commit}:${ITEM_CATALOG_FILE}`;
      const { catalog } = inspectItemCatalog(await git(root, ['show', path]), path);
      const key = canonicalJson(catalog);
      if (!candidates.has(key)) candidates.set(key, { commit, catalog });
    } catch {
      // Git history can contain deletions or a pin predating this catalog.
    }
  }
  return [...candidates.values()];
}

function proofTable(
  worldId: string,
  expected: TerrainReleaseIdentity,
  candidates: CandidateProof[],
  current: IdentityAttempt,
) {
  const row = (label: string, attempt: IdentityAttempt) =>
    [
      label,
      ...(attempt.identity
        ? TERRAIN_RELEASE_IDENTITY_KEYS.map((key) => attempt.identity[key])
        : [`не вычислено (${attempt.problem.message})`]),
    ].join(' | ');
  return [
    worldId,
    ['Источник', ...TERRAIN_RELEASE_IDENTITY_KEYS].join(' | '),
    row('expected', { identity: expected }),
    ...candidates.map((candidate) => row(candidate.commit, candidate)),
    row('текущий каталог', current),
  ].join('\n');
}

async function proveWorld(
  root: string,
  source: ItemFileSnapshot,
  world: { worldId: string; terrainRelease: unknown },
  current: Awaited<ReturnType<typeof readItemCatalog>>,
  base?: string,
) {
  const file = terrainReleasePath(source.file, world.terrainRelease);
  const pin = { file, original: await readFile(file) };
  const expected = pinDocument(pin).expected;
  const candidates = await findCandidates(root, pin.file, expected, base);
  let prepared: Awaited<ReturnType<typeof prepareWorldBuild>>;
  try {
    prepared = await prepareWorldBuild(source.file);
  } catch (error) {
    const problem = error as Error;
    throw new ItemAuthoringError(
      4,
      `ITEMS_SYNC_UNEXPLAINED ${world.worldId}: ${problem.message}\n` +
        proofTable(
          world.worldId,
          expected,
          candidates.map((candidate) => ({ ...candidate, problem })),
          { problem },
        ),
    );
  }
  for (const snapshot of [source, pin, current]) await assertItemFileUnchanged(snapshot, 7);
  if (
    prepared.itemCatalogFile !== current.file ||
    prepared.canonicalTerrain?.file !== pin.file ||
    !prepared.canonicalTerrain.sourceBytes.equals(pin.original)
  )
    throw new ItemAuthoringError(
      7,
      `ITEM_CONCURRENT_CHANGE ${world.worldId}: изменились ссылки на исходники`,
    );
  const calculate = (catalog: ItemCatalog): IdentityAttempt => {
    try {
      return { identity: releaseIdentity(prepared, catalog) };
    } catch (error) {
      return { problem: error as Error };
    }
  };
  const proofs = candidates.map((candidate) => ({ ...candidate, ...calculate(candidate.catalog) }));
  const actual = calculate(current.catalog);
  const table = proofTable(world.worldId, expected, proofs, actual);
  const decision = decideItemsSync(expected, proofs, current.catalog, actual);
  if (decision.exitCode !== 0)
    throw new ItemAuthoringError(decision.exitCode, `${decision.message}\n${table}`);
  const { previous, identity, unchanged } = decision;
  const added = Object.keys(current.catalog.types).filter(
    (id) => !Object.hasOwn(previous.catalog.types, id),
  );
  const edited = Object.entries(previous.catalog.types)
    .filter(([id, type]) => canonicalJson(current.catalog.types[id]) !== canonicalJson(type))
    .map(([id]) => id);
  const version =
    current.catalog.version === previous.catalog.version
      ? ''
      : `\nВерсия каталога: ${current.catalog.version}`;
  const summary =
    `${table}\nКоммит-доказательство: ${previous.commit}\n` +
    `Добавлены: ${added.join(', ') || '—'}\nНефизические изменения: ${edited.join(', ') || '—'}${version}`;
  return { pin, identity, unchanged, summary };
}

export async function syncItems(
  root: string,
  { base, dryRun }: { base?: string; dryRun?: boolean },
) {
  const catalog = await readItemCatalog(root);
  const summaries: string[] = [];
  try {
    return await withItemsLock(root, 7, async () => {
      await assertItemFileUnchanged(catalog, 7);
      const guarded: ItemFileSnapshot[] = [catalog];
      const changes: Awaited<ReturnType<typeof proveWorld>>[] = [];
      const directory = resolve(root, 'content/worlds');
      const worlds = (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const name of worlds) {
        const file = resolve(directory, name, 'world.json');
        const original = await readFile(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!original) continue;
        const world = JSON.parse(original.toString('utf8'));
        if (
          world.terrainRelease === undefined ||
          typeof world.itemCatalog !== 'string' ||
          resolve(dirname(file), world.itemCatalog) !== catalog.file
        )
          continue;
        const source = { file, original };
        const proof = await proveWorld(root, source, world, catalog, base);
        summaries.push(proof.summary);
        guarded.push(source);
        if (proof.unchanged) guarded.push(proof.pin);
        else changes.push(proof);
      }
      if (!dryRun && changes.length)
        await replaceItemFiles(
          changes.map(({ pin, identity }) => ({
            ...pin,
            updated: rewriteExpected(pin, identity),
            verify: (written) =>
              assertTerrainReleaseIdentity(
                pinDocument({ ...pin, original: written }).expected,
                identity,
              ),
          })),
          guarded,
          7,
        );
      const status = changes.length
        ? dryRun
          ? 'SYNCED --dry-run: выпуск можно обновить'
          : 'SYNCED: expected обновлён'
        : 'ALREADY_IN_SYNC: изменений pin нет';
      return [status, ...summaries, 'Далее: pnpm build.'].join('\n');
    });
  } catch (error) {
    const { message } = error as Error;
    const refusal =
      error instanceof ItemAuthoringError
        ? error
        : new ItemAuthoringError(7, `ITEMS_SYNC_WRITE_FAILED ${message}`);
    throw new ItemAuthoringError(refusal.exitCode, [refusal.message, ...summaries].join('\n'));
  }
}
