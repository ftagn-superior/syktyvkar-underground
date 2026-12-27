import { Writer } from './glb.mjs';
import { linear, normal, dot, sub, scale } from './math.mjs';

// Metres, +X forward, +Y up, axles parallel to Z. All shapes authored here.
const specs = [
  ['saloon', 'Седан', '#c95739', 4.58, 1.81, 0.335, [-1.4, 1.38]],
  ['estate', 'Универсал', '#538d85', 4.84, 1.89, 0.36, [-1.52, 1.44]],
  ['bus', 'Городской автобус', '#e3a23c', 11.2, 2.52, 0.51, [-3.4, 3.31]],
  ['coach', 'Пассажирский вагон', '#397e76', 20, 3.04, 0.47, [-7.85, -5.7, 5.7, 7.85]],
  ['engine', 'Тепловоз', '#b74e36', 15.8, 3.1, 0.53, [-6.33, -4.24, 4.24, 6.33]],
];
const palette = {
  rubber: '#282830',
  rim: '#bdc3bd',
  dark: '#393b40',
  trim: '#f1e4c9',
  glass: '#304752',
  head: '#ffecaf',
  tail: '#a63726',
  amber: '#ec8b28',
  seat: '#785746',
};

function vehicle([id, title, paint, length, width, r, axles]) {
  const rail = id === 'coach' || id === 'engine',
    car = id === 'saloon' || id === 'estate';
  const half = length / 2,
    side = width / 2;
  const w = new Writer(),
    d = w.doc,
    keep = [];
  d.scenes.push({ nodes: [] });
  const materials = {};
  for (const [name, hex] of Object.entries({ paint, ...palette })) {
    const c = linear(hex),
      glass = name === 'glass';
    materials[name] =
      d.materials.push({
        name,
        extras: { paint: name === 'paint' },
        pbrMetallicRoughness: {
          baseColorFactor: [...c, glass ? 0.78 : 1],
          roughnessFactor: glass ? 0.26 : 0.86,
          metallicFactor: 0,
        },
        ...(glass ? { alphaMode: 'BLEND' } : {}),
        ...(['head', 'tail', 'amber'].includes(name) ? { emissiveFactor: scale(c, 0.64) } : {}),
      }) - 1;
  }
  let batches = new Map();
  function finish(name, translation = [0, 0, 0]) {
    const primitives = [];
    for (const [m, { positions, indices }] of batches)
      primitives.push(w.primitive(positions, indices, materials[m]));
    const mesh = d.meshes.push({ name, primitives }) - 1;
    d.scenes[0].nodes.push(d.nodes.push({ name, mesh, translation }) - 1);
    batches = new Map();
  }
  // Loft convex sections. Share indices at the creases and let the viewer
  // derive face normals. Authoring inputs use multiple materials per node.
  function loft(material, sections, inside) {
    if (!batches.has(material)) batches.set(material, { positions: [], indices: [] });
    const { positions, indices } = batches.get(material);
    const rings = sections.map((ring) => ring.map((p) => positions.push(p) - 1));
    function poly(ids) {
      const [a, b, c] = ids.map((i) => positions[i]);
      if (dot(normal(a, b, c), sub(a, inside)) < 0) ids.reverse();
      for (let j = 2; j < ids.length; j++) indices.push(ids[0], ids[j - 1], ids[j]);
    }
    for (let k = 1; k < rings.length; k++) {
      const a = rings[k - 1],
        b = rings[k];
      for (let i = 0; i < a.length; i++) {
        const j = (i + 1) % a.length;
        poly([a[i], a[j], b[j], b[i]]);
      }
    }
    poly(rings[0]);
    poly(rings.at(-1));
  }
  function shell(m, levels, cut) {
    const sections = levels.map(([y, x0, x1, z]) => [
      [x0 + cut, y, -z],
      [x1 - cut, y, -z],
      [x1, y, -z + cut],
      [x1, y, z - cut],
      [x1 - cut, y, z],
      [x0 + cut, y, z],
      [x0, y, z - cut],
      [x0, y, -z + cut],
    ]);
    const [, a, b] = levels[0];
    loft(m, sections, [(a + b) / 2, (levels[0][0] + levels.at(-1)[0]) / 2, 0]);
  }
  function box(m, x, y, z, l, h, b) {
    loft(
      m,
      [-1, 1].map((t) =>
        [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ].map(([i, j]) => [x + (l * i) / 2, y + (t * h) / 2, z + (b * j) / 2]),
      ),
      [x, y, z],
    );
  }
  function lamps(x, y, s, carSize) {
    const a = carSize ? 0.12 : 0.23;
    for (const t of [-1, 1]) {
      box('dark', x, y, t * s, 0.065, a * 1.35, 0.43);
      box(x > 0 ? 'head' : 'tail', x + Math.sign(x) * 0.04, y, t * s, 0.048, a, 0.32);
      box('amber', x + Math.sign(x) * 0.04, y, t * (s + 0.18), 0.05, a, 0.035);
    }
  }
  const both = [-1, 1];
  if (car) {
    const wagon = id === 'estate',
      rear = wagon ? -2.17 : -1.64,
      top = wagon ? 1.545 : 1.425;
    shell(
      'paint',
      [
        [0.265, -half + 0.11, half - 0.1, side - 0.08],
        [0.43, -half, half, side],
        [0.765, -half, half, side],
        [0.9, -half + 0.12, half - 0.22, side - 0.045],
      ],
      0.12,
    );
    shell(
      'glass',
      [
        [0.885, rear, 1.18, side - 0.06],
        [top - 0.047, wagon ? -2 : -1.09, 0.51, side - 0.181],
      ],
      0.09,
    );
    shell(
      'paint',
      [
        [top - 0.056, wagon ? -2.01 : -1.1, 0.52, side - 0.173],
        [top, wagon ? -1.92 : -1, 0.43, side - 0.21],
      ],
      0.115,
    );
    box('dark', -0.31, 0.29, 0, 3.82, 0.22, 1.41);
    box('dark', half, 0.56, 0, 0.03, 0.19, 0.79);
    for (const t of both) {
      box('dark', t * half, 0.406, 0, 0.065, 0.09, width - 0.3);
      lamps(t * (half - 0.015), 0.687, side - 0.335, true);
      box('dark', 0, 0.368, t * (side - 0.006), length - 0.32, 0.055, 0.04);
      box('trim', 0, 0.855, t * (side - 0.022), length - 0.46, 0.026, 0.03);
      box('dark', -0.33, 1.126, t * (side - 0.119), 0.095, 0.49, 0.055);
      box('paint', 0.827, 0.976, t * (side + 0.029), 0.204, 0.098, 0.179);
      box('dark', 0.798, 0.922, t * side, 0.087, 0.078, 0.115);
      for (const x of [-1.23, -0.161]) box('trim', x, 0.766, t * side, 0.167, 0.033, 0.026);
      for (const x of [-0.88, 0.18]) {
        box('seat', x, 1.008, t * 0.394, 0.145, 0.32, 0.475);
        box('dark', x, 1.204, t * 0.394, 0.124, 0.159, 0.248);
      }
      if (wagon) {
        box('dark', -1.42, 1.177, t * (side - 0.118), 0.08, 0.56, 0.05);
        box('dark', -0.75, top + 0.035, t * 0.562, 2.07, 0.08, 0.048);
      }
    }
    for (let k = 0; k < 4; k++) box('trim', half + 0.023, 0.51 + k * 0.035, 0, 0.009, 0.009, 0.715);
  } else {
    const engine = id === 'engine',
      floor = rail ? 1.05 : 0.45,
      waist = rail ? 2.16 : 1.42,
      top = rail ? 3.77 : 3.09;
    const front = half - 0.04,
      rear = -front;
    shell(
      'paint',
      [
        [floor, -half, half, side - 0.049],
        [waist, -half, half, side],
      ],
      0.135,
    );
    box('dark', 0, floor - 0.06, 0, length - 0.6, 0.27, width - 0.68);
    box('trim', 0, waist - 0.131, 0, length + 0.026, 0.16, width + 0.025);
    shell(
      'glass',
      [
        [waist - 0.01, rear, front, side - 0.017],
        [top - 0.17, rear + 0.049, front - 0.115, side - 0.07],
      ],
      0.115,
    );
    shell(
      'trim',
      [
        [top - 0.205, -half, half, side],
        [top, -half + 0.12, half - 0.16, side - 0.185],
      ],
      0.101,
    );
    const count = engine ? 7 : rail ? 12 : 7;
    const pitch = (length - 0.52) / count;
    for (const t of both) {
      lamps(t * half, waist - 0.5, side - 0.38, false);
      box('dark', t * half, floor + 0.1, 0, 0.114, 0.19, width - 0.23);
      box(
        'paint',
        t * (half - 0.081),
        (waist + top) / 2 - 0.09,
        0,
        0.112,
        top - waist - 0.15,
        0.106,
      );
      if (rail) {
        box('dark', t * (half + 0.173), 0.892, 0, 0.788, 0.223, 0.275);
        box('dark', t * 4, 0.862, 0, 2.515, 0.428, 2.02);
        box('rim', t * 3.1, top + 0.081, 0, 1.107, 0.203, 1.46);
      }
      for (let i = 0; i <= count; i++) {
        const x = rear + 0.22 + i * pitch;
        box(
          'paint',
          x,
          (waist + top) / 2 - 0.1,
          t * (side - 0.048),
          rail ? 0.277 : 0.095,
          top - waist - 0.154,
          0.115,
        );
        if (i === count) continue;
        const door = rail ? i === 0 || i === count - 1 : i === 0 || i === 3 || i === 6;
        if (door) {
          box(
            'dark',
            x + pitch / 2,
            floor + (top - floor) / 2 - 0.045,
            t * side,
            0.06,
            top - floor - 0.14,
            0.035,
          );
          box('rim', x + pitch / 2, waist - 0.53, t * (side + 0.033), pitch * 0.34, 0.044, 0.039);
        }
        box('seat', x + 0.27, waist + 0.04, t * 0.715, 0.161, 0.46, 0.59);
      }
    }
    if (engine) {
      box('paint', 0, 2.864, 0, length - 4.34, 1.434, width - 0.038);
      for (const t of both) {
        box('dark', 0, 2.917, t * side, 7.6, 0.862, 0.067);
        for (let i = -16; i <= 16; i++)
          box('rim', i * 0.223, 2.92, t * (side + 0.053), 0.043, 0.819, 0.064);
        box('head', t * (half - 0.1), top - 0.311, 0, 0.186, 0.203, 0.501);
      }
      box('dark', 0, top + 0.16, 0, 2.22, 0.342, 1.47);
    } else if (!rail) box('trim', -0.98, top + 0.1, 0, 2.34, 0.213, 1.35);
  }
  finish('body');
  for (const [i, x] of axles.entries())
    for (const t of both) {
      const name = 'wheel-' + (i + 1) + (t > 0 ? '-l' : '-r');
      keep.push(name);
      // Concentric turned tyre, bead, pressed rim, hub and off-axis fasteners.
      // Small bevels catch the sun at close range. The profile is convex.
      function turned(m, profile, sides = 48, u = 0, v = 0) {
        const rings = profile.map(([z, radius]) =>
          Array.from({ length: sides }, (_, j) => {
            const angle = (2 * Math.PI * j) / sides;
            return [
              r * (u + radius * Math.cos(angle)),
              r * (v + radius * Math.sin(angle)),
              t * z * r,
            ];
          }),
        );
        loft(m, rings, [u * r, v * r, (t * r * (profile[0][0] + profile.at(-1)[0])) / 2]);
      }
      turned(
        rail ? 'dark' : 'rubber',
        [
          [-0.348, 0.86],
          [-0.332, 0.93],
          [-0.292, 0.974],
          [-0.21, 1],
          [0.21, 1],
          [0.292, 0.974],
          [0.332, 0.93],
          [0.348, 0.86],
        ],
        64,
      );
      turned(
        'rim',
        [
          [0.324, 0.681],
          [0.36, 0.681],
          [0.395, 0.65],
          [0.42, 0.552],
        ],
        48,
      );
      turned(
        'dark',
        [
          [0.409, 0.52],
          [0.431, 0.495],
        ],
        40,
      );
      turned(
        'rim',
        [
          [0.417, 0.312],
          [0.458, 0.302],
          [0.48, 0.254],
        ],
        32,
      );
      for (let k = 0; k < 6; k++) {
        const a = (Math.PI * k) / 3;
        turned(
          'trim',
          [
            [0.424, 0.049],
            [0.459, 0.049],
            [0.466, 0.039],
          ],
          8,
          0.397 * Math.sin(a),
          0.397 * Math.cos(a),
        );
      }
      box('trim', 0.138 * r, 0.035 * r, t * 0.48 * r, 0.135 * r, 0.07 * r, 0.023 * r);
      finish(name, [x, r, t * (rail ? 0.808 : side - 0.142 * r)]);
    }
  return { id, title, keep, bytes: w.finish() };
}
export const vehicles = () => specs.map(vehicle);
