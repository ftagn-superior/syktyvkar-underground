import { sky, sun, shadowSize } from './camera';

// Both engines compile these sources. Babylon adds its own WebGL2 preamble.
export const vertex = `
precision highp float;
attribute vec3 position;
attribute vec3 normal;
attribute vec4 color;
uniform mat4 clip;
uniform mat4 lightSpace;
varying vec4 albedo;
varying vec3 worldPos;
varying vec3 lightPos;
varying float diffuse;
void main(){
  vec4 p = vec4(position,1.);
  gl_Position = clip * p;
  worldPos = position;
  lightPos = (lightSpace * p).xyz * .5 + .5;
  diffuse = max(0.,dot(normal,normalize(vec3(${sun[0]},1.,${sun[2]}))));
  albedo = color;
}`;
export const fragment = `
precision highp float;
uniform highp sampler2D shade;
uniform vec3 fog;
uniform float opacity;
varying vec4 albedo;
varying vec3 worldPos;
varying vec3 lightPos;
varying float diffuse;
float shadow(){
  if(any(lessThan(lightPos,vec3(0.))) || any(greaterThan(lightPos,vec3(1.)))) return 1.;
  vec2 texel=lightPos.xy*${shadowSize}. - .5;
  vec2 a=(floor(texel)+.5)/${shadowSize}.;
  vec2 b=a+1./${shadowSize}.;
  vec2 f=fract(texel);
  vec4 depth=vec4(texture2D(shade,a).x,texture2D(shade,vec2(b.x,a.y)).x,
                  texture2D(shade,vec2(a.x,b.y)).x,texture2D(shade,b).x);
  vec4 lit=step(vec4(lightPos.z-.0002),depth);
  return mix(mix(lit.x,lit.y,f.x),mix(lit.z,lit.w,f.x),f.y);
}
void main(){
  float mist=smoothstep(fog.z-75.,fog.z,length(worldPos.xz-fog.xy));
  vec3 illumination=vec3(.49,.54,.63)+vec3(.74,.69,.59)*diffuse*shadow();
  vec3 lit=albedo.rgb*sqrt(illumination);
  gl_FragColor=vec4(mix(lit,vec3(${sky.join(',')}),mist),opacity*albedo.a);
}`;

export function program(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const result = gl.createProgram()!;
  function attach(type: number, source: string) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, '#version 300 es\n' + source);
    gl.compileShader(shader);
    gl.attachShader(result, shader);
    gl.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, vs.replaceAll('attribute ', 'in ').replaceAll('varying ', 'out '));
  attach(
    gl.FRAGMENT_SHADER,
    'out highp vec4 pixel;\n' +
      fs
        .replaceAll('varying ', 'in ')
        .replaceAll('texture2D(', 'texture(')
        .replaceAll('gl_FragColor', 'pixel'),
  );
  for (const [i, name] of ['position', 'normal', 'color'].entries())
    gl.bindAttribLocation(result, i, name);
  gl.linkProgram(result);
  if (!gl.getProgramParameter(result, gl.LINK_STATUS))
    throw Error(gl.getProgramInfoLog(result) ?? 'link');
  return result;
}
