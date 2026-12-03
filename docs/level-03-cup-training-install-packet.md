# LEVEL-03 · точный пакет установки ЦУП: LEVEL + TRAINING и индексы

Статус: **подготовка пакета**. Документ фиксирует ровно один обратимый этап — **INSTALL**
(см. `docs/level-training-independent-release.md`): код LEVEL/TRAINING на целевом ЦУП,
четыре коллекции TRAINING, пять индексов, страница «Уровни → Ограничения тренировок» при
выключенном guard. Установка, перезапуск сервиса, изменение `.env` и включение флагов —
отдельные действия владельца в согласованное окно; этот пакет их не выполняет.

## 1. Что именно устанавливается

- кандидат: `aec045eccfbd1ea141b2903e3879f28d2d0fbee8` (PR #209, B1 принят Hermes #70);
- дерево кандидата: `77278f51f0b6e337f4eecfd3f476cc84e3e93090`;
- Node.js 22.x (`NODE_MAJOR=22` в `deploy/server-147/install.sh`);
- БД TRAINING: `games` — фиксируется явно `TRAINING_RESTRICTIONS_MONGODB_DB=games`
  (иначе имя БД наследуется от `PLAYER_RATINGS_MONGODB_DB` / `GAMES_MONGODB_DB`);
- подсистема LEVEL: существующая вкладка «Уровни» (`PLAYER_RATING_ADMIN_ENABLED`) плюс новая
  страница «Уровни → Ограничения тренировок» и её API.

Кандидат — голова открытого PR #209, а не `main`. Сборка и установка допускаются только из
этих точных SHA/дерева; сборка из `main` или из ветки без сверки дерева считается другим
кандидатом.

## 2. Хранилище и индексы (обязательное предусловие)

В production runtime индексы **не создаёт**: `src/common/mongo-index.guard.ts` при
`NODE_ENV=production` только читает `listIndexes()` и падает с
`MONGO_INDEX_NOT_READY:<collection>:<index>` при отсутствии или несовпадении индекса.
Поэтому индексы создаются оператором **до** включения флагов и **до** первого запроса к
странице.

Коллекции (БД `games`):

| Коллекция | Назначение | Индексы |
| --- | --- | --- |
| `training_level_rule` | текущее правило на тип Viva | unique `{typeId:1}` — `training_level_rule_type_uq` |
| `training_level_rule_event` | неизменяемый журнал изменений | unique `{idempotencyKey:1}` — `training_level_rule_event_idem_uq`; `{occurredAt:-1,id:-1}` — `training_level_rule_event_time_id`; `{typeId:1,occurredAt:-1,id:-1}` — `training_level_rule_event_type_time_id` |
| `training_type_catalog` | последний доверенный снимок каталога Viva | unique `{tenantId:1}` — `training_type_catalog_tenant_uq` |
| `training_restrictions_meta` | монотонная ревизия набора правил | только встроенный `_id`; отдельных индексов нет |

Создание коллекций не требуется отдельным шагом: `createIndex` создаёт коллекцию неявно.
`training_restrictions_meta` появляется при первой записи правила. Пустой набор правил —
законное состояние «ограничений нет» и совпадает с текущим поведением; backfill не нужен.

План индексов в операторском скрипте и в `TrainingRestrictionsRepository.ensureIndexes`
обязан совпадать; это проверяет `test/training-install-packet.test.mjs`.

## 3. Точный порядок INSTALL

Все команды выполняются на целевом ЦУП из git-checkout'а кандидата `/opt/ph-admin` тем же
Node 22, которым запущен сервис. В переносимом пакете (`deploy/portable`, только `dist/`)
каталога `scripts/` нет, поэтому индексы применяются из checkout'а того же SHA; сам пакет
MongoDB не касается. URI Mongo не вставляется в командную строку и не попадает в history: он читается с
терминала в переменную окружения. Сам скрипт секреты не печатает.

### Шаг 0. Preflight

```bash
cd /opt/ph-admin
git rev-parse HEAD            # aec045eccfbd1ea141b2903e3879f28d2d0fbee8
git rev-parse HEAD^{tree}     # 77278f51f0b6e337f4eecfd3f476cc84e3e93090
git status --porcelain        # пусто
node -v                       # v22.x
```

Любое расхождение SHA/дерева или грязное дерево останавливает установку: это другой
кандидат. Для существующего контура обновление — `deploy/server-147/update.sh`; для нового —
`deploy/server-147/install.sh`, но шаг 1 всё равно выполняется до включения флагов.

### Шаг 1. Pre-state индексов (ожидается exit 1)

```bash
cd /opt/ph-admin
read -rsp 'Mongo URI: ' TRAINING_RESTRICTIONS_MONGODB_URI; echo
export TRAINING_RESTRICTIONS_MONGODB_URI
export TRAINING_RESTRICTIONS_MONGODB_DB=games
export NODE_ENV=production
node scripts/training-restrictions-indexes.mjs --check
```

На чистой БД это **штатный** отказ проверки (exit 1): все пять индексов перечислены как
отсутствующие. На действующей БД часть индексов может уже существовать — тогда `--check`
завершается 0 и в `missing` пусто; и в том и в другом случае вывод сохраняется как pre-state.
Если `TRAINING_RESTRICTIONS_MONGODB_URI` не задан, скрипт берёт `PLAYER_RATINGS_MONGODB_URI`
или `MONGODB_URI` — для точности задаётся явно.

```text
{"collection":"training_level_rule","missing":["training_level_rule_type_uq"]}
{"collection":"training_level_rule_event","missing":["training_level_rule_event_idem_uq","training_level_rule_event_time_id","training_level_rule_event_type_time_id"]}
{"collection":"training_type_catalog","missing":["training_type_catalog_tenant_uq"]}
```

### Шаг 2. Применение индексов (единственная мутация пакета)

```bash
cd /opt/ph-admin
read -rsp 'Mongo URI: ' TRAINING_RESTRICTIONS_MONGODB_URI; echo
export TRAINING_RESTRICTIONS_MONGODB_URI TRAINING_RESTRICTIONS_MONGODB_DB=games NODE_ENV=production
TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM node scripts/training-restrictions-indexes.mjs --apply
```

Скрипт сначала проверяет дубликаты для всех unique-индексов, затем создаёт индексы и печатает
построчную проверку. Ожидаемый результат — exit 0 и ровно эти четыре строки, в этом порядке:

```text
{"collection":"training_level_rule","missing":[]}
{"collection":"training_level_rule_event","missing":[]}
{"collection":"training_type_catalog","missing":[]}
training restrictions indexes: apply OK
```

Мутация ограничена индексами: данные правил, журнала, каталога и meta не меняются.
Повторный запуск идемпотентен. Без `TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM` скрипт
отказывается (exit 3); без URI — exit 2.

### Шаг 3. Post-check (ожидается exit 0)

```bash
cd /opt/ph-admin
read -rsp 'Mongo URI: ' TRAINING_RESTRICTIONS_MONGODB_URI; echo
export TRAINING_RESTRICTIONS_MONGODB_URI TRAINING_RESTRICTIONS_MONGODB_DB=games NODE_ENV=production
node scripts/training-restrictions-indexes.mjs --check
unset TRAINING_RESTRICTIONS_MONGODB_URI
```

```text
{"collection":"training_level_rule","missing":[]}
{"collection":"training_level_rule_event","missing":[]}
{"collection":"training_type_catalog","missing":[]}
training restrictions indexes: check OK
```

### Шаг 4. Readback индексов (независимо от скрипта)

Подключение — тем же URI из хранилища секретов, без вставки секретов в историю shell:

```js
db.getName()                                              // games
db.getCollectionNames().filter(n => n.startsWith('training_')).sort()
// [ "training_level_rule", "training_level_rule_event", "training_type_catalog" ]
db.training_level_rule.getIndexes()
// _id_ и { v:2, key:{typeId:1}, name:"training_level_rule_type_uq", unique:true }
db.training_level_rule_event.getIndexes()
// _id_, training_level_rule_event_idem_uq, training_level_rule_event_time_id,
// training_level_rule_event_type_time_id
db.training_type_catalog.getIndexes()
// _id_ и { v:2, key:{tenantId:1}, name:"training_type_catalog_tenant_uq", unique:true }
```

`training_restrictions_meta` в списке отсутствует до первой записи правила — это норма.

### Шаг 5. `.env`: точные строки уровня INSTALL

Добавить/заменить в `/opt/ph-admin/.env` (шаблон — `deploy/server-147/env.147.example`):

```text
NODE_ENV=production
PLAYER_RATING_ADMIN_ENABLED=true
TRAINING_RESTRICTIONS_ADMIN_ENABLED=true
TRAINING_LEVEL_GUARD_ENABLED=false
TRAINING_LEVEL_GUARD_SHADOW=false
TRAINING_RESTRICTIONS_MONGODB_DB=games
TRAINING_TYPE_CATALOG_MAX_STALENESS_MS=86400000
VIVA_TENANT_ID=iSkq6G
```

- `NODE_ENV=production` обязателен: только в нём runtime проверяет индексы вместо создания.
- `PLAYER_RATING_ADMIN_ENABLED` читается строгим сравнением со строкой `true`; значение
  `1` страницу «Уровни» не включает.
- `TRAINING_RESTRICTIONS_ADMIN_ENABLED` принимает `1/true/yes/on`.
- `TRAINING_LEVEL_GUARD_ENABLED=false` и `TRAINING_LEVEL_GUARD_SHADOW=false` — этап INSTALL:
  допуск выключен, evaluate отвечает `GUARD_DISABLED`.
- `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` на этом шаге можно не задавать: без него
  внутренний endpoint отвечает `503 TRAINING_ELIGIBILITY_TOKEN_NOT_CONFIGURED`, страница
  настроек работает. Токен (≥32 символа, отдельный секрет) задаётся перед окном ЛК1.
- Флаги GAME (`GAME_LEVEL_GUARD_MODE`, `GAME_RESTRICTIONS_ADMIN_ENABLED`) пакет не меняет.
  `TrainingRestrictionsModule` импортирует `GameRestrictionsModule` и регистрирует
  `GameEligibilityController`, поэтому при выпуске подтверждается, что GAME-флаги OFF и
  GAME-маршрут не получает нового трафика.

### Шаг 6. Перезапуск и health (согласованное окно)

```sh
sudo systemctl restart phab-api
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/health    # 200
sudo journalctl -u phab-api --since '-5 min' | grep -c MONGO_INDEX_NOT_READY   # 0
```

### Шаг 7. Проверка страницы и API

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://padlhub.su/api/ui/admin
# 200 либо 302 на /api/ui/admin/login; тело страницы содержит
# <script src="/api/client-script/training-restrictions-admin.js"></script>
```

В браузере: ЦУП → «Уровни» → «Ограничения тренировок». Ожидается:

- список типов из сохранённого каталога; при пустом каталоге — состояние `UNAVAILABLE`, а не
  «без ограничений»;
- кнопка «Перечитать» перечитывает правила без Viva;
- при выключенном guard сохранение правила не влияет на запись (guard не вызывается).

`GET /api/admin/training-restrictions` без staff-сессии — `401`. С сессией и правом
`training-restrictions:read` ответ содержит
`flags: { adminEnabled: true, guardEnabled: false, shadow: false }` и
`catalog.source` = `UNAVAILABLE` (пустой каталог) или `LIVE/CACHED`.

### Шаг 8. Проверка GUARD_DISABLED (только если токен уже задан)

```sh
curl -sS -X POST https://padlhub.su/api/internal/training-eligibility/evaluate \
  -H 'content-type: application/json' \
  -H "x-cup-training-eligibility-token: $TRAINING_ELIGIBILITY_INTEGRATION_TOKEN" \
  -d '{"vivaTypeId":1,"clientId":"install-probe"}'
```

Ожидается HTTP 200 и `{"decision":"ALLOW","code":"GUARD_DISABLED","enforced":false,
"retryable":false,"rule":null,"player":null}` — guard не блокирует и не читает уровень.
Запрос read-only, данные не меняет.

## 4. Каталог Viva: границы этапа INSTALL

INSTALL не требует каталога: страница открывается, каталог показывается как `UNAVAILABLE`.
Каталог обязателен для SHADOW: пустой или старше `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS`
(`86400000` мс = 24 ч) каталог даёт `SOURCE_UNAVAILABLE` на каждом evaluate и окно не даёт
распределения. Допустимые пути на момент SHADOW — ручное обновление кнопкой страницы
(стандартный токен Viva, PR #209) либо сохранение уже принятого каталога из #68/PR #218
(`scripts/training-type-catalog-import.mjs --check`, затем `--apply` с
`TRAINING_CATALOG_IMPORT_TARGET=CONFIRM`). Повторное чтение Viva ради установки не
выполняется; этот пакет каталог не пишет.

## 5. Откат

1. `TRAINING_RESTRICTIONS_ADMIN_ENABLED=false`, `TRAINING_LEVEL_GUARD_ENABLED=false`,
   `TRAINING_LEVEL_GUARD_SHADOW=false`, `sudo systemctl restart phab-api`.
   Страница исчезает, evaluate отвечает `GUARD_DISABLED`.
2. Индексы и коллекции **не удаляются**: они аддитивны, не влияют на остальной ЦУП и нужны
   при повторном включении. Правила, журнал и каталог сохраняются.
3. Если сервис не стартует после правки `.env` — вернуть прежние строки, перезапустить;
   индексы можно оставить, они не меняют поведение при выключенных флагах.
4. Удаление индексов/коллекций — только отдельным подтверждённым действием владельца после
   остановки guard; обычный откат его не требует.
5. GAME-флаги и GAME-маршрут откат не затрагивает.

## 6. Права

- `training-restrictions:read` — по умолчанию у `MANAGER` и `SUPER_ADMIN`;
- `training-restrictions:write` — по умолчанию только у `SUPER_ADMIN`;
- выдача — существующим редактором ролей ЦУП, без новых ролей;
- для видимости вкладки «Уровни» нужны `PLAYER_RATING_ADMIN_ENABLED=true` и право
  `player-ratings:read`.

## 7. Соседние индексы ЦУП (вне scope пакета)

В каталоге есть отдельные операторские скрипты: `scripts/game-restrictions-indexes.mjs`,
`scripts/managed-referral-links-indexes.mjs`, `scripts/managed-qr-links-indexes.mjs`,
`scripts/managed-resident-services-indexes.mjs`, `scripts/managed-subscriptions-indexes.mjs`.
Их применение — по собственным документам (`docs/game-restrictions.md`,
`docs/qr-links-admin.md`, `docs/resident-services.md` и т. д.). Для подсистем без
операторского скрипта действует то же правило: в production отсутствующий индекс проявляется
как `MONGO_INDEX_NOT_READY` на первом обращении к этой подсистеме, поэтому полный fresh
install обязан сверить и их. Этот пакет покрывает только LEVEL/TRAINING.

## 8. Ограничения точности

- `--check` сравнивает имя, порядок ключей и `unique`; runtime-guard дополнительно сверяет
  `sparse`, `hidden`, `expireAfterSeconds`, `partialFilterExpression`, `collation`.
  Поэтому индексы создаются только скриптом, а авторитетная проверка — старт сервиса с
  `NODE_ENV=production` и отсутствие `MONGO_INDEX_NOT_READY` в журнале.
- Скрипт не печатает выбранную БД и цель. Перед `--apply` оператор обязан подтвердить цель
  (host/БД) вне скрипта; при сомнении — не применять.
- Пакет не выполняет установку, рестарт, правку `.env`, включение флагов и не пишет в Viva.
  Локальная сборка и этот документ не являются доказательством production-поведения.

## 9. Evidence (receipt)

Оператор прикладывает к решению об INSTALL:

| Поле | Значение |
| --- | --- |
| `candidate.sha` / `candidate.tree` | `aec045e…` / `77278f51…` |
| `target.alias`, `db` | имя хоста ЦУП (без URI), `games` |
| `indexCheckPre` | exit 1 и вывод шага 1, sha256 вывода |
| `indexApply` | exit 0 и вывод шага 2, sha256 вывода |
| `indexCheckPost` | exit 0 и вывод шага 3, sha256 вывода |
| `readback` | имена индексов из шага 4 (без значений секретов) |
| `service` | `systemctl is-active phab-api`, health 200, `MONGO_INDEX_NOT_READY` = 0 |
| `page` | HTTP-код шага 7 и скриншот вкладки «Уровни → Ограничения тренировок» |
| `overviewFlags` | `adminEnabled/guardEnabled/shadow` из шага 7 |
| `approvalRef` | ссылка на решение владельца об окне INSTALL |

## 10. Проверки пакета

```sh
node --test test/training-install-packet.test.mjs
```

Тест сверяет план индексов скрипта и runtime, наличие всех коллекций/индексов/env-имён в
документе и шаблоне `.env`, точные ожидаемые строки вывода и отсутствие в пакете секретов.
