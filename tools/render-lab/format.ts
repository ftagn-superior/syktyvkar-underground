export type Box = [number, number, number, number, number, number];
export type Span = { first: number; count: number };
export type Entry = Span & { entityId: string; bounds: Box };
export type Layer = {
  file: string;
  blend: boolean;
  vertices: number;
  indices: number;
  entries: Entry[];
};
export type Tile = { id: string; bounds: Box; layers: Layer[] };
export type City = { version: 1; mapVersion: string; tiles: Tile[] };
export const stride = 20;
export function decode(layer: Layer, bytes: ArrayBuffer) {
  const offset = layer.vertices * stride;
  if (bytes.byteLength !== offset + layer.indices * 4) throw Error(layer.file + ': length');
  return {
    vertices: new Uint8Array(bytes, 0, offset),
    indices: new Uint32Array(bytes, offset),
  };
}

// Partition the original index stream. Never mutate or re-upload either buffer.
export function partition(layer: Layer, selected: ReadonlySet<string>) {
  const solid: Span[] = [],
    faded: Span[] = [];
  let start = 0;
  if (selected.size)
    for (const entry of layer.entries) {
      if (!selected.has(entry.entityId)) continue;
      if (entry.first > start) solid.push({ first: start, count: entry.first - start });
      faded.push(entry);
      start = entry.first + entry.count;
    }
  if (start < layer.indices) solid.push({ first: start, count: layer.indices - start });
  return { solid, faded };
}
