# Уровень → Ограничения тренировок (LEVEL-03)

Серверный источник правил допуска по уровню для групповых тренировок Viva. Реализовано в ЦУП
(ph-admin): страница в разделе «Уровни», административный API, журнал изменений и
интеграционный guard для ЛК1/ЛК2. Viva и production не изменяются; выкладка и включение флага —
отдельные действия владельца.

## 1. Продуктовые правила

- Каноническая шкала — рейтинг ЦУП: числовой уровень `1…7` с грейдами `D, D+, C, C+, B, B+, A`
  (`PLAYER_RATING_MIN/MAX`, `ratingNumericToGrade`).
- Правило задаётся на тип Viva (`type.id`, целое число) в рамках организации, без станционных
  исключений в MVP.
- Обе границы обязательны; границы включительные; `minLevel <= maxLevel`.
- Ограничение снимается удалением правила: обе границы отсутствуют — ограничения нет.
- Новый тип Viva без правила — unrestricted.
- Переименование типа не меняет привязку (ключ — ID). Удалённый тип не переносит правило на другой ID.
- Правило не отменяет ранее подтверждённые записи: guard применяется только к новой попытке записи.
- Правила и проверка не меняют цену, скидки, права, резидентство и обработку оплаченных операций.

## 2. Модель данных

Коллекции MongoDB (та же БД, что и рейтинги: `PLAYER_RATINGS_MONGODB_DB` / `GAMES_MONGODB_DB`, по
умолчанию `games`):

| Коллекция | Назначение | Индексы |
| --- | --- | --- |
| `training_level_rule` | текущее правило на тип | unique `{typeId:1}` — `training_level_rule_type_uq` |
| `training_level_rule_event` | неизменяемый журнал изменений | unique `{idempotencyKey:1}` — `training_level_rule_event_idem_uq`; `{occurredAt:-1, id:-1}` — `training_level_rule_event_time_id`; `{typeId:1, occurredAt:-1, id:-1}` — `training_level_rule_event_type_time_id` |
| `training_type_catalog` | последний доверенный снимок каталога Viva | unique `{tenantId:1}` — `training_type_catalog_tenant_uq` |
| `training_restrictions_meta` | монотонная ревизия набора правил | `_id` (встроенный) |

`training_level_rule`: `{ typeId, minLevel, maxLevel, revision, schemaVersion, updatedAt, updatedBy, lastEventId }`.
`training_level_rule_event`: `{ id, typeId, action: SET|RESET, before, after, revisionBefore, revisionAfter, occurredAt, actor, reason, idempotencyKey }`.
Персональные данные и телефоны в правилах и журнале не хранятся: только `actor.id/login/title/roles` и причина.

Изменение правила выполняется транзакцией: проверка `expectedRevision`, вставка события, upsert/delete
правила и инкремент ревизии — атомарно. Конкурентное изменение возвращает `409`.

### Миграция индексов (production — verify-only)

В production runtime не создаёт индексы, а проверяет их наличие. Перед включением флагов
оператор выполняет идемпотентную проверку/миграцию:

```sh
# Сборка предоставляет скрипту тот же компаратор, который использует runtime.
npm run build

# Только проверка (ничего не создаёт), безопасно для production:
TRAINING_RESTRICTIONS_MONGODB_URI=... node scripts/training-restrictions-indexes.mjs --check

# Создание/доведение индексов; требует явного подтверждения:
TRAINING_RESTRICTIONS_MONGODB_URI=... TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM \
  node scripts/training-restrictions-indexes.mjs --apply
```

Скрипт проверяет дубликаты перед созданием unique-индексов. В отчёте по коллекции
`missing` показывает отсутствующие индексы, а `mismatched` показывает расхождения
с контрактом runtime. При любом расхождении `--apply` завершается до создания
индексов. После применения обе группы должны быть пустыми.

## 3. Конфигурация

| Переменная | Назначение | По умолчанию |
| --- | --- | --- |
| `TRAINING_LEVEL_GUARD_ENABLED` | серверная проверка включена (enforce) | `false` |
| `TRAINING_LEVEL_GUARD_SHADOW` | считать решение, но не блокировать (`enforced=false`) | `false` |
| `TRAINING_RESTRICTIONS_ADMIN_ENABLED` | показывать страницу в ЦУП | `false` |
| `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` | серверный токен ЛК→ЦУП, минимум 32 символа | не задан → 503 |
| `TRAINING_RESTRICTIONS_MONGODB_URI` | переопределение БД правил | `PLAYER_RATINGS_MONGODB_URI` → `MONGODB_URI` |
| `TRAINING_RESTRICTIONS_MONGODB_DB` | имя БД | `PLAYER_RATINGS_MONGODB_DB` → `GAMES_MONGODB_DB` → `games` |
| `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` | максимальный возраст LIVE-наблюдения для admission; старше — `SOURCE_UNAVAILABLE` | `86400000` |
| `VIVA_TENANT_ID` | ключ тенанта Viva | `iSkq6G` |

Флаги принимают `1/true/yes/on` и `0/false/no/off`; непустое нераспознанное значение останавливает старт приложения, чтобы не выключить проверку молча. Флаги тренировок независимы от игр и от R3. Токен — только серверный; никогда не попадает в
frontend-конфиг, Node-RED browser responses или логи.

Страница «Уровни → Ограничения тренировок» появляется при `TRAINING_RESTRICTIONS_ADMIN_ENABLED=true`
и праве `training-restrictions:read`. Так как раздел «Уровни» — существующая вкладка ЦУП, для её
видимости также нужен включённый `PLAYER_RATING_ADMIN_ENABLED` (действующая настройка уровней игроков)
и право `player-ratings:read` у роли.

## 4. Права

Добавлены права в каталог RBAC:

- `training-restrictions:read` — просмотр типов, правил и журнала. По умолчанию у `MANAGER` и `SUPER_ADMIN`.
- `training-restrictions:write` — сохранение и снятие правила, обновление каталога. По умолчанию только у `SUPER_ADMIN` (`*`).

Права выдаются через существующий редактор ролей ЦУП; отдельных ролей не вводится. Все ответы
административного API требуют staff-аутентификацию (cookie/bearer) и соответствующее право.

## 5. Административный API

Base: `/api/admin/training-restrictions`.

### `GET /api/admin/training-restrictions`

Возвращает каталог типов, правила, ревизию, флаги и состояние источника:

```json
{
  "schemaVersion": 1,
  "revision": 3,
  "tenantId": "iSkq6G",
  "scale": { "min": 1, "max": 7, "grades": ["D","D+","C","C+","B","B+","A"], "precision": 5 },
  "flags": { "adminEnabled": true, "guardEnabled": false, "shadow": true },
  "catalog": { "source": "LIVE", "tenantId": "iSkq6G", "observedAt": "...", "fetchedAt": "...", "stale": false, "errorCode": null },
  "types": [
    {
      "typeId": 605,
      "name": "Падел групповая тренировка",
      "format": "GROUP",
      "deleted": false,
      "showToUser": true,
      "directionCount": 24,
      "restricted": true,
      "rule": { "minLevel": 2, "maxLevel": 4, "minGrade": "D+", "maxGrade": "B", "revision": 3, "updatedAt": "...", "updatedBy": { "id": "admin-1" } }
    }
  ]
}
```

`catalog.source`: `LIVE` (сохранённый успешный ответ Viva в пределах срока свежести),
`CACHED` (снимок устарел или последнее обновление завершилось ошибкой, `stale=true`),
`UNAVAILABLE` (нет ни ответа, ни снимка). Правила по сохранённым ID видны в админке при
`CACHED`; при `UNAVAILABLE` страница показывает ошибку, а создание/изменение правила отклоняется.
Для admission authority — **только `LIVE`**: CACHED (даже свежий) и UNAVAILABLE дают
`SOURCE_UNAVAILABLE` (retryable) и никогда не выводят «нет правила». Дополнительно возраст
LIVE-наблюдения ограничен `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` (самый старый из
`observedAt`/`fetchedAt`; неизвестный/будущий возраст — не authority).

Правило, чей тип исчез из каталога, остаётся в `types` с `deleted=true`, `format="UNKNOWN"` и
именем `Тип Viva #<id>` — это гарантия, что удаление типа не теряет и не переносит правило.

### `PUT /api/admin/training-restrictions/:typeId`

```json
{
  "minLevel": 2,
  "maxLevel": 4,
  "expectedRevision": 3,
  "idempotencyKey": "b3f1c9d2-...",
  "reason": "Ограничение для группы D+..B по решению тренерского совета"
}
```

- `400` (class-validator) — отсутствующие/некорректные поля DTO, включая уровень вне `1…7` и больше 5 знаков после запятой; сообщение валидатора, без машинного `code`.
- `400 INVALID_TRAINING_LEVEL` — уровень отклонён сервисной проверкой (например, прямой вызов в обход DTO).
- `400 INVALID_REVISION`, `400 REASON_REQUIRED`, `400 INVALID_VIVA_TYPE_ID` — сервисная валидация.
- `400 INVALID_TRAINING_RANGE` — `minLevel > maxLevel`.
- `400 TRAINING_TYPE_NOT_GROUP` — тип не `GROUP`.
- `404 TRAINING_TYPE_NOT_FOUND` — типа нет в каталоге.
- `409 TRAINING_TYPE_DELETED` — тип удалён.
- `409 TRAINING_RULE_REVISION_CONFLICT` — набор правил изменился; в теле `currentRevision`.
- `409 IDEMPOTENCY_KEY_REUSED` — ключ уже использован для другого типа/действия.
- `503 TRAINING_TYPE_CATALOG_UNAVAILABLE` — каталог недоступен, существование типа не подтверждено.

Повтор с тем же `idempotencyKey` возвращает исходный результат (`replayed=true`) и не создаёт второе
событие. Если правило уже равно запрошенному, возвращается `changed=false` без события.

Ответ: `{ changed, replayed, revision, typeId, rule, event }`.

### `DELETE /api/admin/training-restrictions/:typeId`

```json
{
  "expectedRevision": 4,
  "idempotencyKey": "5c1e...",
  "reason": "Снятие ограничения после согласования"
}
```

Удаляет правило (обе границы отсутствуют). `404 TRAINING_RESTRICTION_NOT_FOUND`, если правила нет.
Ответ: `{ changed, replayed, revision, typeId, rule: null, event }`.

### `GET /api/admin/training-restrictions/events?typeId=605&limit=20&before=<cursor>`

Журнал изменений, новые сверху. `nextBefore` — непрозрачный курсор `occurredAt|eventId`; передавайте
его как `before` для следующей страницы. `limit` ограничен `100`.

### `POST /api/admin/training-restrictions/catalog/refresh`

Принудительно перечитывает каталог Viva и возвращает `200` + overview. Каталог только читается
(`GET /api/v1/exercises/types?page=N&size=500`, страницы читаются до `last`/полного
`totalElements`), snapshot сохраняется в ЦУП. При отсутствии действующего токена кнопка
получает его штатным password grant ЦУП; это единственная операция, которой разрешён token POST.
Неполный, пустой или некорректный ответ **не** становится `LIVE`: возвращается `CACHED`/`UNAVAILABLE` с
`errorCode=VIVA_CATALOG_INCOMPLETE|VIVA_CATALOG_INVALID|VIVA_CATALOG_EMPTY|VIVA_CATALOG_REDIRECT|VIVA_CATALOG_AUTH_UNAVAILABLE`.
Редирект провайдера не преследуется (`VIVA_CATALOG_REDIRECT`), номер доставленной страницы
сверяется с запрошенным. Неудачная авторизация отказывает до GET и сохраняет прежний снимок.
Пассивное чтение и admission читают только снимок ЦУП. Записывается только отметка сбоя,
если полное обновление не состоялось.

## 6. Интеграционный API для ЛК1/ЛК2 (server guard)

`POST /api/internal/training-eligibility/evaluate`

Заголовки:

```text
Content-Type: application/json
x-cup-training-eligibility-token: <TRAINING_ELIGIBILITY_INTEGRATION_TOKEN>
```

Тело:

```json
{
  "vivaTypeId": 605,
  "directionId": 3686,
  "clientId": "viva-client-uuid",
  "phone": "+79990000000",
  "requestId": "lk1-booking-<id>"
}
```

- `vivaTypeId` — обязательный положительный integer, `type.id` занятия.
- `clientId` и/или `phone` — идентичность клиента для поиска канонического уровня ЦУП; телефон
  нормализуется внутри ЦУП.
- `directionId` — необязательный контекст (MVP не использует станционные исключения).
- `requestId` — необязательный идентификатор попытки, возвращается эхом.

Ответ `200` (решение всегда в теле; транспортная ошибка/таймаут трактуются как отказ):

```json
{
  "schemaVersion": 1,
  "requestId": "lk1-booking-123",
  "tenantId": "iSkq6G",
  "typeId": 605,
  "directionId": 3686,
  "decision": "DENY",
  "code": "OUT_OF_RANGE",
  "retryable": false,
  "enforced": true,
  "shadow": false,
  "rule": { "minLevel": 2, "maxLevel": 4 },
  "player": { "level": 1.5, "grade": "D" },
  "evaluatedAt": "2026-12-02T07:00:00.000Z"
}
```

| `code` | `decision` | Значение |
| --- | --- | --- |
| `ELIGIBLE` | ALLOW | уровень в диапазоне (границы включительно) |
| `UNRESTRICTED` | ALLOW | правила на тип нет |
| `OUT_OF_RANGE` | DENY | уровень ниже/выше диапазона |
| `LEVEL_UNKNOWN` | DENY | канонический уровень игрока не определён |
| `LEVEL_IDENTITY_CONFLICT` | DENY | противоречивая идентичность/неканоническое состояние; не retryable |
| `SOURCE_UNAVAILABLE` | DENY | хранилище правил/уровней недоступно; `retryable=true` |
| `GUARD_DISABLED` | ALLOW | флаг выключен; `enforced=false` |

Перед чтением правила guard разрешает target по каталогу: тип должен существовать,
быть `GROUP` и не `deleted`. В ENFORCE иначе возвращается `404 TRAINING_TYPE_NOT_FOUND`,
`400 TRAINING_TYPE_NOT_GROUP` или `409 TRAINING_TYPE_DELETED`; при не-LIVE/`UNAVAILABLE`
каталоге — `SOURCE_UNAVAILABLE` с `retryable=true`. В SHADOW отказы target возвращаются как
HTTP 200 `SOURCE_UNAVAILABLE`, `retryable=false`, `enforced=false`; не-LIVE источник сохраняет
`retryable=true`. Shadow не блокирует запись и не превращается в transport error.
`UNRESTRICTED` допустим только после успешного LIVE-разрешения типа: новый GROUP-тип без
правила — да, неизвестный/deleted/PERSONAL/CACHED target — нет.

Правила для клиента:

1. Блокировать необратимое действие (бронь, покупка права, списание) при `decision=DENY && enforced=true`.
2. При `enforced=false` (shadow/disabled) — продолжать, но логировать `code`.
3. Любой не-200 ответ, таймаут или невалидный JSON — отказ (fail-closed), не «нет правила».
4. `SOURCE_UNAVAILABLE` можно повторить с backoff; `LEVEL_UNKNOWN` — нет.
5. Не кэшировать `ALLOW` дольше одной попытки бронирования и никогда не кэшировать `DENY`.

Ошибки аутентификации/валидации: `401 TRAINING_ELIGIBILITY_UNAUTHORIZED`,
`503 TRAINING_ELIGIBILITY_TOKEN_NOT_CONFIGURED`, `400 PLAYER_IDENTITY_REQUIRED`, `400 INVALID_VIVA_TYPE_ID`.

### Известное ограничение покрытия

ЛК1 создаёт транзакцию групповой записи прямым вызовом Viva из браузера
(`POST /end-user/api/v2/{tenant}/transactions`). Серверный guard ЦУП может быть вызван только самим
ЛК1/Node-RED до этого вызова; прямой вызов Viva с токеном клиента в обход ЛК1 не покрывается.
Кабинет/приложение/админка Viva также не покрываются. Полный enforcement требует изменения канала
(LEVEL-04) либо настройки на стороне Viva; до этого нельзя обещать блокировку всех записей.

## 7. Журнал изменений

Каждое сохранение/снятие создаёт неизменяемое событие с `actor` (из аутентифицированного
пользователя, тело запроса не может подменить actor), временем, ревизией до/после, причиной и
`idempotencyKey`. Журнал доступен на странице и через `GET /events`; отрицательные и повторные
операции не создают событий. Секреты, телефоны и имена клиентов в журнал не пишутся.

## 8. UI

Вкладка «Уровни» → подвкладка «Ограничения тренировок» (скрипт
`client-sdk/phab-training-restrictions-admin.js`):

- список типов Viva с ID, форматом, числом направлений и текущим диапазоном/грейдами;
  список строится из ответа каталога, статического allow-list ID в UI и на сервере нет; тип
  группового формата, появившийся у Viva, показывается без правила и остаётся `UNRESTRICTED`
  (LEVEL-D02);
- поиск и фильтры (GROUP, с ограничением, без ограничения);
- редактор: min/max, живой предпросмотр грейдов, обязательная причина, сохранение и снятие;
- кнопка «Обновить» (`POST /catalog/refresh`, только с `training-restrictions:write`):
  принудительно перечитывает каталог Viva, показывает состояние загрузки («Обновляем…»,
  `aria-busy`) и блокируется на время запроса;
- строка состояния каталога показывает **время последнего успешного обновления**
  (`catalog.fetchedAt`), тон `LIVE/CACHED/UNAVAILABLE` и текст ошибки обновления; ошибка
  не сбрасывает уже загруженные правила, журнал и выбранный тип (LEVEL-D03);
- отдельная кнопка «Перечитать» перечитывает правила без обращения к Viva и доступна с правом
  `training-restrictions:read`;
- обработка `409` перечитывает правила и просит повторить;
- состояния loading/error/empty, отдельное предупреждение при `CACHED`/`UNAVAILABLE` каталоге;
- журнал последних изменений с «Показать ещё»;
- мобильная раскладка (таблица превращается в карточки), клавиатурный фокус в модалке;
- кнопки изменения скрыты/заблокированы без `training-restrictions:write`.

Правило хранится по устойчивому `type.id` (unique-индекс `training_level_rule_type_uq`):
переименование меняет только отображаемое имя, удаление типа оставляет правило видимым и
закрывает запись. Если провайдер повторит один и тот же `type.id` при постраничном чтении,
каталог и снимок оставляют одну запись на ID (побеждает более поздняя запись провайдера).

## 9. Включение и откат

0. При наличии доверенного read-only доступа проверить каталог Viva:
   `node scripts/training-catalog-readonly-check.mjs --live` (см. раздел 11). Без доступа
   зафиксировать зависимость и использовать сохранённый снимок; не считать каталог live-истиной.
1. Создать индексы (раздел 2) при выключенных флагах: `node scripts/training-restrictions-indexes.mjs --check`,
   затем `node scripts/training-restrictions-indexes.mjs --apply` с `TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM`;
   проверить имена после рестарта. Скрипт не меняет данные и идемпотентен.
2. Задать `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` (новый секрет, ≥32 символа; не переиспользовать
   старые/скомпрометированные значения).
3. Включить `TRAINING_RESTRICTIONS_ADMIN_ENABLED=true` (+ существующий `PLAYER_RATING_ADMIN_ENABLED=true`)
   и выдать права ролям; правила можно заводить, пока guard выключен.
4. Включить `TRAINING_LEVEL_GUARD_SHADOW=true` — решения считаются, но `enforced=false`; сверить
   распределение `code` в логах ЛК1/ЛК2.
5. Включить `TRAINING_LEVEL_GUARD_ENABLED=true`, снять shadow после согласования.
6. Откат: выключить `TRAINING_LEVEL_GUARD_ENABLED`/`SHADOW` (мгновенно, без миграции), при
   необходимости скрыть страницу `TRAINING_RESTRICTIONS_ADMIN_ENABLED=false` и отозвать
   `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN`. Данные правил, журнал и индексы сохраняются; Viva не
   затрагивается. Независимо от игр и R3. Удаление индексов/коллекций — только отдельным
   подтверждённым действием владельца после остановки guard; обычный откат этого не требует.

## 10. Проверки

```sh
npx tsc -p tsconfig.build.json --noEmit --incremental false
npx ts-node test/training-type-catalog.service.test.ts && \
  npx ts-node test/training-restrictions.service.test.ts && \
  node --test test/training-restrictions-admin-ui.test.mjs
npx ts-node test/training-restrictions.integration.test.ts
```

`npx ts-node test/training-restrictions.integration.test.ts` требует одноразовый Mongo replica set и явные переменные:

```sh
docker run --detach --name phab-training-mongo --publish 127.0.0.1:27020:27017 \
  mongo:7 --replSet rs0 --bind_ip_all
docker exec phab-training-mongo mongosh --quiet --eval \
  'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'

TRAINING_RESTRICTIONS_TEST_MONGODB_URI='mongodb://127.0.0.1:27020/?replicaSet=rs0&directConnection=true' \
TRAINING_RESTRICTIONS_TEST_MONGODB_DB="phab_training_ci_$$_$(openssl rand -hex 16)" \
  npx ts-node test/training-restrictions.integration.test.ts
```

Интеграционный тест поднимает реальный Nest HTTP app и реальный Mongo, подменяет только Viva и
canonical level reader. Покрыто: live/cached/unavailable каталог, запись правила и индексы,
ревизия/идемпотентность/конфликт, снятие диапазона, переименование, новый тип, границы
включительно (2/4 — allow, 1.99/4.01 — deny), отсутствие правила без чтения уровня, неизвестный
уровень, конфликт идентичности, disabled/shadow, 401/404/409/503, отдача admin UI script.
UI-тест проверяет точные endpoint-ы, permission gating, состояния loading/error/empty,
CACHED/UNAVAILABLE, мобильную раскладку, отсутствие inline handlers и совпадение отображаемых
грейдов с canonical шкалой. Целевые контроли F1/C06 и F3/C08 входят в unit/integration набор:
CACHED (свежий и stale) не даёт `UNRESTRICTED`, LIVE positive работает, SHADOW + отклонённый
target — HTTP 200 `enforced=false, retryable=false`, SHADOW + не-LIVE источник — `retryable=true`,
ENFORCE + deleted target — 409, битое сохранённое правило — `SOURCE_UNAVAILABLE`.

## 11. Остаточные риски и зависимости

- Прямые записи через Viva вне ЛК/ЦУП не покрываются (см. раздел 6) — это ограничение канала,
  не кода. По решению владельца LEVEL-D01 внешние интерфейсы Viva вне scope релиза; для
  ЛК-инициированных прямых вызовов Viva серверная проверка до необратимого действия остаётся
  внутренним требованием #69/#68.
- Эндпоинт guard защищён серверным токеном, но не имеет отдельного per-caller rate limit; при
  публикации за пределами приватной сети нужен ingress-лимит и мониторинг.
- Модель правил односторонне-тенантная: `tenantId` фиксируется в ответах и снимке каталога, но
  правила не разделены по тенантам. Для нескольких организаций потребуется ключ
  `(tenantId, typeId)`.
- **Свежесть каталога Viva:** последнее подтверждённое наблюдение — 2026-11-10 (22 типа).
  Live-перечитывание использует существующий доверенный `VivaAdminService.listExerciseTypes()`
  (GET-only). Проверка подготовлена:
  `node scripts/training-catalog-readonly-check.mjs --live` (требует `MONGODB_URI`,
  `TRAINING_CATALOG_READONLY=CONFIRM` и собранный `dist`), либо offline:
  `--fixture <provider-json> --baseline <snapshot-json>`. Порядок, допуск и запись нового
  снимка: [`level-02-catalog-refresh-runbook.md`](./level-02-catalog-refresh-runbook.md).
  Решения LEVEL-D02/LEVEL-D03 разрешают GET-only чтение через штатный доверенный транспорт,
  но фактическое live-чтение в этом сеансе **не выполнялось**: проверены доступные среды
  (staging-контейнеры, pilot-ЦУП и его Mongo, локальные конфиги) — ни в одной нет настроек
  Viva/токена, а server 147 из сеанса недоступен. Конкретная зависимость: оператор с trusted
  Viva admin token и доступом к MongoDB-настройкам ЦУП запускает
  `node scripts/training-catalog-readonly-check.mjs --live` и сравнивает `diff`
  (added/removed/renamed), либо нажимает «Обновить» на развёрнутом ЦУП. До этого каталог ЦУП
  считается «снимок + обновление по кнопке».
  Admission использует только LIVE и ограничен возрастом LIVE-наблюдения
  (`TRAINING_TYPE_CATALOG_MAX_STALENESS_MS`, default 24 часа); CACHED/UNAVAILABLE и превышение
  возраста дают `SOURCE_UNAVAILABLE`, а не неявный `UNRESTRICTED`. Это не заменяет
  live-проверку: только оператор с доверенным доступом подтверждает актуальный ID/набор типов.
  До обновления снимка и включения SHADOW нужно сначала выполнить refresh каталога, иначе
  shadow-окно будет давать `SOURCE_UNAVAILABLE` по всем target-ам.
- Mongo-транзакции, HTTP API и UI проверены локальным интеграционным тестом на synthetic
  данных; на стенде с доверенным доступом и в браузере не проверялись.
- В репозитории пока нет вызывающего кода для guard: end-to-end enforcement появится в
  LEVEL-04/#69 вместе с решением о прямом канале Viva.

## 12. Совместимость с LEVEL-00 v1.1 (#65)

- Шкала, включительные границы, numeric `1…7`, precision 5 — совпадают; второй шкалы нет.
- Endpoint, header, DTO и коды `ELIGIBLE/UNRESTRICTED/OUT_OF_RANGE/LEVEL_UNKNOWN/
  LEVEL_IDENTITY_CONFLICT/SOURCE_UNAVAILABLE/GUARD_DISABLED` сохранены без переименования.
- `requestId` — correlation, не capability. Binding к actor+exact target+исходной operation
  выполняет существующий writer (#66/#69); отдельный ledger не требуется.
- `UNRESTRICTED` выдаётся только после успешного разрешения target по каталогу; неизвестный
  тип/deleted/PERSONAL/недоступный каталог — fail closed.
- Флаги OFF/SHADOW/ENFORCE независимы от игр и R3; default OFF.
- `ruleRevision`/`sourceRevision` не обязательны для MVP; правило и журнал уже несут
  ревизию набора, а recovery привязан к original operation.
- Точный контракт для Codex: `docs/level-03-training-eligibility-api-contract.md`.
