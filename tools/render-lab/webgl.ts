import { planes, sky, visible } from './camera';
import { decode, partition } from './format';
import { bindGeometry, chunks, type GL } from './drawing';
import { fragment, program, vertex } from './shaders';

export function webgl(gl: GL) {
  return chunks(gl, (texture) => {
    const shader = program(gl, vertex, fragment);
    const [clip, lightSpace, fog, opacity, shade] = [
      'clip',
      'lightSpace',
      'fog',
      'opacity',
      'shade',
    ].map((k) => gl.getUniformLocation(shader, k));
    return {
      create(tile, layer, data) {
        const { vertices, indices } = decode(layer, data);
        const v = gl.createBuffer()!,
          i = gl.createBuffer()!;
        const vao = bindGeometry(gl, v, i);
        gl.bindVertexArray(vao);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);
        return { tile, layer, vao, ranges: partition(layer, new Set()) };
      },
      draw(pieces, frame, l, stats) {
        const start = performance.now();
        const frustum = planes(frame.clip);
        const list = pieces.filter((p) => visible(p.tile.bounds, frustum));
        stats.cull = performance.now() - start;
        const submit = performance.now();
        gl.depthMask(true);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        gl.frontFace(gl.CCW);
        gl.disable(gl.BLEND);
        gl.clearColor(...sky, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(shader);
        gl.uniformMatrix4fv(clip, false, frame.clip);
        gl.uniformMatrix4fv(lightSpace, false, l.matrix);
        gl.uniform3f(fog, frame.p.x, frame.p.z, frame.radius);
        gl.uniform1i(shade, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1f(opacity, 1);
        for (const piece of list) {
          if (piece.layer.blend) continue;
          gl.bindVertexArray(piece.vao);
          for (const span of piece.ranges.solid)
            gl.drawElements(gl.TRIANGLES, span.count, gl.UNSIGNED_INT, span.first * 4);
        }
        gl.enable(gl.BLEND);
        gl.depthMask(false);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE);
        for (const piece of list) {
          if (!piece.layer.blend && !piece.ranges.faded.length) continue;
          gl.bindVertexArray(piece.vao);
          if (piece.layer.blend) {
            gl.uniform1f(opacity, 1);
            for (const span of piece.ranges.solid)
              gl.drawElements(gl.TRIANGLES, span.count, gl.UNSIGNED_INT, span.first * 4);
          }
          gl.uniform1f(opacity, 0.22);
          for (const span of piece.ranges.faded)
            gl.drawElements(gl.TRIANGLES, span.count, gl.UNSIGNED_INT, span.first * 4);
        }
        gl.bindVertexArray(null);
        stats.submit = performance.now() - submit;
      },
    };
  });
}
