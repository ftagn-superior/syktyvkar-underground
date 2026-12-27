import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { frame, houses, light, planes, routes, visible, type Tracks } from './camera';
import { type City, type Tile, partition, stride } from './format';
import type { Stats } from './runtime';

type Sample = Pick<Stats, 'refreshed' | 'loaded' | 'triangles' | 'calls' | 'bufferBytes'> & {
  index: number;
};
type Trial = {
  order: string[];
  tabs: Record<string, { mapVersion: string; initial: Sample }>;
  runs: { frames: Sample[][] }[];
};

// Cross-check actual draw counters against the published ranges, independently
// of the renderers. In particular a missing submesh could leave a hole while
// a pair of pictures taken before and after the edit still matched.
test('all paired frames draw exactly the recorded city including the five-house transitions', async () => {
  const tracks: Tracks = JSON.parse(await readFile('output/render-lab/tracks.json', 'utf8'));
  const city: City = JSON.parse(await readFile('output/render-lab/city.json', 'utf8'));
  for (const route of routes)
    for (const rate of [1, 4]) {
      const trial: Trial = JSON.parse(
        await readFile('tools/render-lab/results/' + route + '-x' + rate + '.json', 'utf8'),
      );
      assert.equal(trial.tabs.B.mapVersion, city.mapVersion);
      const resident = new Set<Tile>();
      let lastLight = '',
        lastFade = false;
      function check(samples: Sample[]) {
        const p = tracks[route][samples[0].index],
          f = frame(p),
          sun = light(p);
        const old = resident.size;
        for (const tile of city.tiles) {
          const [x0, , z0, x1, , z1] = tile.bounds;
          if (
            Math.hypot(Math.max(0, x0 - p.x, p.x - x1), Math.max(0, z0 - p.z, p.z - z1)) <=
            f.radius + 32
          )
            resident.add(tile);
        }
        const loaded = resident.size - old;
        const refreshed = !!loaded || lastLight !== sun.key || lastFade !== p.fade;
        lastLight = sun.key;
        lastFade = p.fade;
        const view = planes(f.clip),
          shadow = planes(sun.matrix),
          selected = new Set(p.fade ? houses : []);
        let indices = 0,
          calls = 0,
          bytes = 0;
        for (const t of resident)
          for (const layer of t.layers) {
            const { solid, faded } = partition(layer, selected);
            bytes += layer.vertices * stride + layer.indices * 4;
            if (visible(t.bounds, view)) {
              indices += layer.indices;
              calls += solid.length + faded.length;
            }
            if (refreshed && !layer.blend && visible(t.bounds, shadow)) {
              indices += layer.indices - faded.reduce((n, r) => n + r.count, 0);
              calls += solid.length;
            }
          }
        for (const [i, s] of samples.entries()) {
          assert.deepEqual(
            [s.loaded, s.refreshed, s.triangles, s.calls],
            [loaded, refreshed, indices / 3, calls],
            route + ' ' + s.index,
          );
          if (i > 0) assert.equal(s.bufferBytes, bytes);
        }
      }
      check(['A', 'B', 'C'].map((m) => trial.tabs[m].initial));
      for (const run of trial.runs)
        for (const row of run.frames) {
          check(row.slice(1, 4));
          check(row.slice(4, 7).reverse());
        }
    }
});
