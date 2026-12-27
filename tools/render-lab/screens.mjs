import { strict as assert } from 'node:assert';
import { mkdir, writeFile } from 'node:fs/promises';
import { usingChrome } from './chrome.mjs';

const folder = 'tools/render-lab/screens';
await mkdir(folder, { recursive: true });
await mkdir('tools/render-lab/results', { recursive: true });
const save = (name, bytes) => writeFile(folder + '/' + name + '.png', bytes);
const urls = (bytes) => 'data:image/png;base64,' + bytes.toString('base64');
const modes = ['0', 'A', 'B', 'C'];
const cameras = { run: 900, zoom3: 900, zoom30: 900, turn: 360, houses: 900 };
const evidence = { cameras, comparisons: {}, transitions: [] };

async function diff(page, left, right, name) {
  const { png, ...stats } = await page.evaluate(
    async (pair) => {
      const canvas = document.createElement('canvas');
      const w = (canvas.width = 1920),
        h = (canvas.height = 1080);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const read = async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        if (img.width !== w || img.height !== h) throw Error('wrong resolution');
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, w, h);
      };
      const a = await read(pair[0]),
        b = await read(pair[1]);
      let changed = 0,
        peak = 0,
        total = 0,
        newSky = 0;
      const sky = (d, k) => d[k] === 189 && d[k + 1] === 214 && d[k + 2] === 232;
      for (let i = 0; i < a.data.length; i += 4) {
        if (!sky(a.data, i) && sky(b.data, i)) newSky++;
        let different = false;
        for (let j = i; j < i + 3; j++) {
          const d = Math.abs(a.data[j] - b.data[j]);
          different ||= d > 0;
          peak = Math.max(peak, d);
          total += d;
          a.data[j] = d * 4;
        }
        changed += Number(different);
      }
      ctx.putImageData(a, 0, 0);
      return { changed, peak, newSky, mean: total / (w * h * 3), png: canvas.toDataURL() };
    },
    [urls(left), urls(right)],
  );
  if (name) await save(name, Buffer.from(png.split(',')[1], 'base64'));
  return stats;
}
async function transitions(tab, mode) {
  // First vs settled draw at the same moving pose, across BOTH boundaries.
  for (const i of [599, 600, 601, 1199, 1200, 1201]) {
    const first = await tab.step(i);
    const immediately = await tab.capture();
    const next = await tab.step(i);
    assert.equal(first.bufferBytes, next.bufferBytes);
    assert.equal(first.edit !== null, i === 600 || i === 1200);
    assert.equal(next.edit, null);
    const stable = immediately.equals(await tab.capture());
    assert(stable, mode + ' unstable transition ' + i);
    evidence.transitions.push({ mode, i, stable, bytes: first.bufferBytes });
  }
}

await usingChrome(async ({ newTab, browser }) => {
  const compare = await browser.newPage();
  const sheet = [];
  for (const [route, index] of Object.entries(cameras)) {
    const views = route === 'houses' ? ['before', 'faded', 'back'] : [route];
    const pictures = {};
    for (const mode of modes) {
      const tab = await newTab(mode, route, 1);
      evidence.mapVersion ??= tab.info.mapVersion;
      evidence.renderer ??= tab.info.renderer;
      assert.equal(tab.info.mapVersion, evidence.mapVersion);
      let bytes;
      for (const view of views) {
        const frame = await tab.step(index, view === 'faded');
        // Original materials can finish compilation on the next render.
        if (mode === '0') await tab.step(index, view === 'faded');
        const png = await tab.capture();
        pictures[view] ??= {};
        pictures[view][mode] = png;
        await save(view + '-' + mode, png);
        bytes ??= frame.bufferBytes;
        if (mode !== '0') assert.equal(frame.bufferBytes, bytes);
      }
      if (route === 'houses' && mode !== '0') {
        const { before, faded, back } = pictures;
        assert(before[mode].equals(back[mode]), 'house restoration ' + mode);
        const edit = await diff(
          compare,
          before[mode],
          faded[mode],
          mode === 'A' ? 'houses-delta' : null,
        );
        assert(edit.changed > 0 && edit.newSky === 0);
        evidence.comparisons['houses-' + mode] = edit;
        await transitions(tab, mode);
      }
      await tab.page.close();
    }
    for (const view of views) {
      for (const [a, b] of [
        ['0', 'A'],
        ['A', 'B'],
        ['A', 'C'],
        ['B', 'C'],
      ]) {
        const key = view + '-' + a + b;
        const delta = await diff(compare, pictures[view][a], pictures[view][b], key);
        evidence.comparisons[key] = delta;
        if (a !== '0') assert.equal(delta.changed, 0, key);
      }
      console.log(view, evidence.comparisons[view + '-AB'], evidence.comparisons[view + '-AC']);
      if (!['before', 'back'].includes(view))
        sheet.push({ view, images: modes.map((m) => urls(pictures[view][m])) });
    }
  }
  const png = await compare.evaluate(async (rows) => {
    const canvas = document.createElement('canvas');
    canvas.width = 2048;
    canvas.height = 1536;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#111821';
    ctx.fillRect(0, 0, 2048, 1536);
    ctx.font = 'bold 23px sans-serif';
    ctx.fillStyle = '#ecf1f8';
    const headers = [
      '0   Модели игры',
      'A   Babylon · участки',
      'B   WebGL2',
      'C   WebGL2 · Worker',
    ];
    for (let j = 0; j < 4; j++) ctx.fillText(headers[j], 164 + j * 470, 43);
    const labels = ['Бег', 'Обзор ×3', 'Обзор ×30', 'Поворот', '5 домов'];
    for (const [i, row] of rows.entries()) {
      const y = 70 + i * 291;
      ctx.fillStyle = '#dae5f7';
      ctx.font = 'bold 21px sans-serif';
      ctx.fillText(labels[i], 22, y + 124);
      ctx.fillStyle = '#96e5c4';
      ctx.font = '16px sans-serif';
      ctx.fillText('A = B = C', 22, y + 154);
      for (const [j, src] of row.images.entries()) {
        const img = new Image();
        img.src = src;
        await img.decode();
        ctx.drawImage(img, 164 + j * 470, y, 464, 261);
      }
    }
    return canvas.toDataURL();
  }, sheet);
  await save('overview', Buffer.from(png.split(',')[1], 'base64'));
});
await writeFile('tools/render-lab/results/pixels.json', JSON.stringify(evidence, null, 2) + '\n');
