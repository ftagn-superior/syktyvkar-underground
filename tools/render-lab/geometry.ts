import { treeTemplate } from '../../apps/client/src/rendering/tree-geometry';
import type { TreeRenderRecipe } from '../../packages/contracts/src/index';
import { inspectStaticGlb } from '../../packages/terrain-build/src/glb';

export type Part = {
  positions: ArrayLike<number>;
  normals: ArrayLike<number>;
  colors?: ArrayLike<number>;
  indices: ArrayLike<number>;
  factor: number[];
  blend: boolean;
};

// Intentionally limited to the packed accessors emitted by encodeStaticGlb.
// Reject other profiles instead of silently losing transforms or textures.
export function partsFromGlb(bytes: Buffer<ArrayBuffer>, asset: string): Part[] {
  const { document: doc } = inspectStaticGlb(bytes, asset);
  if (
    doc.asset.generator !== 'su-world-build/static-1' ||
    doc.textures?.length ||
    doc.nodes.some(
      (n: Record<string, unknown>) =>
        n.matrix || n.rotation || n.scale || n.translation || n.children,
    )
  )
    throw Error('Unsupported GLB: ' + asset);
  const bin = bytes.byteOffset + 28 + bytes.readUInt32LE(12);
  function accessor(id: number, index = false) {
    const a = doc.accessors[id],
      v = doc.bufferViews[a.bufferView];
    const length = a.count * (index ? 1 : 3);
    if (
      v.byteStride ||
      a.sparse ||
      a.byteOffset ||
      a.componentType !== (index ? 5125 : 5126) ||
      a.type !== (index ? 'SCALAR' : 'VEC3') ||
      length * 4 !== v.byteLength
    )
      throw Error('Unsupported accessor: ' + asset);
    return new (index ? Uint32Array : Float32Array)(
      bytes.buffer,
      bin + (v.byteOffset ?? 0),
      length,
    );
  }
  const parts: Part[] = [];
  for (const node of doc.nodes)
    for (const p of doc.meshes[node.mesh].primitives) {
      const { POSITION, NORMAL, COLOR_0 } = p.attributes;
      const material = doc.materials[p.material];
      if (!['OPAQUE', 'BLEND'].includes(material.alphaMode ?? 'OPAQUE'))
        throw Error('Alpha mode: ' + asset);
      parts.push({
        positions: accessor(POSITION),
        normals: accessor(NORMAL),
        colors: COLOR_0 === undefined ? undefined : accessor(COLOR_0),
        factor: material.pbrMetallicRoughness.baseColorFactor,
        indices: accessor(p.indices, true),
        blend: material.alphaMode === 'BLEND',
      });
    }
  return parts;
}

// Evaluate TreeMaterial's two crown profiles and oriented trunk in local space.
export function treePart(t: TreeRenderRecipe): Part {
  const {
    positions: p,
    normals: n,
    colors,
    indices,
    parts,
  } = treeTemplate(t.crownColor, t.trunkColor, t.foliage);
  const [a, b] = t.crowns,
    [w, h, d, yaw] = t.trunk;
  const c = Math.cos(yaw),
    s = Math.sin(yaw);
  const rgb = [];
  for (let i = 0; i < parts.length; i++) {
    const k = 3 * i;
    rgb.push(colors[4 * i], colors[4 * i + 1], colors[4 * i + 2]);
    if (parts[i] === 2) {
      const x = p[k] * w,
        z = p[k + 2] * d,
        nx = n[k],
        nz = n[k + 2];
      p[k] = c * x + s * z;
      p[k + 1] = p[k + 1] * h + t.trunkBase;
      p[k + 2] = -s * x + c * z;
      n[k] = c * nx + s * nz;
      n[k + 2] = -s * nx + c * nz;
    } else if (t.foliage === 'broadleaf') {
      const r = Math.max(a[0], a[1], b[0], b[1]),
        height = b[2] + b[3] - a[2];
      p[k] *= r;
      p[k + 1] = a[2] + p[k + 1] * height;
      p[k + 2] *= r;
      n[k] /= r;
      n[k + 1] /= height;
      n[k + 2] /= r;
    } else {
      const [bottom, top, base, height] = t.crowns[parts[i]];
      const r = bottom + (top - bottom) * p[k + 1];
      p[k] *= r;
      p[k + 2] *= r;
      p[k + 1] = base + p[k + 1] * height;
      if (Math.abs(n[k + 1]) < 0.5) n[k + 1] = ((bottom - top) * Math.cos(Math.PI / 7)) / height;
    }
  }
  return { positions: p, normals: n, indices, colors: rgb, factor: [1, 1, 1, 1], blend: false };
}
