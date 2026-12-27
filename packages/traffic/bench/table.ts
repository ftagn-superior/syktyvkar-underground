import { readFile } from 'node:fs/promises';
import type { network } from '../tests/network.js';

const load = async (name: string) =>
  JSON.parse(await readFile('packages/traffic/results/' + name + '.json', 'utf8'));
const prefix = process.argv.includes('--first')
  ? 'first-'
  : process.argv.includes('--indexed')
    ? 'indexed-'
    : '';
const server: { ns: number[][]; period: number } = await load(prefix + 'server');
const { samples }: { samples: { index: number; rate: number; us: number[] }[] } = await load(
  prefix + 'browser',
);
const checks: { network: ReturnType<typeof network>[] } = await load(
  prefix ? 'initial-checks' : 'checks',
);

const mean = (a: number[]) => a.reduce((s, n) => s + n, 0) / a.length;
const fmt = (n: number) =>
  n
    .toFixed(5)
    .replace(/\.?0+$/, '')
    .replace('.', ',');
function row(name: string, series: number[][], divide: number) {
  const values = series.flat().sort((a, b) => a - b);
  const runs = series.map((a) => mean(a) / divide);
  const q = (p: number) => values[Math.ceil(values.length * p) - 1] / divide;
  const stats = [mean(values) / divide, q(0.5), q(0.95), q(0.99)].map((v) =>
    divide === 1 ? String(Math.round(v)) : fmt(v),
  );
  const fmtRun = (n: number) => (divide === 1 ? n.toFixed(1).replace('.', ',') : fmt(n));
  const spread = fmtRun(Math.min(...runs)) + '–' + fmtRun(Math.max(...runs));
  console.log('| ' + [name, ...stats, spread].join(' | ') + ' |');
}

console.log('| Выборка | Среднее | Медиана | p95 | p99 | Средние повторов |');
console.log('|---|---:|---:|---:|---:|---:|');
row('Сервер, мс/тик', server.ns, 1e6);
row(
  'Тик с решением, мс',
  server.ns.map((run) => run.filter((_, i) => (i + 1) % server.period === 0)),
  1e6,
);
for (const rate of [1, 4]) {
  const runs = server.ns.map((_, i) =>
    samples.filter((s) => s.index === i && s.rate === rate).flatMap((s) => s.us),
  );
  row('Chrome ×' + rate + ', мс/кадр', runs, 1000);
}
for (const [i, link] of checks.network[0].links.entries())
  row(
    'Клиент ' + link.delay + ' мс, Б/с',
    checks.network.map((run) => run.links[i].bytes),
    1,
  );
row(
  'Снимок, Б',
  checks.network.map((run) => run.sizes),
  1,
);
