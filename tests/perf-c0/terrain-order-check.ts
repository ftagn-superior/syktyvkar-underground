import type { CaptureInventory } from './capture';

export function expectedTerrainLast(commands: CaptureInventory['commands']) {
  const isOpaque0 = (command: CaptureInventory['commands'][number]) =>
    'api' in command && command.mainOpaque0;
  const opaque = commands.filter(isOpaque0);
  const sorted = [
    ...opaque.filter((command) => !('api' in command) || command.terrain !== 'terrain-near'),
    ...opaque.filter((command) => 'api' in command && command.terrain === 'terrain-near'),
  ];
  let index = 0;
  return commands.map((command) => (isOpaque0(command) ? sorted[index++] : command));
}

export function comparePixels(on: Uint8Array, off: Uint8Array, width: number, height: number) {
  let changed = 0;
  let maxChannelDelta = 0;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  const mask = new Uint8ClampedArray(on.length);
  for (let i = 0; i < on.length; i += 4) {
    let delta = 0;
    for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(on[i + c] - off[i + c]));
    if (!delta) continue;
    const x = (i / 4) % width;
    const y = height - 1 - Math.floor(i / 4 / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    changed++;
    maxChannelDelta = Math.max(maxChannelDelta, delta);
    const pixel = 4 * (y * width + x);
    mask[pixel] = mask[pixel + 2] = mask[pixel + 3] = 255;
  }
  const bounds = changed > 0 ? { left, top, right, bottom } : null;
  let diffPng: string | null = null;
  if (bounds) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')!.putImageData(new ImageData(mask, width, height), 0, 0);
    diffPng = canvas.toDataURL('image/png');
  }
  return { changed, maxChannelDelta, bounds, pixels: width * height, diffPng };
}
