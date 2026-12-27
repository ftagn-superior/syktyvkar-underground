import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { PointLight } from '@babylonjs/core/Lights/pointLight';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { CreateBoxVertexData } from '@babylonjs/core/Meshes/Builders/boxBuilder';
import { CreateIcoSphereVertexData } from '@babylonjs/core/Meshes/Builders/icoSphereBuilder';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import { Scene } from '@babylonjs/core/scene';

const cube = CreateBoxVertexData({ size: 1 });
const crown = CreateIcoSphereVertexData({ radius: 0.5, subdivisions: 2, flat: true });
const color = (hex: string) => Color3.FromHexString('#' + hex);

// Bake street furniture, buildings and paving into a few static, vertex-coloured meshes.
class Geometry {
  private positions: number[] = [];
  private normals: number[] = [];
  private indices: number[] = [];
  private colors: number[] = [];
  add(
    hex: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    source: VertexData = cube,
  ) {
    const { r, g, b } = color(hex),
      base = this.positions.length / 3;
    const pos = source.positions!,
      normal = source.normals!;
    for (let i = 0; i < pos.length; i += 3) {
      this.positions.push(x + w * pos[i], y + h * pos[i + 1], z + d * pos[i + 2]);
      this.normals.push(normal[i], normal[i + 1], normal[i + 2]);
      this.colors.push(r, g, b, 1);
    }
    for (const i of source.indices!) this.indices.push(base + i);
  }
  build(scene: Scene, name: string, shadow?: ShadowGenerator) {
    const mesh = new Mesh(name, scene);
    mesh.setVerticesData('position', this.positions);
    mesh.setVerticesData('normal', this.normals);
    mesh.setVerticesData('color', this.colors);
    mesh.setIndices(this.indices);
    const mat = new StandardMaterial(name, scene);
    mat.specularColor.setAll(0);
    mesh.material = mat;
    mesh.receiveShadows = true;
    mesh.freezeWorldMatrix();
    shadow?.addShadowCaster(mesh);
    return mat;
  }
}

export const benchX = -4.05;
export const benches = [2, -9, -20, -31, -42, -53, -64, -75];
const metal = '414046',
  cream = 'f3e5cc',
  wood = 'b97345';
function bench(g: Geometry, z: number) {
  for (const dz of [-0.88, 0.88]) {
    g.add(metal, benchX, 0.21, z + dz, 0.43, 0.42, 0.09);
    g.add(metal, benchX - 0.218, 0.63, z + dz, 0.06, 0.51, 0.075);
  }
  for (const t of [-1, 0, 1]) {
    g.add(wood, benchX + t * 0.155, 0.427, z, 0.146, 0.055, 2.38);
    g.add(wood, benchX - 0.193, 0.727 + t * 0.142, z, 0.063, 0.121, 2.38);
  }
}

function buildings(g: Geometry, lit: Geometry) {
  const walls = ['e5b28a', 'db7750', 'e6cfaa', 'dfa772', 'd68a64'];
  for (const side of [-1, 1])
    for (let i = -5; i < 3; i++) {
      const x = side > 0 ? 6.7 : -18.5;
      const z = i * 20 + 5;
      const h = 12.8 + 3 * ((i + 6 + side) % 3);
      const facade = walls[(i + 7 + side) % 5];
      g.add(facade, x + side * 5, h / 2, z, 10, h, 19.65);
      g.add('63585b', x + side * 5, h + 0.29, z, 10.48, 0.58, 20);
      for (const y of [0.23, 3.54, h - 0.17])
        g.add(cream, x - side * 0.11, y, z, 0.26, 0.28, 19.76);
      for (let bay = -3; bay <= 3; bay++) {
        const cz = z + bay * 2.7;
        for (let y = 5; y < h - 1; y += 3) {
          const pane = (i + bay * 3 + y) % 4 === 0 ? lit : g;
          g.add('a97658', x - side * 0.035, y, cz, 0.09, 1.94, 1.62);
          pane.add('384250', x - side * 0.085, y, cz, 0.05, 1.74, 1.41);
          g.add(cream, x - side * 0.114, y - 0.883, cz, 0.24, 0.09, 1.61);
          g.add('816c5d', x - side * 0.125, y, cz + 0.172, 0.04, 1.74, 0.063);
        }
        g.add('564a46', x - side * 0.04, 1.7, cz, 0.126, 3.24, 2.49);
        lit.add('485460', x - side * 0.113, 1.67, cz, 0.043, 2.52, 2.17);
        g.add('dec9a8', x - side * 0.17, 1.67, cz, 0.084, 2.66, 0.082);
        const canvas = (i + side) % 2 === 0 ? 'aa5042' : '41746c';
        g.add(canvas, x - side * 0.74, 3.11, cz, 1.58, 0.14, 2.68);
        for (let j = 0; j < 6; j++)
          g.add(
            j % 2 ? canvas : cream,
            x - side * 1.54,
            3,
            cz + (j - 2.5) * 0.45,
            0.09,
            0.29,
            0.45,
          );
      }
    }
}

export function street(scene: Scene) {
  const sun = new DirectionalLight('sun', new Vector3(0.52, -1, -0.61).normalize(), scene);
  sun.position.copyFrom(sun.direction).scaleInPlace(-50).z -= 6;
  sun.shadowMinZ = 1;
  sun.shadowMaxZ = 100;
  sun.shadowFrustumSize = 52;
  const shadow = new ShadowGenerator(2048, sun);
  shadow.usePercentageCloserFiltering = true;
  shadow.filteringQuality = ShadowGenerator.QUALITY_LOW;
  shadow.bias = 0.00023;
  shadow.normalBias = 0.019;
  shadow.setDarkness(0.16);
  const sky = new HemisphericLight('sky', Vector3.Up(), scene);
  sky.groundColor = color('e5c4aa');
  const g = new Geometry(),
    lit = new Geometry(),
    ground = new Geometry();
  ground.add('796e6b', -10, -0.26, -18, 44, 0.24, 150);
  ground.add('dfcdb4', 0, -0.109, -18, 13.4, 0.218, 150);
  ground.add('cfbfae', -16, -0.109, -18, 6, 0.218, 150);
  for (const x of [-13, -6.7]) ground.add('f2e3cc', x, -0.061, -18, 0.23, 0.16, 150);
  for (const x of [-3.35, 4.8, 5.04]) ground.add('bc9b7e', x, 0.001, -18, 0.135, 0.006, 150);
  for (let z = -90; z < 52; z += 3) {
    ground.add('c7b9a2', 0, 0.001, z, 13.34, 0.004, 0.017);
    ground.add(cream, -9.85, -0.139, z, 0.12, 0.012, 1.7);
  }
  for (let i = 0; i < 9; i++) ground.add(cream, -12.38 + i * 0.64, -0.135, -14, 0.4, 0.012, 3.8);
  buildings(g, lit);
  for (const z of benches) bench(g, z);
  for (let i = -7; i <= 3; i++) {
    const z = 11 * i - 2.3;
    for (const x of [-5.62, -14.15]) {
      const dz = z + (x < -10 ? 1.9 : 0);
      ground.add('eee0c7', x, 0.055, dz, 1.75, 0.11, 6.45);
      ground.add('90a23e', x, 0.114, dz, 1.55, 0.042, 6.2);
      const size = 4.4 + 0.45 * Math.sin(i * 17 + x);
      g.add('83543a', x, 1.85, dz, 0.33, 3.7, 0.32);
      g.add('758c36', x, 4.71, dz, size, 4.52, size, crown);
      g.add('92a638', x + 0.54, 5.53, dz - 0.6, 3.74, 4.38, 3.77, crown);
      g.add('879c33', x - 0.65, 4.28, dz + 1, 3.06, 3.29, 3.1, crown);
      for (let j = 0; j < 6; j++) {
        g.add(
          j % 2 ? '758c34' : '667c2e',
          x,
          0.32,
          dz + j - 2.5,
          1.37,
          0.64 + 0.16 * Math.sin(j),
          1.53,
          crown,
        );
        g.add(j % 2 ? 'efb5a2' : 'f5d276', x + 0.5, 0.58, dz + j - 2.6, 0.27, 0.16, 0.32, crown);
      }
    }
    g.add(metal, -4.32, 2.19, z, 0.114, 4.38, 0.114);
    g.add(metal, -4.32, 0.366, z, 0.235, 0.732, 0.235);
    g.add(metal, -3.84, 4.34, z, 1.15, 0.14, 0.212);
    lit.add('ffdeb1', -3.42, 4.16, z, 0.44, 0.25, 0.43);
  }
  ground.build(scene, 'paving');
  g.build(scene, 'street', shadow);
  const windows = lit.build(scene, 'windows');
  const lamps = [-2.3, -13.3].map((z) => {
    const lamp = new PointLight('lamp', new Vector3(-3.42, 4.05, z), scene);
    lamp.diffuse = color('ffbb75');
    lamp.range = 10.6;
    return lamp;
  });
  scene.fogMode = Scene.FOGMODE_EXP2;
  function lighting(night: boolean) {
    sun.diffuse = color(night ? '98b8ff' : 'ffe2bc');
    sun.intensity = night ? 0.34 : 0.8;
    sky.diffuse = color(night ? 'a4bcf1' : 'dadff9');
    sky.intensity = night ? 0.32 : 0.62;
    windows.emissiveColor.set(night ? 0.97 : 0, night ? 0.59 : 0, night ? 0.27 : 0);
    for (const lamp of lamps) lamp.intensity = night ? 1.48 : 0;
    scene.fogDensity = night ? 0.032 : 0.017;
    scene.fogColor = color(night ? '1d2944' : 'c1d9e8');
    scene.clearColor.set(scene.fogColor.r, scene.fogColor.g, scene.fogColor.b, 1);
  }
  lighting(false);
  return { lighting, shadow };
}
