import { cp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { WORLD_FORMAT_VERSION, type WorldSource } from '../../packages/contracts/src/index.js';

// These recipes and placements come from the historical flat world at 6496cfe1.
// The live release combines the expanded cells with a different ground recipe.
let legacy: Promise<Map<string, string>> | undefined;
function flatRingSources(): Promise<Map<string, string>> {
  return (legacy ??= readFile('tests/fixtures/static-extraction/flat-ring-source.json.gz').then(
    (bytes) => {
      const snapshot: { revision: string; files: Record<string, string> } = JSON.parse(
        gunzipSync(bytes).toString('utf8'),
      );
      if (snapshot.revision !== '6496cfe16465bf07fd03cfcace4644e1dfde21d5')
        throw new Error('Unexpected flat ring-block fixture revision');
      const files = Object.entries(snapshot.files);
      for (const [file] of files)
        if (
          !/^content\/(?:buildings|worlds)\/ring-block\/.+\.json$/.test(file) ||
          file.split('/').includes('..')
        )
          throw new Error(`Invalid flat ring-block fixture path: ${file}`);
      return new Map(files);
    },
  ));
}

export async function readFlatRingSource(path: string): Promise<Buffer> {
  const data = (await flatRingSources()).get(path);
  return data === undefined ? readFile(path) : Buffer.from(data);
}

export async function prepareFlatRingSource(root: string): Promise<string> {
  const source = resolve('content');
  const ignored = new Set([
    join(source, 'sources'),
    join(source, 'worlds/ring-block/extraction.json'),
  ]);
  await cp(source, join(root, 'content'), {
    recursive: true,
    filter: (path) => !ignored.has(path),
  });
  for (const [path, data] of await flatRingSources()) await writeFile(join(root, path), data);
  const worldFile = join(root, 'content/worlds/ring-block/world.json');
  const world: WorldSource = JSON.parse(await readFile(worldFile, 'utf8'));
  world.formatVersion = WORLD_FORMAT_VERSION;
  world.graphicsPolicy = 'two-level';
  await writeFile(worldFile, JSON.stringify(world));
  return worldFile;
}
