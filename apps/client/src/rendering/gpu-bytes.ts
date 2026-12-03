import { Constants } from '@babylonjs/core/Engines/constants';
import type { BaseTexture } from '@babylonjs/core/Materials/Textures/baseTexture';
import type { InternalTexture } from '@babylonjs/core/Materials/Textures/internalTexture';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import { Mesh } from '@babylonjs/core/Meshes/mesh';

/** Uncompressed payload estimate including mips and multisample resolve. */
export function texturePayloadEstimate(t: InternalTexture): number {
  const channels = [
    Constants.TEXTUREFORMAT_ALPHA,
    Constants.TEXTUREFORMAT_LUMINANCE,
    Constants.TEXTUREFORMAT_RED,
    Constants.TEXTUREFORMAT_RED_INTEGER,
  ].includes(t.format)
    ? 1
    : [
          Constants.TEXTUREFORMAT_RG,
          Constants.TEXTUREFORMAT_RG_INTEGER,
          Constants.TEXTUREFORMAT_LUMINANCE_ALPHA,
        ].includes(t.format)
      ? 2
      : [Constants.TEXTUREFORMAT_RGB, Constants.TEXTUREFORMAT_RGB_INTEGER].includes(t.format)
        ? 3
        : 4;
  const component =
    t.type === Constants.TEXTURETYPE_FLOAT ||
    t.type === Constants.TEXTURETYPE_INT ||
    t.type === Constants.TEXTURETYPE_UNSIGNED_INTEGER
      ? 4
      : t.type === Constants.TEXTURETYPE_HALF_FLOAT ||
          t.type === Constants.TEXTURETYPE_SHORT ||
          t.type === Constants.TEXTURETYPE_UNSIGNED_SHORT
        ? 2
        : 1;
  const packed =
    t.type >= 8 && t.type <= 10
      ? 2
      : t.type >= 11 && t.type <= 14
        ? 4
        : t.type === Constants.TEXTURETYPE_FLOAT_32_UNSIGNED_INT_24_8_REV
          ? 8
          : undefined;
  const depth =
    t.format === Constants.TEXTUREFORMAT_DEPTH16
      ? 2
      : t.format === Constants.TEXTUREFORMAT_DEPTH32FLOAT_STENCIL8
        ? 8
        : t.format >= Constants.TEXTUREFORMAT_DEPTH24_STENCIL8 &&
            t.format <= Constants.TEXTUREFORMAT_DEPTH24UNORM_STENCIL8
          ? 4
          : undefined;
  return (
    t.width *
    t.height *
    (t.isCube ? 6 : 1) *
    Math.max(1, t.depth) *
    (depth ?? packed ?? channels * component) *
    (t.generateMipMaps ? 4 / 3 : 1) *
    (t.samples > 1 ? t.samples + 1 : 1)
  );
}

const emptyBytes = () => ({
  vertexBytes: 0,
  indexBytes: 0,
  instanceBufferBytes: 0,
  textureBytes: 0,
});
type Allocation = { field: keyof ReturnType<typeof emptyBytes>; bytes: number };

/** A renderer registers its containers and independently allocated meshes at allocation time.
 * Instances sharing a template keep its owner alive. Buffer and texture identities also
 * deduplicate allocations across owners, including overlapping publication generations.
 */
export class GraphicsResidency {
  private readonly owners = new Map<object, Set<object>>();
  private readonly allocations = new Map<object, Allocation & { owners: number }>();
  private readonly totals = emptyBytes();
  private peakGeometryBytes = 0;
  private peakBytes = 0;

  track(owner: object, meshes: Iterable<AbstractMesh>, textures: readonly BaseTexture[] = []) {
    const next = new Map<object, Allocation>();
    for (const mesh of meshes) {
      if (!(mesh instanceof Mesh) || !mesh.geometry) continue;
      for (const vb of Object.values(mesh.geometry.getVertexBuffers() ?? {})) {
        const buffer = vb.getBuffer();
        if (!buffer || next.has(buffer)) continue;
        const data = vb.getData();
        const bytes = data
          ? Array.isArray(data)
            ? data.length * Float32Array.BYTES_PER_ELEMENT
            : data.byteLength
          : (this.allocations.get(buffer)?.bytes ??
            (buffer.capacity > 1 ? buffer.capacity : mesh.getTotalVertices() * vb.byteStride));
        next.set(buffer, {
          bytes,
          field: vb.getIsInstanced() ? 'instanceBufferBytes' : 'vertexBytes',
        });
      }
      const buffer = mesh.geometry.getIndexBuffer();
      if (!buffer || next.has(buffer)) continue;
      const data = mesh.getIndices();
      const bytes =
        data && !Array.isArray(data)
          ? data.byteLength
          : mesh.getTotalIndices() * Uint32Array.BYTES_PER_ELEMENT;
      next.set(buffer, { bytes, field: 'indexBytes' });
    }
    for (const texture of textures) {
      const buffer = texture.getInternalTexture();
      if (!buffer || next.has(buffer)) continue;
      next.set(buffer, { bytes: Math.ceil(texturePayloadEstimate(buffer)), field: 'textureBytes' });
    }
    const previous = this.owners.get(owner);
    for (const key of previous ?? []) if (!next.has(key)) this.drop(key);
    for (const [key, allocation] of next) {
      if (previous?.has(key)) continue;
      const existing = this.allocations.get(key);
      if (existing) existing.owners++;
      else {
        this.allocations.set(key, { ...allocation, owners: 1 });
        this.totals[allocation.field] += allocation.bytes;
      }
    }
    if (next.size) this.owners.set(owner, new Set(next.keys()));
    else this.owners.delete(owner);
    const { geometryBytes, totalBytes } = this.currentBytes();
    this.peakGeometryBytes = Math.max(this.peakGeometryBytes, geometryBytes);
    this.peakBytes = Math.max(this.peakBytes, totalBytes);
  }

  private drop(key: object) {
    const allocation = this.allocations.get(key)!;
    if (--allocation.owners) return;
    this.totals[allocation.field] -= allocation.bytes;
    this.allocations.delete(key);
  }

  release(owner: object) {
    for (const key of this.owners.get(owner) ?? []) this.drop(key);
    this.owners.delete(owner);
  }

  private currentBytes() {
    const { vertexBytes, indexBytes, instanceBufferBytes, textureBytes } = this.totals;
    const geometryBytes = vertexBytes + indexBytes + instanceBufferBytes;
    return { geometryBytes, totalBytes: geometryBytes + textureBytes };
  }

  bytes() {
    return {
      ...this.totals,
      ...this.currentBytes(),
      peakGeometryBytes: this.peakGeometryBytes,
      peakBytes: this.peakBytes,
    };
  }
}

export type StreamingResidencyBytes = ReturnType<GraphicsResidency['bytes']> & {
  /** Verified GLB geometry payload, in the same units as the far manifest. */
  farGeometryBytes: number;
};
