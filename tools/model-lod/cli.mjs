import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { resolve, dirname, basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { check } from './math.mjs';
import { load, encode } from './source.mjs';
import { simplify } from './reduce.mjs';
import { compare } from './compare.mjs';
import { sizes } from './raster.mjs';
import { vehicles } from './vehicles.mjs';
import { textures } from './texture.mjs';
import { shells } from './topology.mjs';

const root = import.meta.dirname;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (data) => JSON.stringify(data, null, 2) + '\n';
const help = `node tools/model-lod/cli.mjs model.glb [--out file.glb] [--keep wheel,door] [--medium 2000] [--far 300]
node tools/model-lod/cli.mjs all [--medium 2000] [--far 300]
Один файл создаёт рядом с выходным GLB лист SVG и числа JSON.
Список создаёт output/source, output/*.glb, screens/*.svg и results/models.json в tools/model-lod.`;

function save(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const bytes = Buffer.from(data);
  try {
    if (readFileSync(path).equals(bytes)) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = path + '.' + process.pid + '.tmp';
  writeFileSync(temporary, bytes, { flag: 'wx' });
  renameSync(temporary, path);
}

async function processModel({ id, title, bytes, keep = [] }, limits, output, sheetPath) {
  const original = load(bytes, keep, undefined, await textures(bytes));
  const { levels, hidden } = simplify(original, limits);
  const { bytes: result, sizes: bufferBytes } = encode(levels);
  // Re-read the delivered GLB, including pivot transforms and quantization.
  const decoded = levels.map((level, i) => {
    const loaded = load(result, keep, i);
    check(level.length === loaded.length, 'Потеряны грани ' + id);
    shells(loaded);
    if (i > 0) check(loaded.length <= limits[i - 1], 'Превышен бюджет ' + id);
    return loaded;
  });
  const { sheet, summary, rows } = compare(title, decoded);
  const row = {
    id,
    title,
    keep,
    triangles: levels.map((l) => l.length),
    inputBytes: bytes.length,
    outputBytes: result.length,
    bufferBytes,
    hidden,
    inputSHA256: sha256(bytes),
    outputSHA256: sha256(result),
    summary,
    rows,
  };
  save(output, result);
  save(sheetPath, sheet);
  console.log(
    id,
    row.triangles.join(' → '),
    summary.map((m) => m.max.toFixed(2) + '%').join(' / '),
  );
  return row;
}
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      medium: { type: 'string', default: '2000' },
      far: { type: 'string', default: '300' },
      keep: { type: 'string', multiple: true },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(help);
  check(positionals.length === 1, help);
  const limits = [Number(values.medium), Number(values.far)];
  check(
    limits.every((v) => Number.isSafeInteger(v) && v > 0) && limits[1] <= limits[0],
    'Нужны целые пределы 0 < far ≤ medium',
  );
  const [file] = positionals;
  if (file === 'all') {
    check(!values.out && !values.keep, '--out и --keep задаются для одного файла');
    await import('tsx/esm');
    const { catalog } = await import('./catalog.mjs');
    const models = [];
    for (const input of [...catalog(), ...vehicles()]) {
      save(join(root, 'output/source', input.id + '.glb'), input.bytes);
      models.push(
        await processModel(
          input,
          limits,
          join(root, 'output', input.id + '.glb'),
          join(root, 'screens', input.id + '.svg'),
        ),
      );
    }
    save(join(root, 'results/models.json'), json({ limits, sizes, models }));
  } else {
    const id = basename(file, extname(file)),
      title = id;
    const output = resolve(values.out ?? join(dirname(file), id + '.lod.glb'));
    check(
      output.endsWith('.glb') && output !== resolve(file),
      'Нужен отдельный выходной файл .glb',
    );
    const prefix = output.slice(0, -4);
    const keep = (values.keep ?? []).flatMap((s) => s.split(',')).map((s) => s.trim());
    const model = await processModel(
      { id, title, keep, bytes: readFileSync(file) },
      limits,
      output,
      prefix + '.svg',
    );
    save(prefix + '.json', json({ limits, sizes, models: [model] }));
  }
}
main().catch((error) => {
  console.error('model-lod — ' + error.message);
  process.exitCode = 1;
});
