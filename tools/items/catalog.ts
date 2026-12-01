import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  canonicalJson,
  itemCatalogIssues,
  itemPhysicsDefinition,
  WORLD_RESOURCE_LIMITS,
  type ItemCatalog,
  type ItemType,
} from '../../packages/contracts/src/index.js';
import { decodeJson, ItemAuthoringError, isRecord, jsonDocument } from './json.js';

export const ITEM_CATALOG_FILE = 'content/items/catalog.json';
const itemFields = {
  typeId: true,
  name: true,
  icon: true,
  model: true,
  size: true,
  mass: true,
  friction: true,
  restitution: true,
  color: true,
  maxStack: true,
} satisfies Record<keyof ItemType, true>;
const catalogBudget = WORLD_RESOURCE_LIMITS.headerBytes / 2;
const validId = (id: string) => id.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
const idFormat = (path: string) =>
  `ITEM_ID_FORMAT ${path}: от 1 до 64 строчных латинских букв и цифр, допускаются дефисы между группами`;

export function inspectItemCatalog(text: string, file = ITEM_CATALOG_FILE) {
  const document = jsonDocument(text, file);
  const { value, duplicates } = document;
  const issues = [...duplicates];
  if (isRecord(value)) {
    for (const key of Object.keys(value))
      if (key !== 'version' && key !== 'types')
        issues.push(`ITEM_UNKNOWN_FIELD ${key}: неизвестное поле каталога`);
    if (isRecord(value.types)) {
      for (const [key, type] of Object.entries(value.types)) {
        const path = `types.${key}`;
        if (!validId(key)) issues.push(idFormat(path));
        if (!isRecord(type)) continue;
        if (typeof type.typeId === 'string' && type.typeId !== key && !validId(type.typeId))
          issues.push(idFormat(`${path}.typeId`));
        if (typeof type.icon === 'string' && !type.icon.trim())
          issues.push(`ITEM_ICON_EMPTY ${path}.icon: пустая пиктограмма`);
        for (const field of Object.keys(type))
          if (!Object.hasOwn(itemFields, field))
            issues.push(`ITEM_UNKNOWN_FIELD ${path}.${field}: неизвестное поле типа`);
      }
    }
  }
  for (const { path, message } of itemCatalogIssues(value)) {
    const code = path[2] === 'typeId' ? 'ITEM_ID_MISMATCH' : 'ITEM_FIELD_INVALID';
    issues.push(`${code} ${path.join('.') || file}: ${message}`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > catalogBudget)
    issues.push(`ITEM_CATALOG_BUDGET ${file}: ${bytes} байт при лимите ${catalogBudget} байт`);
  if (issues.length) throw new ItemAuthoringError(1, issues.join('\n'));
  return { ...document, catalog: value as ItemCatalog, bytes };
}

export async function readItemCatalog(root: string) {
  const file = resolve(root, ITEM_CATALOG_FILE);
  let original: Buffer;
  try {
    original = await readFile(file);
  } catch (error) {
    throw new ItemAuthoringError(
      1,
      `ITEM_JSON_INVALID ${ITEM_CATALOG_FILE}: ${(error as Error).message}`,
    );
  }
  return { ...inspectItemCatalog(decodeJson(original, ITEM_CATALOG_FILE)), file, original };
}

export function incompatibleItemTypes(previous: ItemCatalog, current: ItemCatalog): string[] {
  return Object.entries(previous.types)
    .filter(
      ([id, type]) =>
        !Object.hasOwn(current.types, id) ||
        canonicalJson(itemPhysicsDefinition(type)) !==
          canonicalJson(itemPhysicsDefinition(current.types[id])),
    )
    .map(([id]) => id);
}

const exec = promisify(execFile);
export async function git(root: string, args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: root, maxBuffer: 8 * 1024 * 1024 })).stdout;
}

export async function gitCommit(root: string, base: string): Promise<string> {
  return (
    await git(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`])
  ).trim();
}

export async function checkItems(root: string, base?: string) {
  const document = await readItemCatalog(root);
  if (base !== undefined) {
    let previous: string;
    try {
      const commit = await gitCommit(root, base);
      previous = await git(root, ['show', `${commit}:${ITEM_CATALOG_FILE}`]);
    } catch {
      throw new ItemAuthoringError(
        1,
        `ITEM_BASE_INVALID ${ITEM_CATALOG_FILE}: каталог недоступен в Git на ревизии ${base}`,
      );
    }
    const old = inspectItemCatalog(previous, `${base}:${ITEM_CATALOG_FILE}`).catalog;
    const issues = incompatibleItemTypes(old, document.catalog);
    if (issues.length)
      throw new ItemAuthoringError(
        1,
        issues
          .map((id) => `ITEM_INCOMPATIBLE_CHANGE types.${id}: тип удалён или изменилась физика`)
          .join('\n'),
      );
  }
  return document;
}
