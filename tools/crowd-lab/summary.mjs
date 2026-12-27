import assert from 'node:assert/strict';
import { format } from 'prettier';
import { readFile, writeFile } from 'node:fs/promises';

const load = async (file) =>
  JSON.parse(await readFile(new URL('./results/' + file, import.meta.url), 'utf8'));
const [slow, normal, render] = await Promise.all(
  ['cpu-4.json', 'cpu-1.json', 'render.json'].map(load),
);
const runs = [normal, slow];
const ordered = (xs) => [...xs].sort((a, b) => a - b);
function median(xs) {
  const values = ordered(xs),
    i = values.length >> 1;
  return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2;
}
const p95 = (xs) => ordered(xs)[Math.ceil(0.95 * xs.length) - 1];
// Subtracting decimal millisecond samples can move a midpoint just below the tie.
const num = (n, d = 2) => (Math.round(n * 10 ** d + 1e-8) / 10 ** d).toFixed(d).replace('.', ',');
const mib = (bytes) => bytes / 1048576;
assert.equal(slow.rate, 4);
assert.equal(normal.rate, 1);
assert.deepEqual(normal.pairs, slow.pairs);
for (const run of runs) {
  assert.equal(run.chrome, normal.chrome);
  assert.equal(run.renderer, normal.renderer);
  assert.equal(run.cpu, normal.cpu);
  assert.equal(run.visits.length, 3);
  assert.equal(run.frames, 10);
  for (const visit of run.visits) {
    assert.equal(visit.measurements.length, run.pairs.length);
    assert.deepEqual(visit.viewport, [1920, 1080, 1]);
    assert.ok(visit.isolated);
    for (const [index, [a, b]] of run.pairs.entries()) {
      const blocks = visit.measurements[index];
      assert.deepEqual(
        blocks.map((s) => s.mode),
        [a, b, b, a],
      );
      for (const block of blocks) {
        assert.equal(block.workMs.length, run.frames);
        assert.ok(block.workMs.every((x) => Number.isFinite(x) && x >= 0));
      }
    }
  }
}

function measure(run, index) {
  // For zero show absolute frame cost from the 0/50 control. Pair only
  // adjacent A/B blocks of the same visit at identical simulation times.
  const baseline = index === -1;
  const samples = [],
    visibility = [],
    medians = [],
    bytes = [];
  for (const visit of run.visits) {
    const blocks = visit.measurements[baseline ? 0 : index];
    const deltas = [];
    for (const [a, b] of [
      [0, 1],
      [3, 2],
    ]) {
      const first = blocks[a],
        second = blocks[b];
      first.workMs.forEach((v, i) => deltas.push(baseline ? v : second.workMs[i] - v));
      visibility.push(...blocks[baseline ? a : b].visible);
    }
    const memory = visit.memoryBytes[baseline ? 0 : blocks[1].mode];
    bytes.push(memory.usedSize + memory.backingStorageSize);
    medians.push(median(deltas));
    samples.push(...deltas);
  }
  const value = median(samples);
  const cell = `${num(value)} / ${num(p95(samples))} [${num(Math.min(...medians))}…${num(Math.max(...medians))}]`;
  return {
    value,
    cell,
    visible: visibility.length ? num(median(visibility), 0) : '—',
    memory: num(mib(median(bytes)), 1),
  };
}
const rows = [];
const labels = new Map();
for (let index = -1; index < normal.pairs.length; index++) {
  const [a, b] = index < 0 ? [0, 0] : normal.pairs[index];
  const [one, four] = runs.map((run) => measure(run, index));
  const label = index < 0 ? 'Улица, 0' : `${a} → ${b === 'avatars' ? '50 AvatarView' : b}`;
  labels.set(a + '-' + b, four.value);
  rows.push(
    `| ${label} | ${one.visible} | ${one.cell} | ${four.cell} | ${one.memory} / ${four.memory} |`,
  );
}

const total = labels.get('0-300'),
  increment = labels.get('100-300');
const compare = (ms, target) => `${num(ms)} мс при лимите ${num(target, 1)} мс`;
const passed = Number(total <= 1.5) + Number(increment <= 0.5);
const verdict = [
  'обе медианы выше целевых',
  'выполнен один из двух порогов',
  'оба порога выполнены',
][passed];
const times = (field) =>
  runs
    .map((run) =>
      ordered(run.visits.map((v) => v[field]))
        .map((x) => num(x, 1))
        .join(' · '),
    )
    .join(' | ');
const max = (run) =>
  Math.max(...run.visits.flatMap((v) => v.measurements.flat(1).flatMap((s) => s.workMs)));
const count = (pass) => render.full.calls.filter((c) => c.pass === pass).length;
const summary = `**При ×4 ${verdict}.** Для 300 прохожих относительно пустой улицы получилось ${compare(total, 1.5)}, для перехода от 100 к 300 — ${compare(increment, 0.5)}. Для 50 новых прохожих надбавка составила ${num(labels.get('0-50'))} мс, для 50 AvatarView — ${num(labels.get('0-avatars'))} мс.

| Пара | Видно B | ×1, мс | ×4, мс | МиБ ×1 / ×4 |
|---|---:|---:|---:|---:|
${rows.join('\n')}

Время на кадр дано как медиана / p95 [диапазон медиан трёх заходов]. В первой строке указано абсолютное время A из пары 0 → 50, далее — разности B − A. Память — медиана V8 с буферами после GC для всей сцены в указанном режиме. Самый долгий кадр занял ${num(max(normal))} / ${num(max(slow))} мс.

| Загрузка, мс (мин · медиана · p95) | ×1 | ×4 |
|---|---:|---:|
| Страница до готового кадра с 300 | ${times('readyMs')} |
| Из них создание рендерера толпы | ${times('setupMs')} |
| Отдельно модуль и создание 50 AvatarView | ${times('avatarSetupMs')} |

${normal.cpu}, Chrome ${normal.chrome}, 1920 × 1080, DPR 1. WebGL — \`${normal.renderer}\`. В контрольном кадре с 1000 прохожими в поле зрения ${render.full.visible}, для них ${count('main')} вызова на цвет и ${count('shadow')} на тени. В кадре с 30 м работал только дальний уровень.`;

if (process.argv.includes('--write')) {
  const path = new URL('REPORT.md', import.meta.url);
  const original = await readFile(path, 'utf8');
  const start = '<!-- results -->',
    end = '<!-- /results -->';
  assert.ok(original.includes(start) && original.includes(end));
  const report =
    original.slice(0, original.indexOf(start) + start.length) +
    '\n\n' +
    summary +
    '\n\n' +
    original.slice(original.indexOf(end));
  await writeFile(path, await format(report, { parser: 'markdown', printWidth: 100 }));
}
console.log(summary);
