import { parseArgs } from 'node:util';
import { checkItems } from './catalog.js';
import { ItemAuthoringError } from './json.js';

const usage = 'pnpm items:check [--base <git-rev>]';
try {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'check') throw new Error('неизвестная команда');
  const { values } = parseArgs({
    args,
    options: { base: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) console.log(usage);
  else {
    const { catalog, bytes } = await checkItems(process.cwd(), values.base);
    console.log(
      `Предметы: ${Object.keys(catalog.types).length} типов проверено; каталог ${bytes} байт`,
    );
  }
} catch (error) {
  const message = (error as Error).message;
  if (error instanceof ItemAuthoringError) {
    console.error(message);
    process.exitCode = error.exitCode;
  } else {
    console.error(`ITEM_ARGUMENTS_INVALID ${message}\n${usage}`);
    process.exitCode = 2;
  }
}
