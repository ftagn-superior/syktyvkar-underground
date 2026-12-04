# S-98. Инкрементальная публикация статики

Базовая версия стенда — `82a26c207899d6f26b68cf7508b396ecec6d87e5`, ветка `agent/codex/27a83a5d3470`. Версия для сравнения находится в ветке `s98/incremental-static-publication`. Команды R1–R5, настройки PostgreSQL и определение клиентских метрик приведены в [инструкции к стенду](s98-baseline-profile.md). Пороги и правила принятия решений заданы в [спецификации Claude](https://multica.ftagn.xyz/superior/issues/S-98#comment-01a240d8-b3a9-77bc-ae9d-81c001ab7710).

Полный и инкрементальный издатели используют один код для ячеек, пакетов, HLOD и manifest. Worker хранит зафиксированную базу и последний кандидат. Входящая ревизия, `beforeMapVersion` и `layoutHash` определяют базу каждой правки. Затронутые ячейки определяются по старым и новым bounds владельца и его опор. Запись связывает файлы только при равных SHA-256 в двух манифестах. После `EXDEV` или `EPERM` она копирует и проверяет файл. Закрытие staging, COMMIT и активация остаются отдельными этапами.

## Проверки корректности

- На 200 воспроизводимых правках terrain-v2 полная сборка служит эталоном для manifest, его сериализованных байтов, `mapVersion`, `simulationConfigHash`, `layoutHash`, `compatibilityHash`, дельты геометрии, `changedCellIds`, списка путей и содержимого всех файлов. Фикстура с ячейками по 10 м покрывает границу, угол четырёх ячеек, опору за ячейкой владельца, край карты, первое и последнее вхождение ассета, смену ссылок на packs в неизменившейся ячейке и повторный хеш.
- Тесты выбора базы строят и оставляют незафиксированный кандидат, отправляют следующую правку от SQL-базы, пересоздают worker и вводят ошибку инкремента. Отдельно проверяются восстановление из повреждённого кеша, сбой записи с удалением staging, копирование при отказе hard link и доступ к файлу после удаления имени в старом каталоге.
- Интеграционные тесты проверяют вход и переподключение до и сразу после S7, HTTP-доступ к прежним файлам до подтверждения, десять пар одновременных правок двух администраторов, отказ и повтор COMMIT, ревизию и хеши после рестарта из PostgreSQL. Для имитации старой схемы тест миграции снимает добавленный в v9 столбец `voice_muted`.
- Проверка собранного `dist/server/preparation-worker.mjs` сопоставляет файлы с независимой полной публикацией из TypeScript. Для terrain-v1 проверяется удаление, для terrain-v2 — размещение с основанием и подходом и последующее удаление, для снимка города — три удаления исходных объектов с опорами.

Запускайте из корня репозитория после `pnpm install --frozen-lockfile`, `pnpm exec playwright install chromium` и `pnpm build`. Для SQL-тестов и браузеров укажите `SU_TEST_DATABASE_URL` на отдельный PostgreSQL с правом создания схем.

```bash
export SU_LAYOUT_VERIFY_FULL=1
pnpm exec vitest run apps/server/src/layout packages/world-release packages/visual-build \
  packages/simulation/src/static-{placement,removal,replacement}.test.ts \
  tests/integration/{static-layout,static-placement-guard,static-placement,static-removal,terrain-live-placement,items}.test.ts \
  apps/client/src/{network/session,streaming/cells,ui/static-placement,ui/static-removal}.test.ts \
  tests/static-layout-profile-metrics.test.ts
node --import tsx tests/static-layout-built-worker.ts
SU_LAYOUT_PROFILE_SNAPSHOT=/path/to/ring-block-layout-r21027.json node --import tsx tests/static-layout-built-worker.ts
pnpm test:static-placement:browser
pnpm test:static-removal:browser
```

## Город и проверка главного потока

Снимок `ring-block-layout-r21027.json` из S-64 имеет SHA-256 `dddab3cd209b2cdc15d982e3d997671c7ebfa5ee4e79310b2f75aea6e5e60113`. На входе 5 726 активных объектов, ревизия 21027, `mapVersion=daf6330c1cf23cfa48fe7ffbc1ac8821b5b63f7ee493678f4fa1745b63634fd8`. На трёх удалениях с полной побайтовой проверкой записано по 6 файлов (10,2–11,6 МБ), переиспользовано 17 755–17 761 файл (353,0–354,4 МБ). В запись входит сам manifest.

Отдельная серверная проба восстанавливает снимок в чистой SQL-схеме. Один SDK-администратор удаляет 11 разных исходных объектов с опорами, первая правка исключена. До и после проверки по ссылке использованы те же объекты в том же порядке и штатный режим worker. Эта проба относится к условию раздела 2 спецификации. Браузерная R2 отдельно измеряет C7, C8 и C10.

| Серверная проба, 10 удалений            | p50, мс | p90, мс | max, мс |
| --------------------------------------- | ------: | ------: | ------: |
| `postWorkerMs`, до проверки по ссылке   |   345,8 |   422,2 |   470,1 |
| `postWorkerMs`, с проверкой по ссылке   |   243,9 |   277,7 |   279,0 |
| Worker, сборка + запись после изменения | 1 740,7 | 1 873,3 | 1 959,4 |

Измеренный p90 422,2 мс превысил условие 15 мс для изменения проверки на главном потоке. Сохраняются ссылки на совпавшие объекты и сравнение значений при несовпадении ссылок. Глобальные хеши manifest, проверка покрытия и создание имён файлов по-прежнему потребляют время на городе. В этой пробе превышен ориентир R2 120 мс.

```bash
SU_LAYOUT_VERIFY_FULL=0 SU_LAYOUT_PROFILE_SNAPSHOT=/path/to/ring-block-layout-r21027.json \
  node --import tsx tests/static-layout-city-removals.ts
node --import tsx tests/static-layout-worker-memory.ts
node --import tsx tests/static-layout-worker-memory.ts --burst
```

Для RSS используется отдельный процесс с одним собранным worker и драйвером. Node сообщает RSS всего процесса, а V8 сообщает занятую и выделенную память конкретного worker. По умолчанию после 20 прогревочных правок следуют 60 с игровым cooldown. Вариант `--burst` проверяет два последовательных окна по 60 без пауз на многоклеточной фикстуре. На этом стенде RSS вырос с 186,5 до 223,8 МБ (+20,0%) за 60 правок с cooldown. Занятая куча worker выросла с 13,2 до 16,0 МБ, выделенная — с 48,9 до 80,4 МБ. В двух окнах без пауз RSS изменился на +25,8% и +2,0%. Порог +10% за первые 60 правок превышен в обоих режимах.

## Сравнение для Gemini

Используйте базовую и новую ветки в отдельных checkout на одной машине. Стенд и расчёт перцентилей в обоих checkout идентичны. Для сравнения производительности задайте `SU_LAYOUT_VERIFY_FULL=0`. Значение `1` включает дополнительную полную сборку и чтение каждого staged-файла для проверки. Строки `mode`, `fallbackReason`, `writtenFiles/Bytes` и `linkedFiles/Bytes` позволяют отдельно учитывать холодный путь и проверить переиспользование.

```bash
export SU_LAYOUT_VERIFY_FULL=0 SU_LAYOUT_PROFILE_VARIANT=after SU_LAYOUT_PROFILE_CLIENTS=2
export SU_LAYOUT_PROFILE_REQUIRE_TERRAIN=true
SU_LAYOUT_PROFILE_WORLD=terrain SU_LAYOUT_PROFILE_POSITION=-12,-5 \
  SU_LAYOUT_PROFILE_OPERATIONS=15 SU_LAYOUT_PROFILE_OUTPUT=output/s98-r1-b1 \
  node --import tsx tests/static-layout-live-profile.ts
SU_LAYOUT_PROFILE_WORLD=ring-block SU_LAYOUT_PROFILE_SNAPSHOT=/path/to/ring-block-layout-r21027.json \
  SU_LAYOUT_PROFILE_VIEWPORT_WIDTH=320 SU_LAYOUT_PROFILE_VIEWPORT_HEIGHT=200 \
  SU_LAYOUT_PROFILE_OPERATIONS=15 SU_LAYOUT_PROFILE_OUTPUT=output/s98-r2-b \
  node --import tsx tests/static-layout-live-profile.ts
```

Для R1 порядок половин двух вариантов — A1, B1, A2, B2. Полную матрицу R1–R5 и сравнение клиентских метрик проводит Gemini. Короткие локальные проверки, параметры окружения и сырые трассы опубликованы в S-98.
