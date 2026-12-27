import { Buffer, VertexBuffer } from '@babylonjs/core/Buffers/buffer';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { SubMesh } from '@babylonjs/core/Meshes/subMesh';
import { ShaderMaterial } from '@babylonjs/core/Materials/shaderMaterial';
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { shadowSize } from './camera';
import { bindGeometry, chunks, type GL, type Piece } from './drawing';
import { decode, partition, stride } from './format';
import { vertex, fragment } from './shaders';
import { createScene } from './scene';

export function babylon(gl: GL) {
  const { scene, engine, camera } = createScene(gl);
  return chunks(gl, (texture) => {
    const shade = new Texture(null, scene, {
      internalTexture: engine.wrapWebGLTexture(
        texture,
        false,
        Texture.NEAREST_SAMPLINGMODE,
        shadowSize,
        shadowSize,
      ),
      noMipmap: true,
      invertY: false,
      samplingMode: Texture.NEAREST_SAMPLINGMODE,
    });
    function material(name: string, opacity: number, blend: boolean) {
      const mat = new ShaderMaterial(
        name,
        scene,
        { vertexSource: vertex, fragmentSource: fragment },
        {
          attributes: ['position', 'normal', 'color'],
          uniforms: ['clip', 'lightSpace', 'fog', 'opacity'],
          samplers: ['shade'],
          needAlphaBlending: blend,
        },
      );
      mat.setTexture('shade', shade).setFloat('opacity', opacity);
      mat.disableDepthWrite = blend;
      return mat;
    }
    const solid = material('opaque', 1, false),
      blend = material('blend', 1, true),
      fade = material('removed', 0.22, true);
    const split = new MultiMaterial('ranges', scene);
    split.subMaterials = [solid, blend, fade];
    const order = (a: SubMesh, b: SubMesh) =>
      a.getMesh().uniqueId - b.getMesh().uniqueId || a.indexStart - b.indexStart;
    scene.setRenderingOrder(0, order, order, order);
    return {
      create(tile, layer, data) {
        const { vertices, indices } = decode(layer, data);
        const mesh = new Mesh(layer.file, scene);
        mesh.isPickable = false;
        mesh.cullingStrategy = Mesh.CULLINGSTRATEGY_STANDARD;
        mesh.sideOrientation = ShaderMaterial.CounterClockWiseSideOrientation;
        mesh.material = layer.blend ? blend : solid;
        const buffer = new Buffer(engine, vertices, false, stride, false, false, true);
        for (const [kind, offset, size, type] of [
          ['position', 0, 3, gl.FLOAT],
          ['normal', 12, 3, gl.BYTE],
          ['color', 16, 4, gl.UNSIGNED_BYTE],
        ] as const) {
          mesh.setVerticesBuffer(
            new VertexBuffer(engine, buffer, kind, {
              stride,
              offset,
              size,
              type,
              useBytes: true,
              normalized: type !== gl.FLOAT,
            }),
            true,
            layer.vertices,
          );
        }
        mesh.setIndices(indices, layer.vertices);
        mesh.freezeWorldMatrix();
        const vao = bindGeometry(
          gl,
          buffer.getBuffer()!.underlyingResource,
          mesh.geometry!.getIndexBuffer()!.underlyingResource,
        );
        const piece: Piece = {
          tile,
          layer,
          vao,
          ranges: partition(layer, new Set()),
          update() {
            mesh.releaseSubMeshes(true);
            const { solid: spans, faded } = piece.ranges;
            mesh.material = faded.length ? split : layer.blend ? blend : solid;
            for (const r of spans)
              SubMesh.AddToMesh(
                layer.blend && faded.length ? 1 : 0,
                0,
                layer.vertices,
                r.first,
                r.count,
                mesh,
                mesh,
                false,
              );
            for (const r of faded)
              SubMesh.AddToMesh(2, 0, layer.vertices, r.first, r.count, mesh, mesh, false);
            for (const sub of mesh.subMeshes) sub.setBoundingInfo(mesh.getBoundingInfo());
          },
        };
        return piece;
      },
      async ready() {
        const mesh = scene.meshes[0];
        await Promise.all([solid, blend, fade].map((m) => m.forceCompilationAsync(mesh)));
      },
      draw(_pieces, frame, l, _stats, refreshed) {
        if (refreshed) engine.wipeCaches(true);
        camera.apply(frame);
        const clip = Matrix.FromArray(frame.clip),
          light = Matrix.FromArray(l.matrix);
        const fog = new Vector3(frame.p.x, frame.p.z, frame.radius);
        for (const m of [solid, blend, fade])
          m.setMatrix('clip', clip).setMatrix('lightSpace', light).setVector3('fog', fog);
        scene.render(false);
      },
    };
  });
}
