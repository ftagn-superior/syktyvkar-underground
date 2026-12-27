import { shadowSize, light, planes, visible, houses, type Frame } from './camera';
import { partition, stride, type Layer, type Tile } from './format';
import { program } from './shaders';
import type { Backend, Stats } from './runtime';

export type GL = WebGL2RenderingContext;
export type Piece = {
  tile: Tile;
  layer: Layer;
  vao: WebGLVertexArrayObject;
  ranges: ReturnType<typeof partition>;
  update?: () => void;
};
export function bindGeometry(gl: GL, vertices: WebGLBuffer, indices: WebGLBuffer) {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
  gl.vertexAttribPointer(1, 3, gl.BYTE, true, stride, 12);
  gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, stride, 16);
  for (let i = 0; i < 3; i++) gl.enableVertexAttribArray(i);
  gl.bindVertexArray(null);
  return vao;
}

// One cached depth pass shared by A, B and C. Reuse A's actual mesh buffers.
function shadowMap(gl: GL) {
  const shader = program(
    gl,
    `attribute vec3 position;
    uniform mat4 lightSpace;
    void main(){gl_Position=lightSpace*vec4(position,1.);}`,
    'precision highp float; void main(){}',
  );
  const matrix = gl.getUniformLocation(shader, 'lightSpace');
  const fb = gl.createFramebuffer()!,
    texture = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, shadowSize, shadowSize);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
  gl.drawBuffers([gl.NONE]);
  gl.readBuffer(gl.NONE);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
    throw Error('depth target');
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  let key = '';
  return {
    texture,
    render(pieces: Piece[], l: ReturnType<typeof light>, invalidate: boolean) {
      if (key === l.key && !invalidate) return false;
      key = l.key;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.viewport(0, 0, shadowSize, shadowSize);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.depthFunc(gl.LEQUAL);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.5, 2);
      gl.clearDepth(1);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(shader);
      gl.uniformMatrix4fv(matrix, false, l.matrix);
      const frustum = planes(l.matrix);
      for (const piece of pieces) {
        if (piece.layer.blend || !visible(piece.tile.bounds, frustum)) continue;
        gl.bindVertexArray(piece.vao);
        for (const range of piece.ranges.solid)
          gl.drawElements(gl.TRIANGLES, range.count, gl.UNSIGNED_INT, 4 * range.first);
      }
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      return true;
    },
  };
}

export type MainPass = {
  create: (tile: Tile, layer: Layer, data: ArrayBuffer) => Piece;
  draw: (
    pieces: Piece[],
    frame: Frame,
    l: ReturnType<typeof light>,
    stats: Stats,
    refreshed: boolean,
  ) => void;
  ready?: () => Promise<void>;
};
export function chunks(gl: GL, makePass: (texture: WebGLTexture) => MainPass): Backend {
  const cache = shadowMap(gl);
  const pass = makePass(cache.texture);
  const pieces: Piece[] = [];
  let faded = false;
  const selected = new Set<string>();
  function adjust(piece: Piece) {
    piece.ranges = partition(piece.layer, selected);
    piece.update?.();
  }
  return {
    async stage(tiles, read) {
      const layers = tiles.flatMap((tile) => tile.layers.map((layer) => ({ tile, layer })));
      const buffers = await Promise.all(layers.map(({ layer }) => read(layer.file)));
      return () => {
        for (const [i, { tile, layer }] of layers.entries()) {
          const piece = pass.create(tile, layer, buffers[i]);
          if (faded) adjust(piece);
          pieces.push(piece);
        }
      };
    },
    ready: pass.ready,
    draw(frame, stats) {
      const change = frame.p.fade !== faded;
      if (change) {
        const start = performance.now();
        faded = frame.p.fade;
        for (const house of houses)
          if (faded) selected.add(house);
          else selected.delete(house);
        for (const piece of pieces)
          if (piece.layer.entries.some((e) => houses.includes(e.entityId))) adjust(piece);
        stats.edit = performance.now() - start;
      }
      const start = performance.now(),
        l = light(frame.p);
      const refreshed = cache.render(pieces, l, change || !!stats.loaded);
      stats.shadow = performance.now() - start;
      stats.refreshed = refreshed;
      pass.draw(pieces, frame, l, stats, refreshed);
    },
  };
}
