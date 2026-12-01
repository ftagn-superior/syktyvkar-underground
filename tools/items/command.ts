import { parseArgs } from 'node:util';
import { checkItems } from './catalog.js';
import { ItemAuthoringError } from './json.js';

const usage = [
  'pnpm items:check [--base <git-rev>]',
  'pnpm items:sync [--dry-run] [--base <git-rev>]',
].join('\n');
try {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'check' && command !== 'sync') throw new Error('неизвестная команда');
  const options = {
    base: { type: 'string' },
    help: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  } as const;
  const { values } = parseArgs({
    args,
    options,
  });
  if (command === 'check' && values['dry-run'] !== undefined)
    throw new Error('items:check не принимает --dry-run');
  if (values.help) console.log(usage);
  else if (command === 'check') {
    const { catalog, bytes } = await checkItems(process.cwd(), values.base);
    console.log(
      `Предметы: ${Object.keys(catalog.types).length} типов проверено; каталог ${bytes} байт`,
    );
  } else
    console.log(
      await (
        await import('./sync.js')
      ).syncItems(process.cwd(), {
        base: values.base,
        dryRun: values['dry-run'],
      }),
    );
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
