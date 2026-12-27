import { strict as assert } from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';

const root = 'tools/render-lab/';
const read = async (file) => JSON.parse(await readFile(root + 'results/' + file, 'utf8'));
const names = {
  run: 'Бег',
  zoom3: 'Обзор 3',
  zoom30: 'Обзор 30',
  turn: 'Поворот',
  houses: '5 домов',
};
const modes = ['0', 'A', 'B', 'C'];
const median = (values) => {
  const v = values.toSorted((a, b) => a - b);
  return (v[Math.floor(v.length / 2)] + v[Math.floor((v.length - 1) / 2)]) / 2;
};
const p95 = (values) => values.toSorted((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1];
const format = (v, digits = 2) => (Number.isFinite(v) ? v.toFixed(digits).replace('.', ',') : '—');
const pair = (values, digits = 2) =>
  [median(values), p95(values)].map((v) => format(v, digits)).join('/');
const range = (values) =>
  [Math.min(...values), Math.max(...values)].map((v) => format(v)).join('…');
const peak = (values) => format(Math.max(...values));
const mib = (n) => format(n / 1048576, 1);
function table(columns, rows) {
  const line = (c) => '| ' + c.join(' | ') + ' |';
  return [line(columns), line(columns.map((_, i) => (i ? '---:' : '---'))), ...rows.map(line)].join(
    '\n',
  );
}
function sample(runs, field) {
  const values = runs.flatMap((r) => r.map((f) => f[field]));
  return pair(values) + ' (' + range(runs.map((r) => median(r.map((f) => f[field])))) + ')';
}
function validate(data) {
  assert.deepEqual(data.order, ['0', 'A', 'B', 'C', 'C', 'B', 'A', '0']);
  assert(data.runs.length >= 3 && data.seconds === 30);
  for (const { frames } of data.runs) {
    const times = frames.map((s) => s[0].index);
    for (const time of [0, 600, 1200, 1800]) assert(times.includes(time));
    assert(times.every((n, i) => !i || n > times[i - 1]));
    for (const list of frames) {
      assert.equal(list.length, 8);
      for (const [i, s] of list.entries()) {
        assert.equal(s.index, list[0].index);
        assert(s.main >= 0 && s.calls > 0 && s.triangles > 0 && s.bufferBytes > 0);
        assert.equal(s.worker !== null, data.order[i] === 'C');
        if (data.route === 'turn' && data.order[i] !== '0') assert(!s.refreshed);
      }
    }
  }
}
// Ratios and deltas use only observations from the same route, rate and repeat.
// The two directions are retained, so forward-only uploads are represented equally.
function compare(runs, other, baseline = 'A') {
  const pairs = runs[baseline].map((a, i) => {
    const x = median(a.map((f) => f.main)),
      y = median(runs[other][i].map((f) => f.main));
    return { ratio: x / y, delta: x - y };
  });
  const ratio = pairs.map((p) => p.ratio),
    delta = pairs.map((p) => p.delta);
  return { ratio: median(ratio), delta: median(delta), span: range(ratio) };
}
const summary = [],
  detail = [],
  bursts = [],
  steady = [],
  parts = [],
  edits = [],
  comparisons = [],
  gpu = [];
let version, host;
for (const [route, title] of Object.entries(names))
  for (const rate of [1, 4]) {
    const file = route + '-x' + rate + '.json';
    const data = await read(file);
    validate(data);
    assert(data.rate === rate && data.route === route);
    version ??= data.tabs.A.mapVersion;
    host ??= data.host;
    assert.deepEqual(data.host, host);
    const runs = {};
    const link = '[' + title + ' ×' + rate + '](' + file + ')';
    for (const m of modes) {
      const info = data.tabs[m];
      assert.equal(info.mapVersion, version);
      const series = (runs[m] = data.runs.map((r) =>
        r.frames.flatMap((samples) => samples.filter((_, i) => data.order[i] === m)),
      ));
      const all = series.flat(),
        loaded = all.filter((f) => f.loaded);
      const heap = (id) => mib(median(data.runs.map((r) => r.heap[id].usedSize)));
      const backing = (id) => mib(median(data.runs.map((r) => r.heap[id].backingStorageSize)));
      const bytes = all.map((f) => f.bufferBytes);
      detail.push([
        link,
        m,
        series.map((r) => r.length).join('+'),
        sample(series, 'main'),
        m === 'C' ? sample(series, 'worker') : '—',
        pair(
          all.map((f) => f.calls),
          0,
        ),
        pair(
          all.map((f) => f.triangles / 1000),
          1,
        ),
      ]);
      bursts.push([
        link,
        m,
        heap(m) + (m === 'C' ? ' + ' + heap('worker') : ''),
        backing(m) + (m === 'C' ? ' + ' + backing('worker') : ''),
        mib(Math.max(...bytes)),
        format(info.fullMs, 0),
        loaded.length,
        peak(loaded.map((f) => f.main)),
        m === 'C' ? peak(loaded.map((f) => f.worker)) : '—',
        peak(loaded.map((f) => f.loadToSubmit)),
      ]);
      if (m === 'B') {
        const costs = (key, filter = () => true) => {
          const set = all.filter(filter);
          return set.length
            ? pair(
                set.map((s) => s[key]),
                3,
              )
            : '—';
        };
        parts.push([
          link,
          costs('plan'),
          costs('cull'),
          costs('shadow'),
          costs('shadow', (f) => f.refreshed),
          costs('submit'),
          costs('upload', (f) => f.loaded),
          all.filter((s) => s.refreshed).length + '/' + all.length,
        ]);
      }
      if (route === 'houses') {
        for (const index of [600, 1200]) {
          const events = all.filter((f) => f.edit !== null && f.index === index);
          assert.equal(events.length, data.runs.length);
          edits.push([
            '×' + rate,
            m,
            index === 600 ? 'Вынуть' : 'Вернуть',
            pair(
              events.map((f) => f.edit),
              3,
            ),
            pair(events.map((f) => f.main)),
            m === 'C' ? pair(events.map((f) => f.worker)) : '—',
          ]);
        }
      }
      const query = all.flatMap((f) => (Number.isFinite(f.gpu) ? [f.gpu] : []));
      if (query.length) gpu.push([link, m, query.length, pair(query)]);
    }
    const b = compare(runs, 'B'),
      c = compare(runs, 'C');
    const warm = (f) => !f.loaded && !f.refreshed && f.edit === null;
    const cached = Object.fromEntries(
      ['A', 'B', 'C'].map((m) => [m, runs[m].map((r) => r.filter(warm))]),
    );
    const work = (m, k = 'main') => pair(cached[m].flat().map((f) => f[k]));
    steady.push([
      link,
      cached.A.flat().length,
      work('A'),
      work('B'),
      work('C'),
      work('C', 'worker'),
      format(compare(cached, 'B').delta),
      format(compare(cached, 'C').delta),
    ]);
    const chunks = compare(runs, 'A', '0');
    comparisons.push([
      link,
      format(chunks.ratio),
      format(chunks.delta),
      b.span,
      c.span,
      format(b.delta),
      format(c.delta),
      format(compare(runs, 'C', 'B').delta),
    ]);
    summary.push([
      title,
      rate,
      ...modes.map((m) => pair(runs[m].flat().map((f) => f.main))),
      pair(runs.C.flat().map((f) => f.worker)),
      [b, c].map((v) => format(v.ratio, 1)).join(' / '),
      [b, c].map((v) => format(v.delta)).join(' / '),
    ]);
  }
const reportTable = table(
  ['Маршрут', 'CPU', '0', 'A', 'B', 'C', 'Worker C', 'A/B · A/C', 'ΔB · ΔC'],
  summary,
);
const file = root + 'REPORT.md';
const report = await readFile(file, 'utf8');
const markers = /<!-- table -->[\s\S]*?<!-- end -->/;
assert(markers.test(report));
await writeFile(
  file,
  report.replace(markers, '<!-- table -->\n\n' + reportTable + '\n\n<!-- end -->'),
);
const tables = `# Измерения статического города

Источник каждой строки открывается по ссылке. Выпуск \`${version}\`.
${host.cpu}, ${host.logical} логических CPU, ${host.os}, Chrome ${host.chrome}. Значения времени в мс.

## Кадры

Медиана/p95 всех кадров, в скобках минимум…максимум медиан трёх повторов.
p95 — элемент с номером ceil(0,95 × N) в отсортированном ряду. Два кадра
на позу в каждом режиме. Количество кадров дано по повторам. Вызовы и
треугольники считаются в WebGL, включая экземпляры и обновления карты теней.

${table(['Маршрут', 'Код', 'Кадры', 'Главный', 'Worker', 'Вызовы', 'Тыс. треуг.'], detail)}

## Парная оценка

В каждом повторе взяты отношение и разность медиан для одной пары режимов
на одних и тех же позах. В отчёте — медианы трёх отношений и трёх разностей.
Поэтому их нельзя точно получить делением соседних столбцов общей таблицы.
Разность 0 − A включает смену материалов и теней. B − C показывает, сколько
дополнительно освобождается на странице при переносе работы B в Worker.

${table(['Маршрут', '0/A', '0 − A, мс', 'A/B, разброс', 'A/C, разброс', 'A − B, мс', 'A − C, мс', 'B − C, мс'], comparisons)}

## Кадры с готовой тенью

Для оценки постоянных расходов исключены кадры с обновлением карты теней,
загрузкой участка или изменением прозрачности. A, B и C обновлялись в одних
и тех же позах. N — число оставшихся кадров на режим. Здесь также указаны
медиана/p95 и парная разность медиан, в мс.

${table(['Маршрут', 'N', 'A', 'B', 'C', 'Worker C', 'A − B', 'A − C'], steady)}

## Память и загрузка

МиБ. CDP Runtime.getHeapUsage в конце каждого повтора, медиана без
принудительной сборки мусора. Для C приведены страница + Worker.
JS — usedSize, внешняя память — backingStorageSize. GL — максимум полезного
размера живых буферов по bufferData/deleteBuffer, без текстур, framebuffer
и расходов драйвера. Старт замерен один раз для каждой вкладки от начала
навигации до чтения пикселя загруженной сцены. Подгрузки после старта —
число кадров и максимумы синхронной работы, последний столбец включает
ожидание локального чтения и подготовки до отправки команд. Прочерк означает,
что события не было или метрика неприменима.

${table(['Маршрут', 'Код', 'JS', 'Внеш.', 'GL', 'Старт', 'Кадры загрузки', 'Главный max', 'Worker max', 'До отправки max'], bursts)}

## Из чего складывается B

Медиана/p95, мс. Планирование включает камеру и выбор участков для загрузки,
отсечение — тесты границ перед проходом цвета. Столбец теней включает
проверку кеша, рядом — стоимость только обновлений. Загрузка дана только
для кадров установки новых буферов. Квантили не складываются.

${table(['Маршрут', 'План', 'Отсечение', 'Тени', 'Обновление', 'Вызовы', 'Загрузка', 'Обновлений/N'], parts)}

## Пять домов

Медиана/p95 трёх переключений. Правка — смена диапазонов или видимости без
отрисовки. Остальные столбцы включают весь кадр с обновлением теней.

${table(['CPU', 'Код', 'Событие', 'Правка', 'Главный', 'Worker'], edits)}
${gpu.length ? '\n## Время GPU, мс\n\n' + table(['Маршрут', 'Код', 'Валидные запросы', 'Медиана/p95'], gpu) + '\n' : ''}`;
await writeFile(root + 'results/README.md', tables);
console.log(reportTable);
