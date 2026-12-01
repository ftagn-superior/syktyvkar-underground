import { parseArgs } from 'node:util';
import { checkItems } from './catalog.js';
import { ItemAuthoringError } from './json.js';

const usage = [
  'pnpm items:check [--base <git-rev>]',
  'pnpm items:sync [--dry-run] [--base <git-rev>]',
  'pnpm items:add --id <id> --from <id> --name <имя> [--icon <эмодзи>] [--color <#RRGGBB>]',
  '  [--size x,y,z] [--mass <кг>] [--friction <число>] [--restitution <число>] [--max-stack <целое>] [--dry-run]',
].join('\n');

const root = process.cwd();
try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'check') {
    const { values } = parseArgs({
      args,
      options: { base: { type: 'string' }, help: { type: 'boolean' } },
    });
    if (values.help) console.log(usage);
    else {
      const { catalog, bytes } = await checkItems(root, values.base);
      console.log(
        `Предметы: ${Object.keys(catalog.types).length} типов проверено; каталог ${bytes} байт`,
      );
    }
  } else if (command === 'sync') {
    const { values } = parseArgs({
      args,
      options: {
        base: { type: 'string' },
        help: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
      },
    });
    if (values.help) console.log(usage);
    else {
      const { syncItems } = await import('./sync.js');
      console.log(await syncItems(root, { base: values.base, dryRun: values['dry-run'] }));
    }
  } else if (command === 'add') {
    const { values } = parseArgs({
      args,
      options: {
        id: { type: 'string' },
        from: { type: 'string' },
        name: { type: 'string' },
        icon: { type: 'string' },
        color: { type: 'string' },
        size: { type: 'string' },
        mass: { type: 'string' },
        friction: { type: 'string' },
        restitution: { type: 'string' },
        'max-stack': { type: 'string' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    const { id, from, name } = values;
    if (values.help) console.log(usage);
    else {
      if (id === undefined || from === undefined || name === undefined)
        throw new Error('items:add требует --id, --from и --name');
      const { addItem } = await import('./add.js');
      console.log(await addItem(root, { ...values, id, from, name }));
    }
  } else throw new Error('неизвестная команда');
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
