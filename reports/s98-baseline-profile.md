# Базовый профиль размещения и удаления S-98

Стенд запускает сервер и worker из исходников, собранный игровой клиент в Chromium и отдельную сессию браузера для каждого игрока. Автор подтверждает выбор в инструментах `/motherlode` и `/vilievna`. Первый наблюдатель движется в ближней зоне. Положение скамейки фиксируется на весь прогон.

## Подготовка

В корне checkout нужны Node из `.node-version`, pnpm 12.18.0, Chromium для установленной версии Playwright и отдельный PostgreSQL. У роли БД должны быть права подключения и создания схем. Стенд создаёт случайную схему, выполняет миграции, владеет созданными таблицами и удаляет схему при завершении. Для сравнения используйте один и тот же компьютер, режим GPU и viewport. Запускайте серии последовательно, на свободном PostgreSQL, после завершения сборки и Vitest.

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm build
```

Укажите тестовую БД в `SU_TEST_DATABASE_URL`. Для нового локального PostgreSQL 17 под обычной учётной записью Linux можно создать одноразовый кластер с закрытым Unix-сокетом. На стенде от root команды создания и запуска кластера выполнялись от системного пользователя postgres.

```bash
pgbin=$(pg_config --bindir)
pgdir=$(mktemp -d)
"$pgbin/initdb" -D "$pgdir/data" -U profile -A trust --no-locale
"$pgbin/pg_ctl" -D "$pgdir/data" -o "-c listen_addresses='' -k $pgdir -p 55498" -l "$pgdir/postgres.log" -w start
export SU_TEST_DATABASE_URL="postgresql://profile@localhost/postgres?host=$pgdir&port=55498"
```

После последнего прогона этот экземпляр можно остановить командой `"$pgbin/pg_ctl" -D "$pgdir/data" -m fast -w stop`.

## Серии

Каждая команда создаёт новую комнату и SQL-схему. `OPERATIONS=15` означает 15 размещений и 15 удалений после одной прогревочной пары. Прогрев входит в сырые записи с `measured: false`. Имя варианта, SHA checkout, признак локальных изменений, Node, CPU, версия PostgreSQL, Chromium, GL-рендерер, viewport, версия протокола и исходная публикация сохраняются в JSON.

```bash
profile() { node --import tsx tests/static-layout-live-profile.ts; }
export SU_LAYOUT_PROFILE_REQUIRE_TERRAIN=true
export SU_LAYOUT_PROFILE_CLIENTS=2
export SU_LAYOUT_PROFILE_VARIANT=baseline

# R1, первая половина серии, terrain-v2 с двухуровневой графикой и опорами
SU_LAYOUT_PROFILE_WORLD=terrain SU_LAYOUT_PROFILE_OPERATIONS=15 \
  SU_LAYOUT_PROFILE_OUTPUT=output/s98-r1-a1 profile
```

Вторая половина R1 запускается той же командой с `SU_LAYOUT_PROFILE_OUTPUT=output/s98-r1-a2`. Для сравнения двух реализаций порядок половин на одном стенде — A1, B1, A2, B2. Каждый checkout должен обслуживать свой собранный клиент. Используйте `runs[0].position` из первой половины для фиксации точки в остальных, например `SU_LAYOUT_PROFILE_POSITION=-12,-5` для такой пары X и Z. Сверяйте отправленные координаты в `browsers[0].trace.request.position` и исходные прогретые ячейки в `before[].session.streaming`.

Когда готовы два собранных checkout, обе половины каждой версии можно чередовать из одного терминала. В примере пути к checkout передаются через `S98_BEFORE` и `S98_AFTER`. Каталоги результатов находятся внутри соответствующего checkout.

```bash
r1_half() (
  cd "$1" || exit 1
  SU_LAYOUT_PROFILE_WORLD=terrain SU_LAYOUT_PROFILE_CLIENTS=2 SU_LAYOUT_PROFILE_OPERATIONS=15 \
    SU_LAYOUT_PROFILE_VARIANT="$2" SU_LAYOUT_PROFILE_OUTPUT="output/s98-r1-$3" \
    node --import tsx tests/static-layout-live-profile.ts
)
r1_half "$S98_BEFORE" baseline a1 && r1_half "$S98_AFTER" after b1 && \
  r1_half "$S98_BEFORE" baseline a2 && r1_half "$S98_AFTER" after b2
```

Для R2 нужен JSON `WorldLayoutSnapshot` из совместимого выпуска `ring-block`. Его можно получить штатной командой `SU_WORLD=ring-block pnpm world:layout:export --file data/map-layout.json` на копии сохранённой БД с доступным слотом владельца мира. Нужны все экземпляры, включая отключённые, их позы и ревизии, а также `worldId`, `revision`, `seedVersion` и `assetReleaseVersion`. Аккаунты, позиции игроков и остальные таблицы оператора не требуются. Стенд восстанавливает статику в своей схеме и сверяет начальный mapVersion с публикацией экспорта. SHA-256 исходного JSON попадает в отчёт.

```bash
# R2, сохранённый город, 15 размещений и 15 удалений
SU_LAYOUT_PROFILE_WORLD=ring-block SU_LAYOUT_PROFILE_SNAPSHOT=data/map-layout.json \
  SU_LAYOUT_PROFILE_VIEWPORT_WIDTH=320 SU_LAYOUT_PROFILE_VIEWPORT_HEIGHT=200 \
  SU_LAYOUT_PROFILE_OPERATIONS=15 SU_LAYOUT_PROFILE_OUTPUT=output/s98-r2-a profile
```

Параметр мира по умолчанию — `ring-block`. Для него используются `dist/worlds/ring-block` и `dist/model-catalogs/ring-block`. Если версия ассетов экспорта отличается, укажите соответствующие каталоги через `SU_LAYOUT_PROFILE_RELEASE` и `SU_LAYOUT_PROFILE_CATALOG`. Требуется полный авторский выпуск с manifest, ресурсами, `authoring.json`, закрытыми данными рельефа и графики и соответствующий каталог моделей с политикой размещения. Запуск города без `SU_LAYOUT_PROFILE_SNAPSHOT` помечается как `authored seed`. Он пригоден для проверки запуска. R2 использует режим `saved`.

```bash
# R3, после оптимизации, CDP на каждой странице, 60 мс и 20 Мбит/с в каждую сторону
SU_LAYOUT_PROFILE_VARIANT=after SU_LAYOUT_PROFILE_WORLD=terrain SU_LAYOUT_PROFILE_NETWORK=cdp \
  SU_LAYOUT_PROFILE_OPERATIONS=15 SU_LAYOUT_PROFILE_OUTPUT=output/s98-r3-b profile

# R4, после оптимизации, автор и два наблюдателя
SU_LAYOUT_PROFILE_VARIANT=after SU_LAYOUT_PROFILE_CLIENTS=3 SU_LAYOUT_PROFILE_WORLD=terrain \
  SU_LAYOUT_PROFILE_OPERATIONS=10 SU_LAYOUT_PROFILE_OUTPUT=output/s98-r4-b profile
```

`SU_LAYOUT_PROFILE_RENDERER=default` запускает Chromium с системным GL. Проверяйте фактический рендерер в `before[].rendering.renderer`. Для медленного прогрева города на SwiftShader ожидание готовности страницы задаётся `SU_LAYOUT_PROFILE_READY_TIMEOUT_MS` (по умолчанию 300000). `SU_LAYOUT_PROFILE_SLOW_CLIENT=1` добавляет задержку manifest на 5 с последнему браузеру в прогревочной паре. Для проверки холодного пути сохраняйте первый ответ после каждого нового запуска отдельно от тёплой серии.

## Чтение результатов

В каталоге результата `profile.json` содержит окружение и все прогоны, `clients-N.json` — один прогон, `clients-N-progress.json` — законченные операции. При ошибке прогон сохраняет диагностику и завершается с ненулевым кодом.

- Связь между браузерами и сервером задают `worldEpoch`, `operationId` и ревизия. В `browsers[].trace` время дано в миллисекундах `performance.timeOrigin + performance.now()`. Серверные метки отсчитываются от `staticPlacementTimeOrigin` из `/api/diagnostics`. В `staticPlacementHistory` хранятся последние 64 опубликованные правки.
- `confirmedAt` (C0) и `sentAt` (C1) относятся к автору. Каждый браузер отмечает `receivedAt` (C2/O2), синхронный swap C6, затем C7/O7 на первом `onAfterRenderObservable`. Стенд прямо на этом кадре проверяет наличие или отсутствие ближнего объекта. Это момент рендера сцены. Для оценки полного проявления при размещении к нему добавляется действующая длительность fade. `readyAt` (C8) соответствует отправке `layoutApplied`, `resultAt` (C9) — ответу на команду, `controlsAt` (C10) — успешному `areaResult` плана `layout`.
- `manifestMs` включает HTTP, разбор и проверку хеша manifest. Отдельно записываются чтение заголовка мира и ожидание сетевого snapshot нужной ревизии. `cellsMs` измеряет фазу A с физикой и применимыми для мира ресурсами ячеек. `groupsWaitMs` включает сверку ячеек перед фазой B. `groupsMs`, `adoptWaitMs` и `swapMs` показывают подготовку графических групп, ожидание готового кадра для swap и сам swap.
- Сервер пишет S0 при получении запроса, S1 после первой проверки writer, S2 при отправке snapshot, время после возврата worker до конца adopt, начало и длительность паузы, подтверждение COMMIT, S7 при рассылке и S9 при освобождении слота. `maxTickIntervalMs` учитывает интервалы реальных шагов симуляции внутри [S0, S7], включая части интервалов на обеих границах. Стадии build разделяют подготовку базы, валидацию, ассеты, опоры, ячейки, packs, графику, manifest и проверку дельты. На базовом коммите режим `full`, в `writtenFiles/writtenBytes` входит manifest, счётчики ссылок и `linkMs` равны нулю.
- `browsers[].windows` содержит интервалы между завершёнными кадрами дольше 50 мс, число кадров, p95 и p99. Окно операции начинается в C1 автора и длится до C8 соответствующего браузера плюс 1 с. Контрольное окно той же длины заканчивается в C1. Интервал относится к окну по времени завершения кадра. Если за окно не завершился ни один кадр, перцентили длительности принимают значение `null`. В агрегатах указано число доступных выборок.
- `summary.place` и `summary.remove` содержат p50, p90 и max по измеренным операциям. Для паузы дополнительно сохраняется p95. Основные поля — `author.confirmToFirstFrameMs`, `author.confirmToControlsMs`, `observer-1.updateToFirstFrameMs`, `*.updateToReadyMs` и `server.requestToBroadcastMs`. Две половины одной серии сравниваются также по отдельности, чтобы видеть разброс p50.
