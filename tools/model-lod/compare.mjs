import { crc32, deflateSync } from 'node:zlib';
import { camera, render, views, sizes, difference } from './raster.mjs';

// Pack RGB scanlines directly. The SVG contains its own pixels, including
// the small images at their actual sampling resolution, with no external URLs.
export function png({ data, size }) {
  function word(value) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(value);
    return b;
  }
  function chunk(name, payload) {
    const body = Buffer.concat([Buffer.from(name), payload]);
    return Buffer.concat([word(payload.length), body, word(crc32(body))]);
  }
  const header = Buffer.concat([word(size), word(size), Buffer.from([8, 2, 0, 0, 0])]);
  const rows = Buffer.alloc((3 * size + 1) * size);
  for (let y = 0; y < size; y++)
    rows.set(data.subarray(y * size * 3, (y + 1) * size * 3), y * (size * 3 + 1) + 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
const pct = (value) => value.toFixed(2).replace('.', ',') + '%';
const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const label = (x, y, text, size = 16, fill = '#233337', weight = 400, anchor = 'start') =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escape(text)}</text>`;
const names = ['Подробная', 'Средняя', 'Дальняя'];
export function compare(title, levels) {
  const grid = [];
  const rows = views.map((view, i) => {
    const projection = camera(levels[0], view);
    const images = levels.map((level, j) => render(level, projection, sizes[j]));
    const metrics = [1, 2].map((j) =>
      difference(render(levels[0], projection, sizes[j]), images[j]),
    );
    const angle = i === 8 ? 'Сверху' : i * 45 + '°';
    grid.push(`<g transform="translate(${28 + (i % 3) * 528} ${115 + Math.floor(i / 3) * 280})">
      <rect width="512" height="264" rx="12" fill="#ffffff"/>
      ${label(15, 27, angle, 18, '#304f54', 700)}`);
    images.forEach((image, j) => {
      const x = 8 + j * 166;
      grid.push(
        `<image x="${x}" y="40" width="164" height="164" style="image-rendering:pixelated" xlink:href="data:image/png;base64,${png(image)}"/>`,
      );
      grid.push(label(x + 82, 226, names[j], 15, '#233337', 600, 'middle'));
      const m = metrics[j - 1];
      grid.push(
        label(
          x + 82,
          248,
          j ? pct(m.silhouette) + ' / ' + pct(m.rgb) : 'Эталон',
          14,
          j && m.silhouette > [0, 2, 5][j] ? '#b32f1d' : '#33615e',
          500,
          'middle',
        ),
      );
    });
    grid.push('</g>');
    return { angle, medium: metrics[0], far: metrics[1] };
  });
  const summary = ['medium', 'far'].map((key) => {
    const values = rows.map((row) => row[key]);
    return {
      max: Math.max(...values.map((m) => m.silhouette)),
      mean: values.reduce((sum, m) => sum + m.silhouette, 0) / 9,
      rgb: values.reduce((sum, m) => sum + m.rgb, 0) / 9,
    };
  });
  const sheet = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1624" height="970" viewBox="0 0 1624 970" font-family="DejaVu Sans, sans-serif">
  <rect width="1624" height="970" fill="#e7eceb"/>
  ${label(30, 46, title, 28, '#153e40', 700)}
  ${label(30, 85, 'Силуэт / цвет   ·   Сравнение на ' + sizes[1] + ' и ' + sizes[2] + ' пикселях   ·   Увеличено для просмотра', 17)}
  ${levels.map((level, j) => label(1020 + j * 206, 43, names[j], 16, '#37615e', 600) + label(1020 + j * 206, 81, level.length + ' тр.', 22, '#1b363a', 700)).join('')}
  ${grid.join('\n')}
  </svg>\n`;
  return { sheet, rows, summary };
}
