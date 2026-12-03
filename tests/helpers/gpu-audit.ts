import { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';

/** Audit the live mesh graph independently of the streaming owners. */
export function auditGeometryBytes(meshes: Iterable<AbstractMesh>): number {
  const visited = new Set<object>();
  const count = (buffer: object | null, bytes: number) => {
    if (!buffer || visited.has(buffer)) return 0;
    visited.add(buffer);
    return bytes;
  };
  let total = 0;
  for (const mesh of meshes) {
    if (!(mesh instanceof Mesh) || !mesh.geometry) continue;
    for (const vertex of Object.values(mesh.geometry.getVertexBuffers() ?? {})) {
      const data = vertex.getData();
      total += count(
        vertex.getBuffer(),
        Array.isArray(data)
          ? data.length * 4
          : (data?.byteLength ?? mesh.getTotalVertices() * vertex.byteStride),
      );
    }
    const indices = mesh.getIndices();
    total += count(
      mesh.geometry.getIndexBuffer(),
      Array.isArray(indices)
        ? indices.length * 4
        : (indices?.byteLength ?? mesh.getTotalIndices() * 4),
    );
  }
  return total;
}
