import type { Camera } from '@babylonjs/core/Cameras/camera';
import { Constants } from '@babylonjs/core/Engines/constants';
import type { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { MaterialPluginBase } from '@babylonjs/core/Materials/materialPluginBase';
import { ShadowDepthWrapper } from '@babylonjs/core/Materials/shadowDepthWrapper';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture';
import type { UniformBuffer } from '@babylonjs/core/Materials/uniformBuffer';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import '@babylonjs/core/Meshes/thinInstanceMesh';
import type { Scene } from '@babylonjs/core/scene';
import { Batches, type Batch, type Pedestrian } from './batches';
import { figure, paletteWidth, wardrobe } from './figure';
import { bakeMotion, columns, Joint, Move, samples } from './motion';

// StandardMaterial retains the scene's lights, fog and shadow reception. The depth
// wrapper runs this same deformation and dissolve when rendering the shadow map.
class Posing extends MaterialPluginBase {
  constructor(
    material: StandardMaterial,
    private readonly poses: RawTexture,
    private readonly looks: RawTexture,
  ) {
    super(material, 'PedestrianPoses', 200, {}, true, true);
  }

  getAttributes(attributes: string[]) {
    attributes.push('place', 'motionState');
  }
  getSamplers(samplers: string[]) {
    samplers.push('poseAtlas', 'looksAtlas');
  }
  bindForSubMesh(buffer: UniformBuffer) {
    buffer.setTexture('poseAtlas', this.poses);
    buffer.setTexture('looksAtlas', this.looks);
  }

  getCustomCode(stage: string): Record<string, string> {
    if (stage === 'fragment')
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: 'varying float lodWeight;',
        CUSTOM_FRAGMENT_MAIN_BEGIN: `
        // Complementary coverage, including in the shadow pass.
        float mask=fract(52.982 * fract(dot(gl_FragCoord.xy,vec2(0.06711056,0.00583715))));
        if(lodWeight>=0. ? mask<lodWeight : mask>=-lodWeight) discard;
      `,
      };
    return {
      CUSTOM_VERTEX_DEFINITIONS: `
        attribute vec4 place;
        attribute vec4 motionState;
        uniform highp sampler2D poseAtlas;
        uniform highp sampler2D looksAtlas;
        varying float lodWeight;
        vec4 poseRow(int col, float row) {
          ivec2 at=ivec2(col,int(row));
          return mix(texelFetch(poseAtlas,at,0),texelFetch(poseAtlas,at+ivec2(0,1),0),fract(row));
        }
        vec4 blended(int col, float blend) {
          vec4 current=poseRow(col,motionState.x);
          if(blend<1.)return mix(poseRow(col,motionState.y),current,blend);
          return current;
        }
      `,
      CUSTOM_VERTEX_UPDATE_POSITION: `
        int person=int(abs(motionState.w));
        lodWeight=2.*fract(abs(motionState.w))*sign(motionState.w);
        vec4 shape=texelFetch(looksAtlas,ivec2(0,person),0);
        vec4 paint=texelFetch(looksAtlas,ivec2(int(color.y),person),0);
        colorUpdated=vec4(paint.rgb,1.);
        int joint=int(color.x);
        float blend=smoothstep(0.,1.,motionState.z);
        vec4 a=blended(joint*3,blend), b=blended(joint*3+1,blend), c=blended(joint*3+2,blend);
        vec3 local=position*paint.a;
        if(joint==${Joint.Phone}) {
          vec2 clips=floor(motionState.xy/${samples + 1}.);
          local*=mix(float(clips.y==${Move.Phone}.),float(clips.x==${Move.Phone}.),blend);
        }
        if(joint==${Joint.Head} && local.y>0.05) local.y*=shape.w;
        vec4 p=vec4(local,1.);
        vec3 posed=vec3(dot(a,p),dot(b,p),dot(c,p));
        vec3 scaled=vec3(joint==${Joint.Head}?1.:shape.y, 1., joint==${Joint.Body}?shape.z:1.);
        float co=cos(place.w), si=sin(place.w);
        mat3 turn=mat3(co,0.,-si,0.,1.,0.,si,0.,co);
        positionUpdated=place.xyz+turn*(posed*shape.x*scaled);
        normalUpdated=turn*(vec3(dot(a.xyz,normal),dot(b.xyz,normal),dot(c.xyz,normal))/scaled);
      `,
    };
  }
}

function atlas(scene: Scene, data: Float32Array, width: number) {
  return RawTexture.CreateRGBATexture(
    data,
    width,
    data.length / (4 * width),
    scene,
    false,
    false,
    Constants.TEXTURE_NEAREST_SAMPLINGMODE,
    Constants.TEXTURETYPE_FLOAT,
  );
}

function layer(scene: Scene, batch: Batch, poses: RawTexture, looks: RawTexture, far: boolean) {
  const mesh = new Mesh(far ? 'crowd-far' : 'crowd-near', scene);
  const { positions, indices, colors } = figure(far);
  const normals: number[] = [];
  VertexData.ComputeNormals(positions, indices, normals, { useRightHandedSystem: true });
  mesh.setVerticesData('position', positions);
  mesh.setVerticesData('normal', normals);
  mesh.setVerticesData('color', colors);
  mesh.setIndices(indices);
  mesh.sideOrientation = StandardMaterial.CounterClockWiseSideOrientation;
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.doNotSyncBoundingInfo = true;
  mesh.receiveShadows = true;
  const material = new StandardMaterial(mesh.name, scene);
  material.specularColor.setAll(0);
  new Posing(material, poses, looks);
  mesh.material = material;
  if (!far) material.shadowDepthWrapper = new ShadowDepthWrapper(material, scene);

  // The built-in world transforms stay static. Only two vec4s per visible row change.
  const identity = new Float32Array(batch.places.length * 4);
  for (let i = 0; i < identity.length; i += 16)
    identity[i] = identity[i + 5] = identity[i + 10] = identity[i + 15] = 1;
  mesh.thinInstanceSetBuffer('matrix', identity, 16, true);
  mesh.thinInstanceSetBuffer('place', batch.places, 4, false);
  mesh.thinInstanceSetBuffer('motionState', batch.states, 4, false);
  mesh.setEnabled(false);
  return {
    mesh,
    upload() {
      mesh.setEnabled(batch.count > 0);
      if (batch.count === 0) return;
      mesh.thinInstanceCount = batch.count;
      mesh.thinInstancePartialBufferUpdate('place', batch.count, 0);
      mesh.thinInstancePartialBufferUpdate('motionState', batch.count, 0);
    },
    dispose() {
      material.shadowDepthWrapper?.dispose();
      mesh.dispose();
      material.dispose();
    },
  };
}

export class CrowdRenderer {
  readonly batches = new Batches(this.capacity);
  private readonly poses = atlas(this.scene, bakeMotion(), columns);
  private readonly looks = atlas(this.scene, wardrobe(this.capacity, false), paletteWidth);
  private readonly near = layer(this.scene, this.batches.near, this.poses, this.looks, false);
  private readonly far = layer(this.scene, this.batches.far, this.poses, this.looks, true);

  constructor(
    private readonly scene: Scene,
    private readonly shadow: ShadowGenerator,
    private readonly capacity: number,
  ) {
    shadow.addShadowCaster(this.near.mesh);
  }

  setWinter(winter: boolean) {
    this.looks.update(wardrobe(this.capacity, winter));
  }

  update(camera: Camera, people: readonly Pedestrian[], seconds: number) {
    this.batches.fill(camera, people, seconds);
    this.near.upload();
    this.far.upload();
  }

  dispose() {
    this.shadow.removeShadowCaster(this.near.mesh);
    this.near.dispose();
    this.far.dispose();
    this.poses.dispose();
    this.looks.dispose();
  }
}
