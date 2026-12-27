import { unpack } from './glb.mjs';
import { bounds, check, linear } from './math.mjs';

// Camera right, back (XZ), pitch, focal length in framebuffer pixels.
const common = `
precision highp float;
uniform vec3 eye;
uniform vec2 back, pitch, viewport;
uniform float focal;
vec2 rightAxis(){return vec2(back.y,-back.x);}
`;
const vehicleVS = `#version 300 es
${common}
layout(location=0) in vec3 point;
layout(location=1) in vec4 pivot;
layout(location=2) in vec4 color;
layout(location=3) in vec4 lamp;
layout(location=4) in vec3 pose;
layout(location=5) in vec3 tint;
uniform vec2 roll;
out vec3 world,emission;
out vec4 base;
void main(){
  vec3 p=point;
  if(pivot.w>0.)p.xy=mat2(roll.x,-roll.y,roll.y,roll.x)*p.xy;
  p+=pivot.xyz;
  p.xz=p.xz*pose.z+pose.xy;
  world=p;
  base=vec4(mix(color.rgb,tint,lamp.a),color.a);
  emission=lamp.rgb;
  vec3 d=p-eye;
  float z=dot(d.xz,back);
  float depth=-pitch.x*d.y-pitch.y*z;
  vec2 xy=vec2(dot(d.xz,rightAxis()),pitch.y*d.y-pitch.x*z);
  gl_Position=vec4(xy*2.*focal/viewport,1.0008*depth-.40016,depth);
}`;
const vehicleFS = `#version 300 es
${common}
in vec3 world,emission;
in vec4 base;
out vec4 outColor;
void main(){
  vec3 n=normalize(cross(dFdx(world),dFdy(world)));
  vec3 light=normalize(vec3(.46,.86,.27));
  float sun=max(0.,dot(n,light));
  vec3 skylight=vec3(.50,.54,.60)+n.y*.095;
  vec3 c=base.rgb*(skylight+vec3(.64,.56,.47)*sun)+emission;
  vec3 toEye=normalize(eye-world);
  if(base.a<.99){
    float fresnel=pow(1.-clamp(dot(n,toEye),0.,1.),3.);
    c+=vec3(.14,.20,.24)*(.25+fresnel);
  }
  c*=mix(.67,1.,smoothstep(.0,.37,world.y));
  c=mix(c,vec3(.69,.75,.73),smoothstep(42.,420.,length(world-eye))*.46);
  outColor=vec4(pow(c,vec3(.454545)),base.a);
}`;

const groundVS = `#version 300 es
void main(){
  vec2 xy=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
  gl_Position=vec4(xy*2.-1.,0.,1.);
}`;
// One constant background draw. Two lanes per 10 m strip. Invert the
// instance permutation to locate contact shadows without a shadow pass.
const groundFS = `#version 300 es
${common}
uniform float travel;
uniform int count;
out vec4 outColor;
float line(float d,float w,float aa){return 1.-smoothstep(w-aa,w+aa,abs(d));}
void main(){
  vec2 screen=(gl_FragCoord.xy-.5*viewport)/focal;
  float altitude=pitch.x-screen.y*pitch.y;
  vec3 sky=mix(vec3(.90,.91,.85),vec3(.65,.81,.89),smoothstep(0.,.39,-altitude));
  vec2 ray=screen.x*rightAxis()-(pitch.y+screen.y*pitch.x)*back;
  vec2 p=eye.xz+ray*(eye.y/max(altitude,.002));
  vec2 aa=max(vec2(.003),.6*fwidth(p));
  float y=mod(2.-p.y,10.)-4.;
  int pair=int(floor((2.-p.y)/10.));
  float edge=max(abs(p.x)-41.,max(-p.y-246.,p.y-2.));
  float x=abs(p.x);

  vec3 asphalt=vec3(.40,.391,.386)+.012*cos((y+1.)*3.);
  vec3 paint=vec3(.94,.89,.76);
  vec3 grass=vec3(.53,.62,.27)+vec3(.022,.02,.012)*cos(.19*p.x+.17*p.y);
  float dash=line(mod(p.x+2.5,5.)-2.5,1.24,aa.x);
  vec3 c=mix(asphalt,paint,.86*dash*line(y,.055,aa.y));
  c=mix(c,paint,.81*line(abs(y)-3.62,.052,aa.y));
  c=mix(c,vec3(.88,.7,.35),line(x-39.,.065,aa.x));
  float curb=max(abs(y)-4.,edge);
  c=mix(c,vec3(.78,.73,.64),smoothstep(-aa.y,aa.y,curb));
  c=mix(c,grass,smoothstep(.35-aa.y,.35+aa.y,curb));
  c=mix(c,vec3(.82,.77,.68),line(x-43.,1.4,aa.x));
  if(abs(y)<4. && x<38. && pair>=0 && pair<25 && count>0){
    float dir=y<0.?1.:-1.;
    float slot=mod(p.x+38.-travel*dir,76.)/7.6;
    int row=pair*2+(y>0.?1:0);
    int id=row*10+int(slot);
    int rank=((id+496)*331)%500;
    if(rank<count){
      vec2 local=vec2((fract(slot)-.5)*7.6,y+dir*2.);
      vec2 q=abs(local+vec2(.42,.24))-vec2(1.86,.51);
      float shade=1.-smoothstep(.38,.72,length(max(q,0.)));
      c*=1.-.33*shade;
      c*=1.-.30*(1.-smoothstep(.17,.57,length(max(abs(local)-vec2(1.8,.61),0.))));
    }
  }
  c=mix(c,vec3(.84,.87,.84),.55*smoothstep(42.,400.,length(p-eye.xz)));
  c=mix(c,sky,smoothstep(300.,610.,length(p-eye.xz)));
  outColor=vec4(altitude>0.?c:sky,1.);
}`;

function program(gl, vert, frag) {
  const p = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vert],
    [gl.FRAGMENT_SHADER, frag],
  ]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    check(gl.getShaderParameter(s, gl.COMPILE_STATUS), gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
    gl.deleteShader(s);
  }
  gl.linkProgram(p);
  check(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
  const uniform = {};
  for (const key of ['eye', 'back', 'pitch', 'viewport', 'focal', 'roll', 'travel', 'count'])
    uniform[key] = gl.getUniformLocation(p, key);
  return { p, uniform };
}

function batch(gl, { doc, read }, scene) {
  const vertices = [],
    opaque = [],
    glass = [],
    points = [];
  for (const id of scene.nodes) {
    const { mesh, translation, name } = doc.nodes[id];
    const primitive = doc.meshes[mesh].primitives[0],
      a = primitive.attributes;
    const position = read(a.POSITION, ['VEC3']),
      colors = read(a.COLOR_0, ['VEC4']);
    const light =
        a._LIGHT === undefined ? position.map(() => [0, 0, 0, 0]) : read(a._LIGHT, ['VEC4']),
      index = read(primitive.indices, ['SCALAR']);
    const start = points.length;
    for (let i = 0; i < position.length; i++) {
      vertices.push(
        ...position[i],
        ...translation,
        Number(name.startsWith('wheel-')),
        ...colors[i],
        ...light[i],
      );
      points.push(position[i].map((x, j) => x + translation[j]));
    }
    for (let i = 0; i < index.length; i += 3) {
      const target = colors[index[i]][3] === 1 ? opaque : glass;
      target.push(index[i] + start, index[i + 1] + start, index[i + 2] + start);
    }
  }
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  function attributes(data, sizes, start, instanced = false) {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, instanced ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
    const stride = sizes.reduce((a, b) => a + b) * 4;
    let offset = 0;
    sizes.forEach((size, i) => {
      gl.enableVertexAttribArray(i + start);
      gl.vertexAttribPointer(i + start, size, gl.FLOAT, false, stride, offset);
      if (instanced) gl.vertexAttribDivisor(i + start, 1);
      offset += size * 4;
    });
    return buffer;
  }
  attributes(new Float32Array(vertices), [3, 4, 4, 4], 0);
  const data = new Float32Array(500 * 6);
  const buffer = attributes(data, [3, 3], 4, true);
  const indices = new Uint32Array(opaque.concat(glass));
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, data, buffer, length: indices.length, count: 0, box: bounds(points) };
}

const palette = [
  '#c95639',
  '#388578',
  '#edbb61',
  '#c9d6d5',
  '#396389',
  '#9b4140',
  '#4b535d',
  '#e3c9a8',
  '#759582',
  '#f5eee0',
  '#6489a3',
  '#cc7846',
].map(linear);
const fleet = Array.from({ length: 500 }, (_, i) => {
  const slot = (i * 71 + 4) % 500,
    row = Math.floor(slot / 10);
  const tint = palette[(i * 7 + Math.floor(i / 11)) % palette.length].map(
    (v) => v * (0.76 + ((i * 137) % 503) / 1800),
  );
  return {
    x: ((slot % 10) - 4.5) * 7.6,
    z: -Math.floor(row / 2) * 10 - (row % 2) * 4,
    dir: row % 2 ? -1 : 1,
    tint,
  };
});
export function camera(width, height, zoom) {
  const t = zoom / 100,
    far = Math.max(0, 2 * t - 1);
  const yaw = 0.55 * Math.max(0, 1 - t * 2) + 1.08 * far;
  const h = t <= 0.5 ? 4.8 + 34.4 * t : 22 + 146 * far;
  const d = t <= 0.5 ? 10 + 74 * t : 47 + 36 * far;
  const target = 5 + 120 * far;
  const x = Math.sin(yaw),
    z = Math.cos(yaw);
  const angle = 0.29 * (1 - far) + Math.atan2(h, d + target) * far;
  const focal = height * 1.08;
  return {
    width,
    height,
    focal,
    x,
    z,
    ex: x * (target + d),
    ey: h,
    ez: z * (target + d) - target,
    s: Math.sin(angle),
    c: Math.cos(angle),
  };
}
// Project the eight corners of the reference AABB. The GLB is centred in
// X/Z, the only two headings are 0 and pi, and all instances share a scale.
export function pixels(cam, box, x, z) {
  let l = Infinity,
    r = -Infinity,
    b = Infinity,
    t = -Infinity;
  for (let i = 0; i < 8; i++) {
    const dx = x + (i & 1 ? box.max : box.min)[0] - cam.ex;
    const dy = (i & 2 ? box.max : box.min)[1] - cam.ey;
    const dz = z + (i & 4 ? box.max : box.min)[2] - cam.ez;
    const back = dx * cam.x + dz * cam.z;
    const depth = -cam.s * dy - cam.c * back;
    if (depth <= 0.2) return Infinity;
    const u = (dx * cam.z - dz * cam.x) / depth,
      v = (cam.c * dy - cam.s * back) / depth;
    l = Math.min(l, u);
    r = Math.max(r, u);
    b = Math.min(b, v);
    t = Math.max(t, v);
  }
  return cam.focal * Math.max(r - l, t - b);
}

export async function setup(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  check(gl, 'Нужен WebGL 2');
  const response = await fetch('./output/saloon.glb');
  check(response.ok, 'Сначала выполните node tools/model-lod/cli.mjs all');
  const model = unpack(new Uint8Array(await response.arrayBuffer()));
  const batches = model.doc.scenes.map((s) => batch(gl, model, s));
  const ground = program(gl, groundVS, groundFS),
    cars = program(gl, vehicleVS, vehicleFS);
  function bind({ p, uniform: u }, cam) {
    gl.useProgram(p);
    gl.uniform3f(u.eye, cam.ex, cam.ey, cam.ez);
    gl.uniform2f(u.back, cam.x, cam.z);
    gl.uniform2f(u.pitch, cam.s, cam.c);
    gl.uniform2f(u.viewport, cam.width, cam.height);
    gl.uniform1f(u.focal, cam.focal);
  }
  gl.enable(gl.CULL_FACE);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  function draw(count, mode, zoom, travel) {
    const cam = camera(canvas.width, canvas.height, zoom);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
    bind(ground, cam);
    gl.uniform1i(ground.uniform.count, count);
    gl.uniform1f(ground.uniform.travel, travel);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    bind(cars, cam);
    gl.uniform2f(cars.uniform.roll, Math.cos(travel / 0.335), Math.sin(travel / 0.335));
    for (const b of batches) b.count = 0;
    for (let i = 0; i < count; i++) {
      const f = fleet[i],
        x = ((f.x + 38 + ((travel * f.dir) % 76) + 76) % 76) - 38;
      const px = mode === 'detail' ? Infinity : pixels(cam, batches[0].box, x, f.z);
      const b = batches[px > 96 ? 0 : px > 32 ? 1 : 2];
      const offset = b.count++ * 6;
      b.data[offset] = x;
      b.data[offset + 1] = f.z;
      b.data[offset + 2] = f.dir;
      b.data.set(f.tint, offset + 3);
    }
    let draws = 0,
      triangles = 0;
    for (const b of batches) {
      if (!b.count) continue;
      gl.bindVertexArray(b.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, b.data, 0, b.count * 6);
      gl.drawElementsInstanced(gl.TRIANGLES, b.length, gl.UNSIGNED_INT, 0, b.count);
      draws++;
      triangles += (b.count * b.length) / 3;
    }
    return { counts: batches.map((b) => b.count), draws, triangles };
  }
  return { draw, gl };
}
