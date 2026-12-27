import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { summarize } from './statistics.mjs';
const path = (f) => join(import.meta.dirname, f);
const read = (f) => JSON.parse(readFileSync(path('results/' + f + '.json')));
const { models, sizes, limits } = read('models');
const bench = read('bench');
const table = summarize(bench);
const { context, captures } = bench;
const sedan = models.find((m) => m.id === 'saloon');
assert.equal(sedan.outputSHA256, context.modelSHA256, 'Сначала повторите замер на текущем седане');
const format = (n) => n.toFixed(2).replace('.', ',');
const number = (n) => n.toLocaleString('ru-RU');
const pair = (model, key) => model.summary.map((v) => format(v[key])).join(' / ');
const rows = models.map(
  (m) =>
    `| [${m.title}](screens/${m.id}.svg) | ${m.triangles.join(' / ')} | ${m.inputBytes} → ${m.outputBytes} | ${pair(m, 'max')} | ${pair(m, 'rgb')} |`,
);
const total = (field) => models.reduce((sum, m) => sum + m[field], 0);
const max = (i) => format(Math.max(...models.map((m) => m.summary[i].max)));
const mixed = captures.find((c) => c.name === 'mixed');
const detail = 500 * sedan.triangles[0];
const round = (n) => n.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
const range = (s) => `${round(s.median)} / ${round(s.p95)} [${round(s.min)}…${round(s.max)}]`;
const timings = table.map(
  ({ count, rate, threadUs: t }) =>
    `| ${count} ×${rate} | ${range(t.detail)} | ${range(t.lod)} | ${range(t.difference)} |`,
);
const outcome = table
  .filter((r) => r.count === 500)
  .map(
    (r) =>
      `${r.threadUs.difference.median > 0 ? '+' : ''}${round(r.threadUs.difference.median)} мкс при ×${r.rate}`,
  )
  .join(', ');
const failures = models.filter(
  (m) =>
    m.summary.some((q, i) => q.max > [2, 5][i]) ||
    m.triangles.some((n, i) => i > 0 && n > limits[i - 1]),
);
const text = `# Три уровня одной модели

На [общем плане](screens/500-mixed.png) для 500 седанов число треугольников снизилось с **${number(detail)} до ${number(mixed.triangles)}** (−${round(100 * (1 - mixed.triangles / detail))} %). Медиана парной разницы работы главного потока составила **${outcome}**. На 10, 100 и 500 машинах один вызов для подробных или три для смешанной группы, плюс один на фон. [Вблизи](screens/500-near.png) видна часть колонн, [вдали](screens/500-far.png) все 500 рисуются одним вызовом.

${failures.length ? 'Выход за лимиты у ' + failures.map((m) => m.title).join(', ') + '.' : 'Все 15 уложились в бюджеты ' + limits.join(' / ') + ' и пороги 2 / 5 %.'} Максимальные отличия силуэта — ${max(0)} и ${max(1)} %. Суммарный размер GLB вырос до ${number(total('outputBytes'))} байт с ${number(total('inputBytes'))}.

| Модель и лист | Треугольники П / С / Д | Байт вход → GLB | Силуэт С / Д, % | Цвет С / Д, % |
|---|---:|---:|---:|---:|
${rows.join('\n')}

## Главный поток, мкс на кадр

Медиана / p95 [разброс медиан трёх повторов]. A и B показывают надбавку к пустой сцене. Последняя колонка сравнивает пары напрямую. Отрицательные значения сохранены.

| Машин × замедление | A · подробные | B · уровни | B − A |
|---|---:|---:|---:|
${timings.join('\n')}

Chrome ${context.chrome}, ${context.viewport.width}×${context.viewport.height}, DPR ${context.dpr}, ${context.cpu}, ${context.logicalCPUs} vCPU, ${context.adapter}. Рендерер WebGL — \`${context.renderer}\`.
CDP \`Emulation.setCPUThrottlingRate\`, фон–A–B–B–A–фон ×${bench.repeats}, ${bench.warmup} прогревочный и ${bench.samples} измеренных кадров на блок. Каждый кадр сопоставлен с кадром того же номера в своей половине повтора. Chrome Trace \`tts\` охватывает подготовку списка и отправку команд без ожидания отрисовки. [Сырые данные](results/bench.json) и [сводка](results/summary.json) содержат также длительность JS с учётом вытеснения. При ×4 велик разброс на общей машине.

## Повторение из корня

Node 26.10, pnpm 12.18, установленный Google Chrome. Общие файлы, игра и сервер без изменений. Новых зависимостей нет.

\`\`\`sh
pnpm install --frozen-lockfile && pnpm build && pnpm check && pnpm test
cd tools/model-lod
node cli.mjs all && node verify.mjs && node --test *.test.mjs
node cli.mjs output/source/saloon.glb --keep wheel-1-l,wheel-1-r,wheel-2-l,wheel-2-r --medium 2000 --far 300
node smoke.mjs && node bench.mjs && node report.mjs
node server.mjs # http://127.0.0.1:8088
\`\`\`

## Допущения

- Театр, «Трудовая слава», крупнейшая остановка и семь следующих kit по числу треугольников. При равенстве — по ID. Берёзы экспортированы из рецептов. Для пяти авторских машин проверены отдельные оси колёс.
- Восемь азимутов и верх. С и Д сравниваются с подробной при ${sizes[1]} и ${sizes[2]} px по длинной стороне. Силуэт — худшая по ракурсам сумма абсолютных разностей покрытия пикселей, делённая на площадь эталона (4×4 пробы). Цвет — средняя абсолютная ошибка sRGB на объединении масок в долях шкалы. [По ракурсам](results/models.json) · [Формат и ограничения](README.md).
- ${context.graphics === 'software' ? 'SwiftShader. Аппаратное ускорение не измерено.' : 'Аппаратные запросы таймера приведены в сводке только при наличии всех отсчётов.'} Интеграция в игру, SQL и мобильные устройства не проверялись. ${bench.resumedAfter ? 'После перезапуска Chrome первые ' + bench.resumedAfter + ' завершённых повторов сохранены, остальные серии сняты заново. ' : ''}При повторной сборке совпали SHA-256 всех GLB, листы и JSON моделей.
`;
writeFileSync(path('results/summary.json'), JSON.stringify(table, null, 2) + '\n');
writeFileSync(path('REPORT.md'), text);
