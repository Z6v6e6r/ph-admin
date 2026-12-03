# LEVEL-07 — переносимый установочный пакет ЦУП

Документ описывает, как кандидат ЦУП собирается из чистого checkout, почему сборка больше не
зависит от внешней ссылки `node_modules` и как подготовленный пакет устанавливается и
откатывается. Production, Viva и платежи этим документом не затрагиваются.

## 1. Дефект, который закрывается

Кандидат `89403d2` содержал в индексе git символическую ссылку:

```
node_modules -> ../ph-admin-184/node_modules
```

Последствия для любого чистого checkout:

- `npm ci` удаляет эту ссылку из рабочего дерева, поэтому `git status` сразу становится
  грязным (` D node_modules`), а установка перестаёт быть воспроизводимой;
- если каталог `../ph-admin-184/node_modules` на машине существует, установка пишет и
  удаляет файлы **вне** репозитория;
- на другой машине ссылка висячая: сборка возможна только там, где вручную создан этот
  внешний каталог;
- `.gitignore` содержал `node_modules/`, шаблон с косой чертой не совпадает с символической
  ссылкой, поэтому ссылка и попала в индекс.

Исправление:

- ссылка удалена из индекса, в рабочем дереве её нет;
- `.gitignore` содержит `node_modules` (без косой черты), шаблон совпадает и с каталогом, и
  со ссылкой;
- добавлен гейт `scripts/check-installable-tree.mjs` (`node scripts/check-installable-tree.mjs`),
  который падает, если в индексе появится дерево зависимостей, внешняя или висячая ссылка,
  либо рассинхронизированный `package-lock.json`;
- гейт выполняется в CI до `npm ci` в рабочих процессах `game-restrictions`,
  `training-restrictions` и `residency-booking`.

## 2. Сборка из чистого checkout

```bash
git clone https://github.com/Z6v6e6r/ph-admin.git cup
cd cup
git checkout <candidate-sha>
npm ci --ignore-scripts          # ровно по package-lock.json
npm run build                    # tsc + копирование client-sdk в dist/
```

Для машины с недоступным или повреждённым глобальным кэшем npm используется локальный кэш:

```bash
npm ci --ignore-scripts --cache ./.npm-cache
```

Ни один шаг не обращается за пределами checkout, кроме реестра npm.

## 3. Сборка переносимого пакета

```bash
node scripts/build-portable-cup-package.mjs \
  --out outputs/level-83-installable-20261202/release \
  --sha <candidate-sha> \
  --cache ./.npm-cache \
  --pin r3Floor=<r3-floor-sha>
```

Скрипт `scripts/build-portable-cup-package.mjs`:

1. требует чистого дерева и точного совпадения `HEAD` с `--sha`;
2. прогоняет гейт installable-tree;
3. выполняет `npm ci` и `npm run build` по зафиксированному lockfile;
4. копирует `dist/`, `package.json`, `package-lock.json` и operator-ассеты в staging;
5. выполняет `npm ci --omit=dev` **внутри пакета**, поэтому у пакета своя production-ветка
   зависимостей и внешняя ссылка не нужна;
6. пишет `MANIFEST.json` и `SHA256SUMS`;
7. собирает `<package>.tar.gz`, файл `<package>.tar.gz.sha256` и `<package>.manifest.json`.

### Состав пакета

```
ph-admin-<sha12>-<yyyymmddHHMM>/
  MANIFEST.json      кандидат, родитель, окружение сборки, pins, счётчик и сводный digest
  SHA256SUMS         digest каждого файла пакета
  install.sh         атомарная установка релиза с автоматическим откатом
  rollback.sh        возврат на предыдущий или указанный релиз
  preflight.mjs      read-only проверка фактически установленной базы и сохранности поверхности
  release-scope.json machine-readable состав выпуска: модули, маршруты, права, коллекции, индексы
  dist/              собранный NestJS runtime и client-sdk
  package.json
  package-lock.json  lock, по которому собран упакованный node_modules
  node_modules/      только production-зависимости, без ссылок наружу
  deploy/            env-пример и README оператора
```

### Проверка целостности

```bash
shasum -a 256 -c SHA256SUMS       # macOS
sha256sum -c SHA256SUMS           # Linux
```

`MANIFEST.json` содержит `candidate.sha`, `candidate.tree`, `build.node`, `build.npm`,
`lockfile.sha256`, `build.externalNodeModulesRequired=false`, `symlinks` и `pins`
(например `r3Floor`), поэтому пакет можно сопоставить с точным коммитом, деревом и составом R3.

- `files.count` — число строк `SHA256SUMS` (все файлы пакета, включая `MANIFEST.json`,
  исключая сам `SHA256SUMS`); символические ссылки входят в этот список.
- `files.aggregateSha256` — SHA-256 отсортированных строк `<sha256>  <path>` для всех
  записей, кроме `SHA256SUMS` и `MANIFEST.json`; поле не создаёт циклической ссылки и
  пересчитывается независимо.
- `symlinks.entries` перечисляет каждую символическую ссылку пакета относительно его корня;
  сборщик падает, если ссылка абсолютная, висячая или выходит за пределы пакета.

### Preflight: фактически установленная база

Пакет не предполагает, какая версия ЦУП уже стоит. Перед копированием `install.sh`
выполняет `preflight.mjs` (read-only, без сети, Viva, MongoDB и Node-RED):

1. разрешает `<target>/current` и читает `MANIFEST.json` установленного релиза —
   `candidate.sha`, `candidate.tree`, `build.builtAt`, `pins`;
2. сравнивает эту базу с `--expect-base <sha>`; несовпадение — выход 4, база не
   определена и `--allow-unknown-base` не задан — выход 3;
3. проверяет, что каждый непустой runtime-файл действующей установки в защищённых
   префиксах (`subscriptions/`, `resident-services/`, `residency-check/`, `tournaments/`,
   `games/`, `integrations/viva/`, `payments`-пути, `web-push/`, `qr-links/` и остальные)
   присутствует в пакете; отсутствие — выход 5;
4. печатает JSON: установленный релиз, статус базы (`MATCH`/`MISMATCH`/`OBSERVED`/`UNKNOWN`),
   результат проверки поверхности и состав выпуска (модули, маршруты, права, коллекции, индексы).

Только для чтения:

```bash
./install.sh --target /opt/ph-admin-cup --expect-base <installed-sha> --preflight-only
```

`--preflight-only` ничего не копирует, не переключает и не перезапускает.

## 4. Установка и откат

```bash
tar -xzf ph-admin-<sha12>-<yyyymmdd>.tar.gz
cd ph-admin-<sha12>-<yyyymmdd>

# только копирование и переключение, без сервиса
./install.sh --target /opt/ph-admin-cup --no-restart

# с рестартом и проверкой health
./install.sh --target /opt/ph-admin-cup \
  --service phab-api --health http://127.0.0.1:3000/api/health \
  --allow-sha <candidate-sha>

# откат на предыдущий релиз
./rollback.sh --target /opt/ph-admin-cup --service phab-api \
  --health http://127.0.0.1:3000/api/health
```

Правила, заложенные в скрипты:

- пакет проверяется по `SHA256SUMS` до и после копирования;
- новый релиз раскладывается в `<target>/releases/<id>`, тумблер — симлинк `current`;
- предыдущий релиз запоминается в `previous` до переключения;
- при неудачном health check установка сама возвращается на предыдущий релиз;
- старые релизы удаляются только сверх `--keep` и никогда не трогают активный;
- скрипты не обращаются к Viva, MongoDB и не запускают миграции.

Скрипты поставляются как сценарий для оператора. В рамках этой задачи они **не запускались**
против реального или production-хоста.

## 5. Состав LEVEL-выпуска и подтверждение floor

Композиция выпуска 03.12.2026:

| Слой | Источник | Что даёт |
| --- | --- | --- |
| База | установленный runtime ЦУП, пин | действующие резидентство, подписки, оплаты, турниры, игры |
| Runtime LEVEL | PR #211 `be40a15c9f07b8c8bbf9c5878d9c7ad2e57bee6e` | модули GAME/TRAINING, 4 права RBAC, каталог в `VivaAdminService` |
| Артефакты LEVEL | #209 `aec045eccfbd1ea141b2903e3879f28d2d0fbee8` | панель ЦУП, индексы, CI-гейты, docs, сборщик пакета |
| Импорт каталога | #218 `2c3f79c7569806662cf14a5541447189917d6fbd` | сохранение принятого каталога без чтения Viva |

Runtime-файлы `src/game-restrictions/**` и `src/training-restrictions/**` в #211 и #209
побайтно совпадают; #209 добавляет только артефакты, #218 — только новые файлы
(`scripts/training-type-catalog-import*.mjs`, тест и раздел runbook). Поэтому выпуск
собран как #211 + аддитивные артефакты #209 + #218, без слияния веток резидентства.

Кандидат собран поверх R3-состава `1e44ae09252512aaee1881431521ea33ea83c912`
(наследник `658d0b4`), LEVEL-стороны `f7b131061377f8d2db7a95458930cbd038a16f3b` и
catalog-фикса `483e5c3d60c7e6747178ada0688fa4239c8b789e`. Эти значения фиксируются в
`pins.r3Floor`, `pins.levelSide` и `pins.catalogSide` при сборке пакета.

Требуется независимое техническое подтверждение точного R3 floor и include/exclude состава
от Codex (#13/#61). До получения ACK `r3FloorAck` остаётся `PENDING`, и пакет считается
проверенным кандидатом, а не согласованным составом. Манифест не подменяет этот ACK.

## 6. Ограничения

- production, Viva-запись, платежи, флаги и данные не затрагивались;
- установка на реальный хост не выполнялась;
- CI-прогон на этом SHA не подтверждён: рабочих процессов для ветки не запускалось;
- живой каталог Viva не читался: доверенный оператор и действующая GET-only авторизация
  не подтверждены.
