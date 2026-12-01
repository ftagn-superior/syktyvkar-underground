import { importLayout, readLayout } from './layout.js';
import { writeJson } from './process.js';

const [build, file, expectedSha, world, schema, allowWorldDiff, output] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!build || !file || !expectedSha || !world || !schema || !output || !url)
  throw new Error('Missing fixture importer inputs');
const { snapshot } = await readLayout(file, expectedSha, world);
const restored = await importLayout(build, snapshot, url, schema, allowWorldDiff === 'true');
await writeJson(output, restored);
