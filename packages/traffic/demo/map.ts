import { city } from '../example/scenario.js';
import { green, type Route } from '../src/graph.js';
import { bodies, HZ, locate, pose, type Pose } from '../src/plan.js';
import { randomSource } from '../src/spawn.js';
import type { Actor } from '../src/client.js';
import type { Obstacle } from '../src/planner.js';

export const colors = { car: '#83c8ed', bus: '#ffb335', train: '#b597e7', person: '#c4325e' };
const ink = '#1f2926';
type Ctx = CanvasRenderingContext2D;
export const camera = { x: -682, z: 0, zoom: 1 };
const tilt = -0.23;
export function scale(width: number) {
  return (width / 253) * camera.zoom;
}
export function pan(x: number, z: number, width: number) {
  const s = scale(width);
  camera.x -= (x * Math.cos(tilt) + z * Math.sin(tilt)) / s;
  camera.z -= (z * Math.cos(tilt) - x * Math.sin(tilt)) / s;
}

function disc(c: Ctx, x: number, y: number, r: number, color: string) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = color;
  c.fill();
}
function rect(c: Ctx, x: number, y: number, w: number, h: number, color: string) {
  c.fillStyle = color;
  c.fillRect(x, y, w, h);
}

function line(c: Ctx, r: Route, width: number, color: string, dash: number[] = []) {
  c.beginPath();
  for (const p of r.segments) c.lineTo(p.x, p.z);
  c.closePath();
  c.lineWidth = width;
  c.strokeStyle = color;
  c.setLineDash(dash);
  c.stroke();
  c.setLineDash([]);
}

function landscape(c: Ctx) {
  const random = randomSource(33);
  function tree(x: number, z: number) {
    const r = random() * 2 + 1.4;
    disc(c, x + 1, z + 1, r, '#adaf8f');
    disc(c, x, z, r, random() < 0.45 ? '#769873' : '#86a77a');
    disc(c, x - 0.55, z - 0.6, r * 0.73, '#a2bb80');
  }
  for (const side of [-1, 1])
    for (let x = -1440; x <= 1590; x += 65) {
      for (const z of [42, 102, 181]) {
        if (Math.abs(x + 670) < 53 || Math.abs(x - 542) < 53) continue;
        c.save();
        c.translate(x, z * side);
        c.scale(1, side);
        rect(c, -1, -1, 61, 46, '#d7d4b8');
        rect(c, 0, 0, 59, 44, '#c7cfa6');
        rect(c, 2, 20, 55, 2, '#efe7d4');
        if (random() > 0.23) {
          const w = random() * 18 + 27;
          for (const y of [5, 26]) {
            rect(c, 7, y + 1.5, w, 13, '#b4ac96');
            rect(c, 5, y, w, 13, '#bfb5a1');
            rect(c, 5.6, y + 0.6, w - 1.2, 11.8, '#ede3ce');
            rect(c, 7, y + 2, w - 4, 9, random() > 0.6 ? '#d6b69a' : '#d6ccba');
            rect(c, 7, y + 6, w - 4, 0.6, '#b9ad99');
            rect(c, 10, y + 3, 4, 3, '#f5ebd8');
          }
        } else {
          for (let n = 0; n < 27; n++) tree(6 + random() * 42, 4 + random() * 36);
        }
        for (let n = 0; n < 6; n++) tree(54 + random() * 2, n * 7 + 5);
        c.restore();
      }
      for (let j = 0; j < 5; j++) tree(x + 13 * j, side * (36 + random() * 2));
    }
  // The park inside the rail loop is schematic, like the surrounding blocks.
  rect(c, -1398, -309, 2960, 62, '#c7cfa6');
  rect(c, -1398, -276, 2960, 3, '#efe7d4');
  for (let x = -1390; x < 1560; x += 16) {
    for (const z of [-304, -290, -260, -251]) {
      if (random() > 0.26) tree(x + random() * 11, z + random() * 5);
    }
  }
  for (let x = -1350; x < 1566; x += 12) {
    if (Math.abs(x + 647) < 18 || Math.abs(x - 564) < 18) continue;
    tree(x, 0);
  }
}

const roads = city.routes.filter((r) => r.type === 'road');
const walks = city.routes.filter((r) => r.type === 'walk');
const rails = city.routes.filter((r) => r.type === 'rail');

function base(c: Ctx) {
  c.lineJoin = 'round';
  landscape(c);
  for (const r of rails) {
    line(c, r, 6, '#c8beae');
    line(c, r, 4, '#84776e', [0.6, 1]);
    line(c, r, 2.4, ink);
    line(c, r, 1.7, '#cfc4b4');
  }
  for (const r of walks) {
    line(c, r, 4.6, '#b4ab96');
    line(c, r, 4, '#fff6df');
  }
  for (const r of roads) line(c, r, 8.5, '#fff7e2');
  for (const r of roads) line(c, r, 6.6, '#7c8079');
  for (const r of roads) line(c, r, 5.5, '#565e5f');
  for (const r of roads) line(c, r, 0.2, '#f8f2d896', [2.8, 4]);
  for (const r of walks)
    for (const g of r.gates) {
      const p = locate(r, (g.entry + g.exit) / 2, pose());
      for (let k = -18; k < 18; k += 1.8) rect(c, p.x - 2.6, p.z + k, 5.2, 0.95, '#fff8df');
    }
  for (const r of roads)
    for (const g of r.gates) {
      const p = locate(r, g.entry, pose());
      c.save();
      c.translate(p.x, p.z);
      c.rotate(Math.atan2(p.dz, p.dx));
      rect(c, -0.4, -2.35, 0.4, 4.7, '#fff8df');
      c.fillStyle = '#fff8df';
      c.beginPath();
      c.moveTo(-5, 0);
      c.lineTo(-7, -1);
      c.lineTo(-7, 1);
      c.fill();
      rect(c, -10, -0.3, 4, 0.6, '#fff8df');
      c.restore();
    }
  for (const r of roads)
    for (const stop of r.stops) {
      const p = locate(r, stop.at, pose());
      const side = Math.sign(p.dx);
      rect(c, p.x - 10, p.z + side * 4 - 1, 20, 2, '#bd8b38');
      rect(c, p.x - 9.6, p.z + side * 4 - 0.7, 19.2, 1.4, '#ffcb59');
      c.save();
      c.translate(p.x, p.z + side * 18);
      c.font = 'bold 4px Arial';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      const w = c.measureText(stop.name).width + 7;
      rect(c, -w / 2, -3.3, w, 6.6, ink);
      rect(c, -w / 2 + 0.35, -2.95, w - 0.7, 5.9, '#ffda82');
      c.fillStyle = ink;
      c.fillText(stop.name, 0, 0.2);
      c.restore();
    }
}

function signals(c: Ctx, tick: number) {
  for (const r of [...roads, ...walks])
    for (const g of r.gates) {
      if (!g.green) continue;
      const p = locate(r, g.entry, pose());
      const on = green(g.junction, g, tick / HZ);
      c.save();
      c.translate(p.x, p.z);
      c.rotate(Math.atan2(p.dz, p.dx));
      c.translate(2.4, 0);
      rect(c, -4, -1.45, 3.8, 2.9, ink);
      disc(c, -4, 0, 1.45, ink);
      disc(c, -0.2, 0, 1.45, ink);
      disc(c, -3.5, 0, 1.05, on ? '#744b43' : '#ff5743');
      disc(c, -0.75, 0, 1.05, on ? '#57ef8b' : '#36554a');
      c.restore();
    }
}
function drawActor(c: Ctx, a: Actor, p: Pose, zoom: number) {
  const color = colors[a.kind];
  if (a.kind === 'person') {
    disc(c, p.x, p.z, Math.max(1.05, 3 / zoom), ink);
    disc(c, p.x, p.z, Math.max(0.69, 1.9 / zoom), color);
    return;
  }
  const body = bodies[a.kind];
  const w = Math.max(body.length, 7 / zoom),
    h = Math.max(body.width, 3.8 / zoom);
  c.save();
  c.translate(p.x, p.z);
  c.rotate(Math.atan2(p.dz, p.dx));
  c.scale(w, h);
  rect(c, -0.47, -0.36, 1.07, 1, '#17262460');
  c.beginPath();
  c.roundRect(-0.54, -0.58, 1.08, 1.16, 0.19);
  c.fillStyle = ink;
  c.fill();
  c.beginPath();
  c.roundRect(-0.485, -0.47, 0.97, 0.94, 0.13);
  c.fillStyle = color;
  c.fill();
  rect(c, 0.18, -0.39, 0.17, 0.78, '#284955');
  rect(c, -0.37, -0.36, 0.1, 0.72, '#284955');
  rect(c, -0.21, -0.31, 0.32, 0.62, '#ffffff60');
  if (!p.speed) for (const y of [-0.38, 0.2]) rect(c, -0.52, y, 0.09, 0.18, '#ff4a30');
  c.restore();
}

let cache = '';
const layer = document.createElement('canvas');
export function render(canvas: HTMLCanvasElement, frame: Actor[], tick: number, block?: Obstacle) {
  const w = canvas.clientWidth,
    h = canvas.clientHeight,
    s = scale(w);
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const key = [w, h, camera.x, camera.z, s].join('/');
  const transform = (c: Ctx) => {
    c.translate(w / 2, h / 2);
    c.scale(s, s);
    c.rotate(tilt);
    c.translate(-camera.x, -camera.z);
  };
  if (key !== cache) {
    cache = key;
    layer.width = w;
    layer.height = h;
    const context = layer.getContext('2d')!;
    rect(context, 0, 0, w, h, '#e7dfca');
    transform(context);
    base(context);
  }
  const c = canvas.getContext('2d')!;
  c.drawImage(layer, 0, 0);
  c.save();
  transform(c);
  signals(c, tick);
  const radius = Math.hypot(w, h) / (2 * s) + 10;
  for (const actor of frame)
    for (const p of actor.parts)
      if (Math.abs(p.x - camera.x) < radius && Math.abs(p.z - camera.z) < radius)
        drawActor(c, actor, p, s);
  if (block) {
    const p = locate(block.route, block.at, pose());
    disc(c, p.x, p.z, 7, '#cf392939');
    disc(c, p.x, p.z, 3.5, '#fff5dc');
    disc(c, p.x, p.z, 3, '#c43127');
    rect(c, p.x - 2, p.z - 0.6, 4, 1.2, 'white');
  }
  c.restore();
  const m = s > 2 ? 25 : 50;
  rect(c, 13, h - 27, m * s + 14, 19, '#fff9eede');
  rect(c, 20, h - 15, s * m, 2, ink);
  c.font = 'bold 11px Arial';
  c.textAlign = 'center';
  c.fillText(m + ' м', 20 + (s * m) / 2, h - 17);
}

export function overview(canvas: HTMLCanvasElement, frame: Actor[], height: number) {
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const c = canvas.getContext('2d')!;
  c.resetTransform();
  c.clearRect(0, 0, w, h);
  c.scale(w / 3200, h / 640);
  c.translate(1500, 400);
  for (const r of city.routes) line(c, r, r.type === 'walk' ? 4 : 9, '#59615d');
  for (const a of frame) {
    const p = a.parts[0],
      size = a.kind === 'car' || a.kind === 'person' ? 4 : 10;
    rect(c, p.x - size, p.z - 2 * size, size * 2, size * 4, colors[a.kind]);
  }
  c.translate(camera.x, camera.z);
  c.rotate(-tilt);
  const x = 253 / (2 * camera.zoom),
    z = x * height;
  rect(c, -x, -z, x * 2, z * 2, '#fff8dc62');
  c.strokeStyle = '#b63429';
  c.lineWidth = 7;
  c.strokeRect(-x, -z, 2 * x, 2 * z);
}
