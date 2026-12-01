import { format, resolveConfig } from 'prettier';
import ts from 'typescript';
import type { ItemType } from '../../packages/contracts/src/items.js';
import { inspectItemCatalog, readItemCatalog } from './catalog.js';
import { replaceItemFiles, withItemsLock } from './files.js';
import { ItemAuthoringError, jsonDocument, jsonField } from './json.js';

interface ItemInput {
  id: string;
  from: string;
  name: string;
  icon?: string;
  color?: string;
  size?: string;
  mass?: string;
  friction?: string;
  restitution?: string;
  'max-stack'?: string;
  'dry-run'?: boolean;
}

const numeric = (input: string | undefined, fallback: number) =>
  input === undefined ? fallback : input.trim() ? Number(input) : NaN;

function itemVariant(input: ItemInput, basis: ItemType): ItemType {
  const dimensions = input.size?.split(',');
  if (dimensions && dimensions.length !== 3)
    throw new ItemAuthoringError(
      1,
      `ITEM_FIELD_INVALID types.${input.id}.size: укажите три размера через запятую (x,y,z)`,
    );
  return {
    ...basis,
    typeId: input.id,
    name: input.name,
    icon: input.icon ?? basis.icon,
    color: input.color ?? basis.color,
    size: {
      x: numeric(dimensions?.[0], basis.size.x),
      y: numeric(dimensions?.[1], basis.size.y),
      z: numeric(dimensions?.[2], basis.size.z),
    },
    mass: numeric(input.mass, basis.mass),
    friction: numeric(input.friction, basis.friction),
    restitution: numeric(input.restitution, basis.restitution),
    maxStack: numeric(input['max-stack'], basis.maxStack),
  };
}

function indentAt(source: ts.SourceFile, node: ts.Node) {
  const position = node.getStart(source);
  const { character } = source.getLineAndCharacterOfPosition(position);
  const prefix = source.text.slice(position - character, position);
  return /^[\t ]*$/.test(prefix) ? prefix : undefined;
}

async function insertItem(existing: Awaited<ReturnType<typeof readItemCatalog>>, entry: ItemType) {
  const { file, source, root } = existing;
  const config = await resolveConfig(file);
  const eol = source.text.includes('\r\n') ? '\r\n' : '\n';
  // Format the new property at its actual nesting depth and leave the old text intact.
  const fragment = await format(JSON.stringify({ types: { [entry.typeId]: entry } }), {
    ...config,
    parser: 'json',
    endOfLine: eol === '\r\n' ? 'crlf' : 'lf',
  });
  const formatted = jsonDocument(fragment, file);
  const formattedTypes = jsonField(formatted.root, 'types') as ts.ObjectLiteralExpression;
  const property = formattedTypes.properties[0];
  const indentUnit = config?.useTabs ? '\t' : ' '.repeat(config?.tabWidth ?? 2);
  const formattedIndent = indentAt(formatted.source, property) ?? '';
  const types = jsonField(root, 'types') as ts.ObjectLiteralExpression;
  const last = types.properties.at(-1);
  const indent = (last && indentAt(source, last)) ?? (formattedIndent || indentUnit.repeat(2));
  const text = property
    .getText(formatted.source)
    .split(eol)
    .map((line, index) => indent + (index === 0 ? line : line.slice(formattedIndent.length)))
    .join(eol);
  const offset = last?.getEnd() ?? types.getStart(source) + 1;
  const suffix = source.text.slice(offset);
  const closingLine = /^[\t ]*\r?\n/.test(suffix) ? '' : eol + indentUnit;
  return source.text.slice(0, offset) + (last ? ',' : '') + eol + text + closingLine + suffix;
}

export async function addItem(root: string, input: ItemInput) {
  try {
    return await withItemsLock(root, 1, async () => {
      const existing = await readItemCatalog(root);
      const { types } = existing.catalog;
      if (Object.hasOwn(types, input.id))
        throw new ItemAuthoringError(1, `ITEM_EXISTS types.${input.id}: такой ID уже есть`);
      if (!Object.hasOwn(types, input.from))
        throw new ItemAuthoringError(
          1,
          `ITEM_SOURCE_UNKNOWN types.${input.from}: исходный тип не найден`,
        );
      const entry = itemVariant(input, types[input.from]);
      const updated = await insertItem(existing, entry);
      inspectItemCatalog(updated);
      if (input['dry-run'])
        return `ITEM_ADD_DRY_RUN types.${entry.typeId}\n${JSON.stringify(entry, null, 2)}`;
      const { file, original } = existing;
      await replaceItemFiles([{ file, original, updated: Buffer.from(updated) }], [], 1);
      return (
        `ITEM_ADDED types.${entry.typeId}\n` +
        'Далее: pnpm items:sync → pnpm build → проверка по docs/add-item.md.'
      );
    });
  } catch (error) {
    if (error instanceof ItemAuthoringError) throw error;
    throw new ItemAuthoringError(1, `ITEM_WRITE_FAILED ${(error as Error).message}`);
  }
}
