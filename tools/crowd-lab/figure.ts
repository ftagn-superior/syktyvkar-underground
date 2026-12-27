import { Joint as J } from './motion';

// RGBA texels. Alpha collapses optional details to one point in the vertex shader.
enum Paint {
  Shape,
  Face,
  Jacket,
  Trim,
  Pants,
  Shoes,
  Sole,
  Hair,
  Bob,
  Visor,
  Wool,
  Scarf,
  Sleeve,
  Hand,
  Bag,
  Buckle,
  Ink,
  Mouth,
  Phone,
  Zip,
  Pocket,
  Tuft,
  Pom,
  Count,
}
export const paletteWidth = Paint.Count;
const jackets = [
  '526d91',
  'c36a49',
  'edbc56',
  '437d73',
  'b65968',
  '8d7098',
  '899557',
  'e4c69f',
  '364960',
  '90a9ac',
  '8e4838',
  '53655e',
  'd68580',
  '526fa1',
  'a7684b',
  'ede0c9',
];
const pants = ['374864', '67574e', '444551', '496587', '867764', '344f4c', '65465a', '878483'];
const accessories = [
  '9f4338',
  'dec081',
  '446058',
  '43374c',
  'e1ddd2',
  '374969',
  'c88242',
  '874066',
];
const hair = ['473329', '2d2929', '9e5633', 'dbab66', '776058', '644331', 'bdb6ad', 'b57e4a'];
const skin = ['ebba91', 'f7cda5', 'c98c67', 'e6ae89', 'f4c49e', 'bc805e', 'e4a57b', '985f47'];

export function look(index: number, winter: boolean) {
  const height = 0.92 + ((index * 13 + 3) % 17) * 0.01;
  const broad = (index * 7) % 11 < 5;
  const style = (index * 7 + Math.floor(index / 5)) % 5;
  const hat = winter || style === 1;
  const r = (index * 37 + Math.floor(index / 8) * 11) % 97;
  const coat =
    jackets[(index * 7 + Math.floor(index / 16) * 3 + (winter ? 7 : 0)) % jackets.length];
  const accent = accessories[(r + 3) % 8];
  const head = hat ? accent : hair[(r * 3 + 2) % 8];
  const trousers = pants[(index * 3 + Math.floor(index / 7)) % 8];
  const face = skin[r % 8];
  const backpack = (index * 13) % 19 < 8;
  return { height, broad, style, hat, coat, accent, head, trousers, face, backpack };
}

export function wardrobe(count: number, winter: boolean) {
  const data = new Float32Array(count * paletteWidth * 4);
  for (let i = 0; i < count; i++) {
    const { height, broad, style, hat, coat, accent, head, trousers, face, backpack } = look(
      i,
      winter,
    );
    const offset = i * paletteWidth * 4;
    data.set(
      [height, (broad ? 1.09 : 0.91) * (winter ? 1.06 : 1), winter ? 1.15 : 1, hat ? 1.12 : 1],
      offset,
    );
    function paint(key: Paint, hex: string, visible = true, light = 1) {
      const color = parseInt(hex, 16);
      data.set(
        [
          ((color >> 16) * light) / 255,
          (((color >> 8) & 255) * light) / 255,
          ((color & 255) * light) / 255,
          +visible,
        ],
        offset + key * 4,
      );
    }
    paint(Paint.Face, face);
    paint(Paint.Jacket, coat);
    paint(Paint.Trim, style === 3 ? accent : coat, true, 0.78);
    paint(Paint.Pants, trousers);
    paint(Paint.Shoes, winter ? '463938' : i % 2 ? 'e8e2d4' : accent);
    paint(Paint.Sole, winter ? '302d32' : 'd0cfc5');
    paint(Paint.Hair, head);
    paint(Paint.Tuft, head, !hat && style === 0, 0.94);
    paint(Paint.Pom, accent, winter && i % 3 !== 1, 1.08);
    paint(Paint.Bob, head, !hat && (style === 2 || style === 4), 0.94);
    paint(Paint.Visor, head, !winter && hat);
    paint(Paint.Wool, head, winter, 0.74);
    paint(Paint.Scarf, accessories[(i + 2) % 8], winter);
    paint(Paint.Sleeve, winter || style === 0 ? coat : face);
    paint(Paint.Hand, winter ? accent : face);
    paint(Paint.Bag, accessories[(i * 3 + 5) % 8], backpack, 0.84);
    paint(Paint.Buckle, 'd2a15f', backpack);
    paint(Paint.Ink, '332728');
    paint(Paint.Mouth, '934e3d');
    paint(Paint.Phone, '243449');
    paint(Paint.Zip, 'e3ded2', winter || style === 0);
    paint(Paint.Pocket, coat, winter || style === 3, 0.79);
  }
  return data;
}

type Ring = [y: number, halfWidth: number, halfDepth: number, z?: number];

/** One indexed surface per LOD. Local vertices carry a rigid joint and a palette column. */
export function figure(far: boolean) {
  const positions: number[] = [],
    indices: number[] = [],
    colors: number[] = [];
  function loft(
    joint: J,
    paint: Paint,
    x: number,
    n: number,
    rings: Ring[],
    caps: boolean | 'base' = true,
  ) {
    const start = positions.length / 3;
    for (const [y, w, d, z = 0] of rings) {
      for (let j = 0; j < n; j++) {
        const angle = ((j + 0.5) * Math.PI * 2) / n;
        const radius = 1 / Math.cos(Math.PI / n);
        positions.push(x + w * Math.sin(angle) * radius, y, z + d * Math.cos(angle) * radius);
        colors.push(joint, paint, 0, 1);
      }
    }
    const last = start + n * (rings.length - 1);
    for (let i = start; i < last; i += n)
      for (let j = 0; j < n; j++) {
        const a = i + j,
          b = i + ((j + 1) % n);
        indices.push(a, b, a + n, b, b + n, a + n);
      }
    if (caps)
      for (let j = 1; j < n - 1; j++) {
        indices.push(start, start + j + 1, start + j);
        if (caps === true) indices.push(last, last + j, last + j + 1);
      }
  }
  function box(
    joint: J,
    paint: Paint,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
  ) {
    loft(joint, paint, x, 4, [
      [y - h / 2, w / 2, d / 2, z],
      [y + h / 2, w / 2, d / 2, z],
    ]);
  }
  if (far) {
    loft(J.Body, Paint.Jacket, 0, 4, [
      [-0.056, 0.209, 0.146],
      [0.546, 0.234, 0.157],
    ]);
    loft(
      J.Head,
      Paint.Face,
      0,
      4,
      [
        [-0.227, 0.18, 0.1775],
        [0.163, 0.18, 0.1775],
      ],
      'base',
    );
    box(J.Head, Paint.Hair, 0, 0.155, -0.019, 0.419, 0.175, 0.406);
  } else {
    loft(J.Body, Paint.Jacket, 0, 8, [
      [-0.058, 0.224, 0.159],
      [0.14, 0.207, 0.151],
      [0.431, 0.239, 0.168],
      [0.525, 0.231, 0.155],
      [0.585, 0.111, 0.112],
    ]);
    loft(J.Body, Paint.Trim, 0, 8, [
      [-0.071, 0.223, 0.16],
      [-0.023, 0.226, 0.162],
    ]);
    loft(J.Body, Paint.Scarf, 0, 8, [
      [0.514, 0.181, 0.174],
      [0.606, 0.169, 0.155],
    ]);
    box(J.Body, Paint.Zip, 0, 0.248, 0.162, 0.019, 0.553, 0.02);
    loft(J.Head, Paint.Face, 0, 10, [
      [-0.223, 0.095, 0.094],
      [-0.17, 0.165, 0.161],
      [-0.09, 0.19, 0.184],
      [0.087, 0.187, 0.181],
      [0.181, 0.12, 0.12],
    ]);
    loft(J.Head, Paint.Hair, 0, 10, [
      [0.066, 0.205, 0.218, -0.011],
      [0.185, 0.203, 0.211, -0.014],
      [0.253, 0.114, 0.12, -0.014],
    ]);
    loft(J.Head, Paint.Pom, 0, 6, [
      [0.229, 0.03, 0.03, -0.014],
      [0.293, 0.066, 0.064, -0.014],
      [0.346, 0.038, 0.037, -0.014],
    ]);
    loft(J.Head, Paint.Tuft, -0.082, 6, [
      [0.017, 0.059, 0.039, 0.156],
      [0.126, 0.115, 0.083, 0.139],
    ]);
    loft(J.Head, Paint.Bob, 0, 8, [
      [-0.186, 0.221, 0.138, -0.083],
      [0.129, 0.206, 0.158, -0.061],
    ]);
    loft(J.Head, Paint.Wool, 0, 8, [
      [0.053, 0.223, 0.225, -0.014],
      [0.135, 0.227, 0.229, -0.014],
    ]);
    box(J.Head, Paint.Visor, 0, 0.084, 0.208, 0.338, 0.03, 0.177);
    for (const side of [-1, 1]) {
      box(J.Head, Paint.Ink, side * 0.072, -0.02, 0.179, 0.03, 0.046, 0.026);
      box(J.Head, Paint.Mouth, side * 0.026, -0.112, 0.179, 0.022, 0.014, 0.013);
      box(J.Body, Paint.Pocket, side * 0.126, 0.089, 0.134, 0.103, 0.084, 0.047);
      box(J.Body, Paint.Bag, side * 0.163, 0.404, 0.105, 0.046, 0.294, 0.088);
    }
    box(J.Head, Paint.Mouth, 0, -0.123, 0.173, 0.043, 0.013, 0.015);
    box(J.Body, Paint.Buckle, 0, 0.251, -0.325, 0.059, 0.075, 0.024);
    box(J.Body, Paint.Bag, 0, 0.381, -0.252, 0.366, 0.128, 0.172);
    box(J.Phone, Paint.Phone, 0, 0, 0, 0.094, 0.163, 0.022);
  }
  box(J.Body, Paint.Bag, 0, 0.25, -0.224, 0.347, 0.419, 0.192);
  for (const [thigh, arm] of [
    [J.LThigh, J.LArm],
    [J.RThigh, J.RArm],
  ]) {
    const n = far ? 4 : 6;
    loft(
      thigh,
      Paint.Pants,
      0,
      n,
      [
        [-0.366, 0.081, 0.082],
        [0.013, 0.094, 0.093],
      ],
      !far,
    );
    loft(
      thigh + 1,
      Paint.Pants,
      0,
      n,
      [
        [-0.348, 0.074, 0.079],
        [0.028, 0.078, 0.078],
      ],
      !far,
    );
    if (far) {
      box(thigh + 2, Paint.Shoes, 0, -0.033, 0.042, 0.159, 0.12, 0.252);
      box(arm, Paint.Jacket, 0, -0.101, 0, 0.169, 0.316, 0.171);
      box(arm + 1, Paint.Sleeve, 0, -0.145, 0, 0.117, 0.318, 0.127);
    } else {
      loft(thigh + 2, Paint.Shoes, 0, n, [
        [-0.072, 0.092, 0.143, 0.043],
        [0.016, 0.09, 0.135, 0.042],
        [0.05, 0.082, 0.093, 0.01],
      ]);
      loft(thigh + 2, Paint.Sole, 0, n, [
        [-0.093, 0.093, 0.146, 0.043],
        [-0.057, 0.094, 0.147, 0.043],
      ]);
      loft(arm, Paint.Jacket, 0, n, [
        [-0.243, 0.08, 0.08],
        [-0.041, 0.097, 0.098],
        [0.067, 0.067, 0.073],
      ]);
      loft(arm + 1, Paint.Sleeve, 0, n, [
        [-0.222, 0.053, 0.054],
        [0.031, 0.071, 0.073],
      ]);
      loft(arm + 1, Paint.Hand, 0, n, [
        [-0.303, 0.05, 0.048],
        [-0.207, 0.07, 0.069],
      ]);
    }
  }
  return { positions, indices, colors };
}
