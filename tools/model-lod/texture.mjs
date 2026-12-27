import { check } from './math.mjs';
import { unpack } from './glb.mjs';

// Decode embedded images only, with the same Chrome already used by the
// stand. Plain vertex/factor models need neither a browser nor a display.
export async function textures(bytes) {
  const { doc } = unpack(bytes);
  const wanted = new Set();
  for (const mat of doc.materials ?? []) {
    for (const ref of [mat.pbrMetallicRoughness?.baseColorTexture, mat.emissiveTexture]) {
      if (!ref) continue;
      const source = doc.textures?.[ref.index]?.source;
      check(Number.isInteger(source), 'Нет изображения текстуры');
      wanted.add(source);
    }
  }
  const images = new Map();
  if (!wanted.size) return images;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const offset = 28 + bytes.readUInt32LE(12);
    for (const source of wanted) {
      const image = doc.images?.[source],
        v = doc.bufferViews?.[image?.bufferView],
        start = v?.byteOffset ?? 0;
      check(
        ['image/png', 'image/jpeg'].includes(image?.mimeType) &&
          v?.buffer === 0 &&
          Number.isSafeInteger(start) &&
          start >= 0 &&
          v.byteLength > 0 &&
          start + v.byteLength <= doc.buffers[0].byteLength,
        'Нужна встроенная текстура PNG или JPEG',
      );
      const data = bytes.subarray(offset + start, offset + start + v.byteLength).toString('base64');
      const decoded = await page.evaluate(
        async ({ data, type }) => {
          const blob = new Blob([Uint8Array.fromBase64(data)], { type });
          const image = await createImageBitmap(blob, {
            colorSpaceConversion: 'none',
            premultiplyAlpha: 'none',
          });
          const { width, height } = image;
          const ctx = new OffscreenCanvas(width, height).getContext('2d');
          ctx.drawImage(image, 0, 0);
          const rgba = ctx.getImageData(0, 0, width, height).data;
          image.close();
          return { width, height, pixels: new Uint8Array(rgba.buffer).toBase64() };
        },
        { data, type: image.mimeType },
      );
      images.set(source, { ...decoded, pixels: Buffer.from(decoded.pixels, 'base64') });
    }
  } finally {
    await browser.close();
  }
  return images;
}

const linear = Array.from({ length: 256 }, (_, i) => {
  const s = i / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});
function wrap(n, size, mode) {
  if (mode === 33071) return Math.max(0, Math.min(size - 1, n));
  const k = ((n % size) + size) % size;
  return mode === 33648 && Math.floor(n / size) % 2 !== 0 ? size - 1 - k : k;
}
export function sampler(doc, images, ref, uv) {
  if (!ref) return;
  const texture = doc.textures?.[ref.index];
  const image = images?.get(texture?.source);
  check(image, 'Нет данных встроенной текстуры');
  const { width, height, pixels } = image;
  const { wrapS, wrapT, magFilter } = doc.samplers?.[texture.sampler] ?? {};
  const transform = ref.extensions?.KHR_texture_transform ?? {};
  const [dx, dy] = transform.offset ?? [0, 0],
    [sx, sy] = transform.scale ?? [1, 1];
  const angle = transform.rotation ?? 0,
    c = Math.cos(angle),
    s = Math.sin(angle);
  const coords = uv('TEXCOORD_' + (transform.texCoord ?? ref.texCoord ?? 0));
  check(coords, 'Нет UV-координат для текстуры');
  function tap(x, y) {
    const j = 4 * (wrap(y, height, wrapT) * width + wrap(x, width, wrapS));
    return [linear[pixels[j]], linear[pixels[j + 1]], linear[pixels[j + 2]], pixels[j + 3] / 255];
  }
  return (i) => {
    const [u, v] = coords[i];
    const x = (dx + u * sx * c - v * sy * s) * width - 0.5,
      y = (dy + v * sy * c + u * sx * s) * height - 0.5;
    if (magFilter === 9728) return tap(Math.round(x), Math.round(y));
    const a = Math.floor(x),
      b = Math.floor(y);
    const blend = (p, q, t) => p.map((value, j) => value + (q[j] - value) * t);
    return blend(
      blend(tap(a, b), tap(a + 1, b), x - a),
      blend(tap(a, b + 1), tap(a + 1, b + 1), x - a),
      y - b,
    );
  };
}
