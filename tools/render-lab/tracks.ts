import { readFile, writeFile } from 'node:fs/promises';
import { sampleTerrain, validateTerrainGrid } from '../../packages/contracts/src/index';
import { duration, routes, type Route, type Tracks } from './camera';

// The current release uses the 20 m north grid. Record the same keyframes
// once, before browser startup. Playback never consults a random generator or game state.
const grid = validateTerrainGrid(
  JSON.parse(await readFile('content/worlds/ring-block/terrain-north/grid.json', 'utf8')),
);
function pose(route: Route, t: number) {
  const a = Math.atan2(0.898, 0.4399);
  let angle = Math.PI / 4,
    zoom = 3;
  const distance = 75 + 7 * t;
  let x = -distance * Math.cos(a),
    z = -distance * Math.sin(a);
  if (route === 'run') {
    zoom = 0;
    angle = a;
    x += 3.8;
    z -= 1.85;
  }
  if (route === 'zoom30') zoom = 30;
  if (route === 'turn') {
    x = -55;
    z = -117;
    angle += (2 * Math.PI * t) / duration;
  }
  if (route === 'houses') {
    x = -24 + t * 0.4;
    z = -187 + t * 0.55;
    angle = Math.PI / 2;
  }
  const y = sampleTerrain(grid, x, z)!.height + (zoom ? 1 : 1.75);
  return { x, y, z, angle, zoom, fade: route === 'houses' && t >= 10 && t < 20 };
}
const tracks = {} as Tracks;
for (const route of routes)
  tracks[route] = Array.from({ length: duration * 60 + 1 }, (_, i) => pose(route, i / 60));
await writeFile('output/render-lab/tracks.json', JSON.stringify(tracks));
