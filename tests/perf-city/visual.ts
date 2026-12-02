import type { Page } from 'playwright';
import { join } from 'node:path';
import type { CameraSample } from './metrics.js';
import { delay } from './process.js';

type Capture = {
  image: Buffer;
  camera: CameraSample;
  atMs: number;
  requestedMs: number;
  file: string;
};

export async function captureTurnVisuals(
  page: Page,
  out: string,
  name: string,
  duration: number,
  cameraSample: () => Promise<CameraSample>,
  signal: AbortSignal,
) {
  const captures: Capture[] = [];
  const start = performance.now();
  for (const [label, requestedMs] of [
    ['end', 0],
    ['300ms', 300],
    ['1000ms', 1000],
    ['settled', duration],
  ] as const) {
    await delay(start + requestedMs - performance.now(), signal);
    const camera = await cameraSample();
    const atMs = performance.now() - start;
    const file = `${name}-${label}.png`;
    const image = await page.screenshot({ path: join(out, file), timeout: 20_000 });
    captures.push({ image, camera, atMs, requestedMs, file });
  }
  return captures;
}

export async function checkTurnVisuals(page: Page, captures: Capture[]) {
  const reference = captures.at(-1)!;
  const images = await page.evaluate(
    async (images) => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 68;
      const context = canvas.getContext('2d')!;
      const pixels = [];
      for (const image of images) {
        const bytes = Uint8Array.from(atob(image), (letter) => letter.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        // Exclude the screen edges and HUD. Sample the center and foreground so normal FP sky
        // doesn't dominate the classification.
        context.drawImage(
          bitmap,
          bitmap.width * 0.15,
          bitmap.height * 0.33,
          bitmap.width * 0.7,
          bitmap.height * 0.53,
          0,
          0,
          canvas.width,
          canvas.height,
        );
        bitmap.close();
        pixels.push(Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data));
      }
      return pixels;
    },
    captures.map(({ image }) => image.toString('base64')),
  );
  const settled = images.at(-1)!;
  return captures.map(({ file, camera, atMs, requestedMs }, i) => {
    const rgb = Number.parseInt(camera.backdrop.slice(1), 16);
    const backdrop = [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
    const data = images[i];
    let background = 0,
      changed = 0,
      dominant = 0;
    const histogram = new Map<number, number>();
    for (let j = 0; j < data.length; j += 4) {
      const [r, g, b] = [data[j], data[j + 1], data[j + 2]];
      if (
        Math.max(Math.abs(r - backdrop[0]), Math.abs(g - backdrop[1]), Math.abs(b - backdrop[2])) <=
        14
      )
        background++;
      if (
        Math.max(
          Math.abs(r - settled[j]),
          Math.abs(g - settled[j + 1]),
          Math.abs(b - settled[j + 2]),
        ) > 25
      )
        changed++;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const total = (histogram.get(key) ?? 0) + 1;
      histogram.set(key, total);
      dominant = Math.max(dominant, total);
    }
    const count = data.length / 4;
    const angleDelta = camera.azimuth - reference.camera.azimuth;
    return {
      file,
      atMs,
      requestedMs,
      camera,
      samePose:
        Math.abs(Math.atan2(Math.sin(angleDelta), Math.cos(angleDelta))) < 0.02 &&
        Math.abs(camera.pitch - reference.camera.pitch) < 0.02,
      backdropFraction: background / count,
      dominantColorFraction: dominant / count,
      differentFromSettled: changed / count,
      possibleBlankFrame: Math.max(background, dominant) / count >= 0.9,
    };
  });
}
