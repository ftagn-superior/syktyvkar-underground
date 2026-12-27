import { setup } from './renderer.mjs';
const $ = (s) => document.querySelector(s);
const canvas = $('canvas');
const controlled = new URLSearchParams(location.search).has('controlled');
const state = {
  mode: 'lod',
  count: 500,
  zoom: 50,
  travel: 0,
  paused: controlled || matchMedia('(prefers-reduced-motion: reduce)').matches,
};
async function start() {
  const { draw, gl } = await setup(canvas);
  const metrics = [...document.querySelectorAll('strong')];
  const fmt = new Intl.NumberFormat('ru-RU');
  let previous = 0;
  function paint() {
    const { count, mode, zoom, travel } = state;
    const info = draw(count, mode, zoom, travel);
    [...info.counts, info.triangles, info.draws].forEach((value, i) => {
      const text = fmt.format(value);
      if (metrics[i].textContent !== text) metrics[i].textContent = text;
    });
    return info;
  }
  function change(values) {
    Object.assign(state, values);
    for (const key of ['mode', 'count'])
      for (const b of document.querySelectorAll('[data-' + key + ']'))
        b.setAttribute('aria-pressed', String(state[key]) === b.dataset[key]);
    $('input').value = state.zoom;
    $('#pause').textContent = state.paused ? 'Движение' : 'Пауза';
    return paint();
  }
  for (const key of ['count', 'mode', 'zoom'])
    for (const button of document.querySelectorAll('[data-' + key + ']'))
      button.onclick = () =>
        change({ [key]: key === 'mode' ? button.dataset[key] : Number(button.dataset[key]) });
  $('input').oninput = (e) => change({ zoom: Number(e.target.value) });
  canvas.onwheel = (e) =>
    change({ zoom: Math.min(100, Math.max(0, state.zoom + Math.sign(e.deltaY) * 3)) });
  $('#pause').onclick = () => change({ paused: !state.paused });
  function resize() {
    canvas.width = Math.round(innerWidth * devicePixelRatio);
    canvas.height = Math.round(innerHeight * devicePixelRatio);
    change({});
  }
  window.addEventListener('resize', resize);
  resize();
  function tick(time) {
    if (previous && !state.paused) {
      state.travel = (state.travel + (time - previous) * 0.0018) % 76;
      paint();
    }
    previous = time;
    requestAnimationFrame(tick);
  }
  if (controlled) window.stand = { draw, gl, change };
  else requestAnimationFrame(tick);
}
start().catch((e) => {
  $('p').textContent = e.message;
  $('p').hidden = false;
  console.error(e);
});
