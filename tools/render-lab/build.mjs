import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
const run = (file, ...args) => execFileSync(file, args, { stdio: 'inherit' });
if (!existsSync('node_modules/.bin/tsx')) run('pnpm', 'install', '--frozen-lockfile');
if (!process.argv.includes('--reuse-world')) run('pnpm', 'world:build');
for (const file of ['bake', 'tracks'])
  run(process.execPath, '--import', 'tsx', 'tools/render-lab/' + file + '.ts');
