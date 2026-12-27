import { city, scenario, SEED } from '../example/scenario.js';
import { Link } from '../example/link.js';
import { putObstacle } from '../example/obstacle.js';
import { Planner } from '../src/planner.js';
import { HZ, PERIOD, type Kind } from '../src/plan.js';
import { encode } from '../src/wire.js';
import { camera, colors, overview, pan, render } from './map.js';

const $ = (id: string) => document.getElementById(id)!;
const count = $('count') as HTMLInputElement;
const mini = $('overview') as HTMLCanvasElement;
const title: Record<Kind, string> = {
  car: 'Машины',
  bus: 'Автобусы',
  train: 'Поезда',
  person: 'Пешеходы',
};
const panes = [100, 400].map((delay, i) => {
  const el = ($('pane') as HTMLTemplateElement).content.cloneNode(true) as DocumentFragment;
  const name = i ? 'Б' : 'А';
  el.querySelector('h2')!.textContent = 'Клиент ' + name;
  const slider = el.querySelector('input')!;
  const value = el.querySelector('output')!;
  const time = el.querySelector('.tick')!;
  const status = el.querySelector('.status')!;
  const canvas = el.querySelector('canvas')!;
  canvas.setAttribute('aria-label', 'Карта клиента ' + name);
  slider.setAttribute('aria-label', 'Задержка клиента ' + name + ' в мс');
  slider.value = String(delay);
  const pane = { slider, canvas, time, status, link: new Link(city, delay, SEED + i) };
  slider.oninput = () => {
    value.value = slider.value + ' мс';
    pane.link.latency = slider.valueAsNumber;
  };
  slider.dispatchEvent(new Event('input'));
  $('panes').append(el);
  return pane;
});
let server: Planner;
let epoch = 0,
  elapsed = 0,
  previous = 0;
let paused = false;
let follow = false;

function updateBlock() {
  $('block').textContent = server.obstacle ? 'Убрать препятствие' : 'Поставить препятствие';
  $('block').setAttribute('aria-pressed', String(!!server.obstacle));
}

function reset() {
  const fleet = scenario(count.valueAsNumber);
  server = new Planner(city, fleet);
  elapsed = 0;
  previous = performance.now();
  epoch++;
  const snapshot = encode(city, { epoch, tick: 0, snapshot: true, plans: server.snapshot() });
  for (const [i, pane] of panes.entries()) {
    pane.link = new Link(city, pane.slider.valueAsNumber, SEED + i);
    pane.link.send(snapshot, 0);
  }
  const legend = $('legend');
  legend.replaceChildren();
  for (const kind of Object.keys(title) as Kind[]) {
    const label = document.createElement('span');
    const icon = document.createElement('i');
    icon.style.setProperty('--c', colors[kind]);
    label.append(icon, title[kind] + ' ' + fleet.filter((p) => p.kind === kind).length);
    legend.append(label);
  }
  $('feedback').textContent = '';
  updateBlock();
  pause(false);
}

function pause(on: boolean) {
  paused = on;
  $('pause').textContent = paused ? 'Продолжить' : 'Пауза';
}
$('pause').onclick = () => pause(!paused);
$('restart').onclick = reset;
count.oninput = () => {
  (count.nextElementSibling as HTMLOutputElement).value = count.value;
};
count.onchange = reset;
$('block').onclick = () => {
  $('feedback').textContent = '';
  if (server.obstacle) server.setObstacle();
  else if (putObstacle(server)) {
    follow = false;
    Object.assign(camera, { x: -754, z: 0, zoom: 0.88 });
  } else
    $('feedback').textContent =
      'На участке нет безопасного места. Попробуйте через несколько секунд.';
  updateBlock();
};

$('center').onclick = () => {
  follow = false;
  Object.assign(camera, { x: -682, z: 0, zoom: 1 });
};
$('train').onclick = () => {
  follow = true;
  camera.zoom = 0.78;
};
function zoom(factor: number) {
  camera.zoom = Math.max(0.22, Math.min(3, camera.zoom * factor));
}
$('plus').onclick = () => zoom(1.3);
$('minus').onclick = () => zoom(1 / 1.3);
for (const { canvas } of panes) {
  canvas.onpointerdown = (e) => canvas.setPointerCapture(e.pointerId);
  canvas.onpointermove = (e) => {
    if (canvas.hasPointerCapture(e.pointerId)) {
      follow = false;
      pan(e.movementX, e.movementY, canvas.clientWidth);
    }
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    zoom(e.deltaY > 0 ? 0.85 : 1 / 0.85);
  };
}
mini.onpointerdown = (e) => {
  follow = false;
  camera.x = (e.offsetX / mini.clientWidth) * 3200 - 1500;
  camera.z = (e.offsetY / mini.clientHeight) * 640 - 400;
};

function draw(now: number) {
  if (!paused) elapsed += Math.max(0, Math.min(now - previous, 250));
  previous = now;
  while (server.tick < Math.floor((elapsed * HZ) / 1000)) {
    const plans = server.step();
    if (server.tick % PERIOD === 0) {
      const delta = encode(city, { epoch, tick: server.tick, snapshot: false, plans });
      for (const pane of panes) pane.link.send(delta, (server.tick * 1000) / HZ);
    }
  }
  const seconds = Math.floor(server.tick / HZ);
  $('time').textContent = [Math.floor(seconds / 60), seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
  for (const pane of panes) {
    const { link, canvas } = pane;
    const estimate = link.pump(elapsed);
    const client = link.client;
    const frame = client.sample(estimate);
    const ready = link.clock.ready && frame.length > 0;
    pane.time.textContent = ready ? 'Тик ' + Math.floor(client.tick) : 'Тик —';
    pane.status.textContent = !ready
      ? 'Синхронизация…'
      : paused
        ? 'Пауза'
        : estimate > client.horizon + 1
          ? 'Ожидание пакета'
          : '';
    if (pane === panes[0]) {
      if (follow) {
        const train = frame.find((a) => a.kind === 'train');
        if (train) {
          camera.x = train.parts[1].x;
          camera.z = train.parts[1].z;
        }
      }
      overview(mini, frame, canvas.clientHeight / canvas.clientWidth);
    }
    render(canvas, frame, client.tick, server.obstacle);
  }
  requestAnimationFrame(draw);
}

reset();
requestAnimationFrame(draw);
