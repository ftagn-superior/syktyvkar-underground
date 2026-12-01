import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import sourceCatalog from '../content/items/catalog.json';
import { ITEM_CATALOG_FILE } from '../tools/items/catalog.js';

const command = resolve('tools/items/command.ts');
let root: string, file: string;
function run(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), command, ...args],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  if (result.error) throw result.error;
  return result;
}
function git(...args: string[]) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'su-item-authoring-'));
  file = join(root, ITEM_CATALOG_FILE);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(sourceCatalog, null, 2) + '\n');
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

describe('items:check', () => {
  it('checks a catalog without Git or a world source', async () => {
    const before = await readFile(file);
    const result = run('check');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${Object.keys(sourceCatalog.types).length} типов проверено`);
    expect(await readFile(file)).toEqual(before);
  });

  it.each([
    ['{"version": }', 'ITEM_JSON_INVALID content/items/catalog.json:1:'],
    [
      '{"version":"2","types":{"crate":{},"crate":{"size":{"x":1,"\\u0078":2}}}}',
      'ITEM_DUPLICATE_KEY types.crate\nITEM_DUPLICATE_KEY types.crate.size.x',
    ],
    [
      JSON.stringify({
        ...sourceCatalog,
        debug: 1,
        types: {
          Bad_Id: {
            ...sourceCatalog.types['wooden-crate'],
            model: 'pyramid',
            mass: 10001,
            icon: ' ',
            notes: 'unknown',
          },
        },
      }),
      [
        'ITEM_UNKNOWN_FIELD debug',
        'ITEM_ID_FORMAT types.Bad_Id',
        'ITEM_ICON_EMPTY types.Bad_Id.icon',
        'ITEM_UNKNOWN_FIELD types.Bad_Id.notes',
        'ITEM_ID_MISMATCH types.Bad_Id.typeId',
        'ITEM_FIELD_INVALID types.Bad_Id.model',
        'ITEM_FIELD_INVALID types.Bad_Id.mass',
      ].join('\n'),
    ],
    [
      JSON.stringify({
        version: '2',
        types: Object.fromEntries(
          Array.from({ length: 900 }, (_, index) => {
            const typeId = `crate-${index}`;
            return [typeId, { ...sourceCatalog.types['wooden-crate'], typeId }];
          }),
        ),
      }),
      'ITEM_CATALOG_BUDGET content/items/catalog.json',
    ],
  ])('reports path diagnostics without touching the file (case %#)', async (text, diagnostics) => {
    await writeFile(file, text);
    const result = run('check');
    expect(result.status).toBe(1);
    for (const diagnostic of diagnostics.split('\n')) expect(result.stderr).toContain(diagnostic);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(await readdir(dirname(file))).toEqual(['catalog.json']);
  });

  it('checks the physics of each existing type against an explicit Git revision', async () => {
    git('init', '-q');
    git('add', ITEM_CATALOG_FILE);
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'base',
    );
    const catalog = structuredClone(sourceCatalog);
    catalog.types['wooden-crate'].name = 'Новый ящик';
    await writeFile(file, JSON.stringify(catalog));
    expect(run('check', '--base', 'HEAD').status).toBe(0);
    catalog.types['wooden-crate'].mass += 1;
    await writeFile(file, JSON.stringify(catalog));
    const result = run('check', '--base', 'HEAD');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ITEM_INCOMPATIBLE_CHANGE types.wooden-crate');
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(catalog));
    expect(run('check', '--base', 'missing-revision').stderr).toContain('ITEM_BASE_INVALID');
    expect(run('check', '--force').status).toBe(2);
  });
});
