import { Engine } from '@babylonjs/core/Engines/engine';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Scene } from '@babylonjs/core/scene';
import { CrowdRenderer } from './renderer';
import { capacity, Routes, type View } from './routes';
import { street } from './street';
import type { reference } from './reference';

const canvas = document.querySelector('canvas')!;
const query = new URLSearchParams(location.search);
const manual = query.has('capture') || query.has('bench');
const engine = new Engine(
  canvas,
  true,
  { stencil: false, preserveDrawingBuffer: query.has('capture') },
  false,
);
const scene = new Scene(engine);
scene.useRightHandedSystem = true;
scene.skipPointerMovePicking = true;
const camera = new FreeCamera('view', Vector3.Zero(), scene);
camera.minZ = 0.07;
camera.maxZ = 145;
const { shadow, lighting } = street(scene);
const routes = new Routes();
const started = performance.now();
const crowd = new CrowdRenderer(scene, shadow, capacity);
const setupMs = performance.now() - started;

type Mode = number | 'avatars';
let avatars: ReturnType<typeof reference> | undefined;
let mode: Mode = 0;
let view: View = 'street';
let winter = false;
function setMode(value: Mode) {
  mode = value;
  avatars?.enable(value === 'avatars');
  routes.setCount(value === 'avatars' ? 50 : value);
  if (value === 'avatars') crowd.update(camera, [], 0);
}
async function loadAvatars() {
  const { reference } = await import('./reference');
  avatars = reference(scene, shadow, routes);
  setMode('avatars');
}
function unloadAvatars() {
  avatars?.dispose();
  avatars = undefined;
  setMode(0);
}

const angles: Record<View, [number, number, number, number, number, number, number]> = {
  street: [0.02, 1.61, 8, 0, 1.03, 1, 0.87],
  above: [4.4, 14, 4, 0, 0, -5, 0.95],
  group: [0, 5.6, 6.6, 0, 0.97, -3.33, 0.84],
  close: [0.32, 1.27, 5.97, -0.38, 1.13, 3.95, 0.99],
  distant: [0, 1.61, 30, 0, 1, -4, 0.43],
  transition: [0.2, 1.45, 5.2, 0, 1.14, 3, 0.69],
};
function setView(value: View) {
  view = value;
  const [x, y, z, tx, ty, tz, fov] = angles[value];
  camera.position.set(x, y, z);
  camera.setTarget(new Vector3(tx, ty, tz));
  camera.fov = fov;
}
function season(value: boolean) {
  if (winter === value) return;
  winter = value;
  crowd.setWinter(value);
}

function render(time: number, dt: number) {
  const people = routes.update(time, view);
  if (mode === 'avatars') avatars!.update(people, dt);
  else crowd.update(camera, people, time);
  scene.render();
}
function frame(time: number, dt = 1 / 60) {
  engine.beginFrame();
  render(time, dt);
  engine.endFrame();
}

setView('street');
const lab = {
  scene,
  engine,
  shadow,
  setupMs,
  frame,
  setMode,
  loadAvatars,
  unloadAvatars,
  lighting,
  season,
  setView,
  stats: () => ({
    visible: crowd.batches.visible,
    near: crowd.batches.near.count,
    far: crowd.batches.far.count,
  }),
};
declare global {
  interface Window {
    lab: typeof lab;
  }
}
window.lab = lab;

if (manual) {
  document.querySelector('main')!.hidden = true;
} else {
  let dirty = true;
  const slider = document.querySelector('input')!;
  const count = document.querySelector('output')!;
  function changeCount() {
    dirty = true;
    count.value = slider.value;
    setMode(+slider.value);
  }
  slider.addEventListener('input', changeCount);
  changeCount();
  let paused = false;
  function toggle(id: string, change: (active: boolean) => void) {
    const button = document.getElementById(id)!;
    button.addEventListener('click', () => {
      const active = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(active));
      dirty = true;
      change(active);
    });
  }
  toggle('night', lighting);
  toggle('winter', season);
  toggle('above', (active) => setView(active ? 'above' : 'street'));
  toggle('pause', (active) => {
    paused = active;
  });
  let time = 0;
  canvas.addEventListener('pointerdown', (event) => canvas.setPointerCapture(event.pointerId));
  canvas.addEventListener('pointermove', (event) => {
    if (!canvas.hasPointerCapture(event.pointerId)) return;
    dirty = true;
    camera.rotation.y -= event.movementX * 0.004;
    camera.rotation.x = Math.min(
      1.54,
      Math.max(-1.54, camera.rotation.x + event.movementY * 0.004),
    );
  });
  const held = new Set<string>();
  window.addEventListener('keydown', (e) => held.add(e.code));
  window.addEventListener('keyup', (e) => held.delete(e.code));
  window.addEventListener('blur', () => held.clear());
  window.addEventListener('resize', () => {
    engine.resize();
    dirty = true;
  });
  engine.runRenderLoop(() => {
    const dt = Math.min(0.1, engine.getDeltaTime() / 1000);
    if (!paused) time += dt;
    const dx = +held.has('KeyD') - +held.has('KeyA');
    const dz = +held.has('KeyS') - +held.has('KeyW');
    if (paused && !dirty && !dx && !dz) return;
    const s = Math.sin(camera.rotation.y),
      c = Math.cos(camera.rotation.y);
    camera.position.x += dt * 4 * (c * dx + s * dz);
    camera.position.z += dt * 4 * (c * dz - s * dx);
    render(time, dt);
    dirty = paused && !scene.isReady();
  });
}
