import { png as encodePNG } from './compare.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Writer } from './glb.mjs';
import { textures, sampler } from './texture.mjs';
import { load } from './source.mjs';

test('bilinear samples in linear RGB, UV set, offset and wrapping', () => {
  const doc = { textures: [{ source: 0, sampler: 0 }], samplers: [{ wrapS: 33648, wrapT: 33071 }] };
  const images = new Map([[0, { width: 2, height: 1, pixels: [255, 0, 0, 255, 0, 255, 0, 0] }]]);
  const ref = {
    index: 0,
    extensions: { KHR_texture_transform: { texCoord: 1, offset: [0.25, 0] } },
  };
  const sample = sampler(doc, images, ref, (key) => {
    assert.equal(key, 'TEXCOORD_1');
    return [
      [0.25, 0],
      [1, 1],
      [-0.5, 2],
    ];
  });
  assert.deepEqual(sample(0), [0.5, 0.5, 0, 0.5]);
  assert.deepEqual(sample(1), [0, 1, 0, 0]);
  assert.deepEqual(sample(2), [1, 0, 0, 1]);
});
test('embedded PNG bakes to vertex colour and emissive RGB', async () => {
  const w = new Writer(),
    d = w.doc;
  d.scenes = [{ nodes: [0] }];
  d.nodes = [{ mesh: 0 }];
  const p = w.primitive(
    [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ],
    [0, 1, 2],
  );
  p.attributes.TEXCOORD_0 = w.attribute(
    [
      [0, 0],
      [1, 0],
      [0, 1],
    ],
    'VEC2',
  );
  d.meshes = [{ primitives: [p] }];
  d.materials = [
    {
      pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
      emissiveFactor: [0.6, 0.4, 0.2],
      emissiveTexture: { index: 0 },
    },
  ];
  const png = Buffer.from(encodePNG({ data: new Uint8Array([255, 0, 255]), size: 1 }), 'base64');
  d.textures = [{ source: 0 }];
  d.images = [{ mimeType: 'image/png', bufferView: d.bufferViews.length }];
  d.bufferViews.push({ buffer: 0, byteOffset: w.offset, byteLength: png.length });
  w.chunks.push(png, Buffer.alloc((4 - (png.length % 4)) % 4));
  w.offset += Math.ceil(png.length / 4) * 4;
  const bytes = w.finish();
  const images = await textures(bytes);
  const [f] = load(bytes, [], 0, images);
  assert.deepEqual(f.v[0].c, [1, 0, 1, 1]);
  assert.deepEqual(f.v[0].light, [0.6, 0, 0.2, 0]);
});
