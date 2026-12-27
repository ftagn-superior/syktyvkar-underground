// The reader is shared with the WebGL stand. No file or network resolution.
import { check, bounds } from './math.mjs';
const widths = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const formats = {
  5120: Int8Array,
  5121: Uint8Array,
  5122: Int16Array,
  5123: Uint16Array,
  5125: Uint32Array,
  5126: Float32Array,
};
export function unpack(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (i) => view.getUint32(i, true);
  check(
    view.byteLength >= 28 && u32(0) === 0x46546c67 && u32(4) === 2 && u32(8) === bytes.length,
    'Ожидался файл GLB 2.0',
  );
  const end = 20 + u32(12),
    start = end + 8;
  check(
    start <= bytes.length &&
      u32(16) === 0x4e4f534a &&
      u32(end + 4) === 0x004e4942 &&
      start + u32(end) === bytes.length,
    'Повреждён блок GLB',
  );
  const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, end)));
  check(
    doc.asset?.version === '2.0' &&
      doc.buffers?.length === 1 &&
      !doc.buffers[0].uri &&
      doc.buffers[0].byteLength <= u32(end),
    'Нужен встроенный буфер glTF 2.0',
  );
  function read(index, types) {
    const a = doc.accessors?.[index],
      v = doc.bufferViews?.[a?.bufferView],
      ArrayType = formats[a?.componentType];
    check(
      a && !a.sparse && v?.buffer === 0 && ArrayType && types.includes(a.type) && widths[a.type],
      'Неподдерживаемый accessor ' + index,
    );
    const n = widths[a.type],
      unit = ArrayType.BYTES_PER_ELEMENT,
      stride = v.byteStride ?? n * unit;
    const base = v.byteOffset ?? 0,
      offset = a.byteOffset ?? 0;
    check(Number.isSafeInteger(a.count) && a.count > 0, 'Пустая сетка в accessor ' + index);
    check(
      [base, offset, stride, v.byteLength].every((x) => Number.isSafeInteger(x) && x >= 0) &&
        stride >= n * unit &&
        stride % unit === 0 &&
        base + v.byteLength <= doc.buffers[0].byteLength &&
        offset + stride * (a.count - 1) + n * unit <= v.byteLength,
      'Данные за границей буфера',
    );
    const data = new ArrayType(
      bytes.buffer,
      bytes.byteOffset + start + base + offset,
      ((a.count - 1) * stride) / unit + n,
    );
    const max = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType];
    check(!a.normalized || max, 'Неверная нормализация');
    return Array.from({ length: a.count }, (_, i) => {
      const row = [];
      for (let j = 0; j < n; j++) {
        const raw = data[(i * stride) / unit + j];
        check(Number.isFinite(raw), 'Нечисловое значение в GLB');
        row.push(a.normalized ? Math.max(-1, raw / max) : raw);
      }
      return n === 1 ? row[0] : row;
    });
  }
  return { doc, read };
}
export class Writer {
  doc = {
    asset: { version: '2.0', generator: 'model-lod/1' },
    scene: 0,
    scenes: [],
    nodes: [],
    meshes: [],
    materials: [],
    accessors: [],
    bufferViews: [],
  };
  chunks = [];
  offset = 0;
  attribute(rows, type, componentType = 5126, normalized = false, position = false) {
    const data = new formats[componentType](rows.flat());
    check(data.every(Number.isFinite), 'Нечисловое значение при записи');
    const view =
      this.doc.bufferViews.push({
        buffer: 0,
        byteOffset: this.offset,
        byteLength: data.byteLength,
        target: type === 'SCALAR' ? 34963 : 34962,
      }) - 1;
    this.chunks.push(Buffer.from(data.buffer));
    this.offset += data.byteLength;
    const pad = (4 - (data.byteLength % 4)) % 4;
    if (pad) this.chunks.push(Buffer.alloc(pad));
    this.offset += pad;
    const accessor = { bufferView: view, componentType, count: rows.length, type };
    if (normalized) accessor.normalized = true;
    if (position) {
      const { min, max } = bounds(rows.map((row) => row.map(Math.fround)));
      Object.assign(accessor, { min, max });
    }
    return this.doc.accessors.push(accessor) - 1;
  }
  primitive(positions, indices, material = 0) {
    return {
      attributes: { POSITION: this.attribute(positions, 'VEC3', 5126, false, true) },
      indices: this.attribute(indices, 'SCALAR', positions.length < 65536 ? 5123 : 5125),
      material,
    };
  }
  finish() {
    this.doc.buffers = [{ byteLength: this.offset }];
    const json = Buffer.from(JSON.stringify(this.doc)),
      size = Math.ceil(json.length / 4) * 4;
    const header = Buffer.alloc(28 + size, 32);
    [0x46546c67, 2, header.length + this.offset, size, 0x4e4f534a].forEach((value, i) =>
      header.writeUInt32LE(value, 4 * i),
    );
    json.copy(header, 20);
    header.writeUInt32LE(this.offset, 20 + size);
    header.writeUInt32LE(0x004e4942, 24 + size);
    return Buffer.concat([header, ...this.chunks]);
  }
}
