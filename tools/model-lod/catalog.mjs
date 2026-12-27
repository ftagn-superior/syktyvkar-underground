import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { generateFootprint } from '../world-build/src/city.ts';
import { generateKit } from '../world-build/src/kit.ts';
import { encodeStaticGlb } from '../world-build/src/glb.ts';

// Use the same GLB encoder for tree recipes too. In the actual world they
// travel as instance templates, so there is no corresponding GLB on disk.
export function catalog() {
  const root = resolve(import.meta.dirname, '../../content/buildings/ring-block');
  const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const theatre = 'osm-way-146724915';
  const candidates = [];
  for (const [id, path] of Object.entries(json(join(root, 'catalog.json')).assets)) {
    const { source, metadata } = json(join(root, path));
    if (source.kind !== 'kit' && id !== theatre) continue;
    const recipe = json(join(root, dirname(path), source.file));
    const { parts } = (source.kind === 'kit' ? generateKit : generateFootprint)(id, recipe);
    const triangles = parts.reduce((sum, p) => sum + p.indices.length / 3, 0);
    candidates.push({ id, title: metadata.name, bytes: encodeStaticGlb(parts), triangles });
  }
  candidates.sort((a, b) => b.triangles - a.triangles || (a.id < b.id ? -1 : 1));
  const required = [
    theatre,
    'trudovaya-slava',
    candidates.find((c) => c.id.startsWith('bus-stop-')).id,
  ];
  return [
    ...candidates.filter((c) => required.includes(c.id)),
    ...candidates.filter((c) => !required.includes(c.id)),
  ].slice(0, 10);
}
