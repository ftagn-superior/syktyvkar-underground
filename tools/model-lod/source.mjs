import { add, sub, cross, dot, normal, scale, unit, check } from './math.mjs';
import { sampler } from './texture.mjs';
import { unpack, Writer } from './glb.mjs';

// Column-major glTF affine transforms. Keep origins for named rigid subtrees.
const identity = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [0, 0, 0],
];
const vector = (m, v) => add(add(scale(m[0], v[0]), scale(m[1], v[1])), scale(m[2], v[2]));
const point = (m, v) => add(vector(m, v), m[3]);
function world(parent, node) {
  let local;
  if (node.matrix) {
    check(
      node.matrix.length === 16 &&
        [3, 7, 11].every((i) => node.matrix[i] === 0) &&
        node.matrix[15] === 1,
      'Нужна аффинная матрица',
    );
    local = identity.map((_, i) => node.matrix.slice(4 * i, 4 * i + 3));
  } else {
    const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
    local = [
      [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)],
      [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)],
      [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)],
    ].map((v, i) => scale(v, node.scale?.[i] ?? 1));
    local.push(node.translation ?? [0, 0, 0]);
  }
  return local.map((v, i) => (i === 3 ? point(parent, v) : vector(parent, v)));
}

export function load(bytes, keep = [], scene, images) {
  const { doc, read } = unpack(bytes);
  check(
    !doc.animations?.length && !doc.skins?.length,
    'Нужна статическая геометрия без скелета и клипов',
  );
  check(
    (doc.extensionsRequired ?? []).every((k) =>
      ['KHR_materials_emissive_strength', 'KHR_materials_unlit', 'KHR_texture_transform'].includes(
        k,
      ),
    ),
    'Обязательное расширение не поддерживается',
  );
  const su = doc.asset.generator === 'su-world-build/static-1';
  const faces = [],
    seen = new Set(),
    parts = new Map();
  function visit(index, parent, inherited) {
    const node = doc.nodes?.[index];
    check(node && !seen.has(index), 'Повтор или пропуск узла ' + index);
    seen.add(index);
    const mesh = doc.meshes?.[node.mesh];
    const name = node.name ?? mesh?.name ?? String(index);
    const m = world(parent, node);
    const adj = [cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1])];
    const det = dot(m[0], adj[0]);
    check(Number.isFinite(det) && det !== 0, 'Вырожденное преобразование ' + name);
    let part = inherited;
    const key = keep.find((k) => k === node.name || k === mesh?.name);
    if (key) {
      check(!parts.has(key), 'Неоднозначное имя подвижной части ' + key);
      part = { name: key, pivot: m[3] };
      parts.set(key, part);
    }
    if (node.mesh !== undefined) check(mesh?.primitives?.length, 'Пустая сетка ' + name);
    for (const primitive of mesh?.primitives ?? []) {
      check(
        (primitive.mode ?? 4) === 4 && !primitive.targets,
        'Нужны треугольники без морфинга в ' + name,
      );
      const mat = doc.materials?.[primitive.material],
        pbr = mat?.pbrMetallicRoughness;
      const a = primitive.attributes;
      check(a?.POSITION !== undefined, 'Пустая сетка ' + name);
      const positions = read(a.POSITION, ['VEC3']);
      function attribute(id, types) {
        if (id === undefined) return;
        const data = read(id, types);
        check(data.length === positions.length, 'Разная длина атрибутов ' + name);
        return data;
      }
      const uv = (key) => attribute(a[key], ['VEC2']);
      const albedo = sampler(doc, images, pbr?.baseColorTexture, uv);
      const glowMap = sampler(doc, images, mat?.emissiveTexture, uv);
      const colors = attribute(a.COLOR_0, ['VEC3', 'VEC4']);
      const normals = attribute(a.NORMAL, ['VEC3']);
      const lights = attribute(a._LIGHT, ['VEC4']);
      const glow = attribute(su ? a.TEXCOORD_0 : a._GLOW, ['VEC2']);
      check(
        colors || albedo || pbr?.baseColorFactor || mat?.emissiveFactor?.some((x) => x > 0),
        'Нет цвета (baseColorFactor или COLOR_0) в ' + name,
      );
      const base = pbr?.baseColorFactor ?? [1, 1, 1, 1];
      const emission = scale(
        mat?.emissiveFactor ?? [0, 0, 0],
        mat?.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1,
      );
      check(
        base.length === 4 &&
          base.every((x) => Number.isFinite(x) && x >= 0 && x <= 1) &&
          emission.every((x) => Number.isFinite(x) && x >= 0),
        'Некорректный цвет ' + name,
      );
      const vertices = positions.map((pos, i) => {
        const texel = albedo?.(i);
        const glowTexel = glowMap?.(i);
        const rgb = emission.map((x, j) => x * (glowTexel?.[j] ?? 1));
        const c = base.map((x, j) => x * (colors?.[i][j] ?? 1) * (texel?.[j] ?? 1));
        if (mat?.alphaMode === 'MASK') c[3] = Number(c[3] >= (mat.alphaCutoff ?? 0.5));
        else if (mat?.alphaMode !== 'BLEND') c[3] = 1;
        check(
          c.every((x) => x >= 0 && x <= 1),
          'Цвет вне [0,1] в ' + name,
        );
        const n = normals && unit(scale(vector(adj, normals[i]), Math.sign(det)));
        return {
          p: point(m, pos).map(Math.fround),
          n,
          c,
          light: lights?.[i] ?? [...rgb, Number(mat?.extras?.paint === true)],
          glow: glow?.[i],
        };
      });
      const ids =
        primitive.indices === undefined
          ? vertices.map((_, i) => i)
          : read(primitive.indices, ['SCALAR']);
      check(ids.length % 3 === 0 && ids.length, 'Пустая или неполная сетка ' + name);
      for (let i = 0; i < ids.length; i += 3) {
        const v = ids.slice(i, i + 3).map((j) => vertices[j]);
        check(v.every(Boolean), 'Индекс вне сетки ' + name);
        if (det < 0) [v[1], v[2]] = [v[2], v[1]];
        const n = normal(...v.map((q) => q.p));
        check(Math.hypot(...n) > 0, 'Вырожденная грань ' + name);
        if (normals)
          check(
            v.reduce((sum, q) => sum + dot(q.n, n), 0) > 0,
            'Вывернутая грань против нормалей в ' + name,
          );
        faces.push({ v, part });
      }
    }
    for (const child of node.children ?? []) visit(child, m, part);
  }
  for (const id of doc.scenes?.[scene ?? doc.scene ?? 0]?.nodes ?? []) visit(id, identity);
  check(faces.length, 'Пустая сетка сцены');
  for (const key of keep)
    check(
      faces.some((f) => f.part?.name === key),
      'Не найдена часть ' + key,
    );
  return faces;
}

export function encode(levels) {
  const w = new Writer(),
    d = w.doc;
  d.materials.push({
    name: 'vertex',
    pbrMetallicRoughness: {
      baseColorFactor: [1, 1, 1, 1],
      metallicFactor: 0,
      roughnessFactor: 0.88,
    },
    alphaMode: levels[0].some((f) => f.v.some((q) => q.c[3] < 1)) ? 'BLEND' : 'OPAQUE',
  });
  const sizes = [];
  const previous = new Map();
  for (const [i, faces] of levels.entries()) {
    const name = ['detail', 'medium', 'far'][i],
      start = w.offset;
    const scene = { name, nodes: [] };
    d.scenes.push(scene);
    for (const [part, group] of Map.groupBy(faces, (f) => f.part)) {
      const same = previous.get(part);
      if (same && same.faces.size === group.length && group.every((f) => same.faces.has(f))) {
        scene.nodes.push(same.node);
        continue;
      }
      const pivot = part?.pivot ?? [0, 0, 0];
      const vertices = [],
        ids = new Map(),
        indices = [];
      const smooth = group.some((f) =>
        f.v.some((q) => q.n && dot(q.n, unit(normal(...f.v.map((v) => v.p)))) < 0.99999),
      );
      for (const f of group) {
        const fn = smooth && unit(normal(...f.v.map((q) => q.p)));
        for (const q of f.v) {
          const n = smooth ? (q.n ?? fn) : undefined;
          const key = [...q.p, ...q.c, ...q.light, ...(q.glow ?? []), ...(n ?? [])].join();
          if (!ids.has(key)) ids.set(key, vertices.push({ ...q, n }) - 1);
          indices.push(ids.get(key));
        }
      }
      const prim = w.primitive(
        vertices.map((q) => sub(q.p, pivot)),
        indices,
      );
      const a = prim.attributes;
      a.COLOR_0 = w.attribute(
        vertices.map((q) => q.c.map((v) => Math.round(v * 65535))),
        'VEC4',
        5123,
        true,
      );
      if (smooth)
        a.NORMAL = w.attribute(
          vertices.map((q) => q.n),
          'VEC3',
        );
      if (vertices.some((q) => q.light.some(Boolean)))
        a._LIGHT = w.attribute(
          vertices.map((q) => q.light),
          'VEC4',
        );
      if (vertices.some((q) => q.glow))
        a._GLOW = w.attribute(
          vertices.map((q) => q.glow ?? [0, 0]),
          'VEC2',
        );
      const mesh = d.meshes.push({ name: part?.name ?? name, primitives: [prim] }) - 1;
      const node = d.nodes.push({ mesh, name: part?.name ?? name, translation: pivot }) - 1;
      scene.nodes.push(node);
      previous.set(part, { faces: new Set(group), node });
    }
    sizes.push(w.offset - start);
  }
  return { bytes: w.finish(), sizes };
}
