import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { frame, houses, type Tracks } from './camera';
import type { City } from './format';

// A changed shadow alone is insufficient. Probe each projected roof in the
// actual PNGs so an OPAQUE material that ignores alpha cannot pass unnoticed.
test('all five roofs change in the saved pictures and the original frame returns', async () => {
  const city: City = JSON.parse(await readFile('output/render-lab/city.json', 'utf8'));
  const tracks: Tracks = JSON.parse(await readFile('output/render-lab/tracks.json', 'utf8'));
  const pixels = JSON.parse(await readFile('tools/render-lab/results/pixels.json', 'utf8'));
  assert.equal(pixels.mapVersion, city.mapVersion);
  const m = frame(tracks.houses[pixels.cameras.houses]).clip;
  const entries = city.tiles.flatMap((t) => t.layers.flatMap((l) => l.entries));
  const points = houses.map((id) => {
    const b = entries.find((e) => e.entityId === id)!.bounds;
    const x = (b[0] + b[3]) / 2,
      y = b[4] - 0.5,
      z = (b[2] + b[5]) / 2;
    const clip = (i: number) => m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12];
    return [Math.floor((1 + clip(0)) * 960), Math.floor((1 - clip(1)) * 540)];
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const sample = (png: Buffer) =>
      page.evaluate(
        async ({ points, src }) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
          ctx.drawImage(image, 0, 0);
          return points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]);
        },
        { points, src: 'data:image/png;base64,' + png.toString('base64') },
      );
    for (const mode of ['0', 'A', 'B', 'C']) {
      const png = (name: string) =>
        readFile('tools/render-lab/screens/' + name + '-' + mode + '.png');
      const before = await png('before');
      assert(before.equals(await png('back')), 'restoration in ' + mode);
      const solid = await sample(before);
      const faded = await sample(await png('faded'));
      for (const [i, id] of houses.entries()) {
        assert.notDeepEqual(solid[i], faded[i], mode + ' ' + id);
      }
    }
  } finally {
    await browser.close();
  }
});
