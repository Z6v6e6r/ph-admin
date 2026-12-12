# Уровень → Ограничения групповых тренировок (LEVEL-03, direction granularity)

Серверный источник правил допуска по уровню для конкретного **направления** внутри
категории групповых тренировок Viva. Реализовано в ЦУП (ph-admin): иерархическая страница
«Уровни → Ограничения тренировок», административный API, журнал изменений и интеграционный
guard для ЛК1/ЛК2. Viva и production не изменяются; выкладка и включение флага — отдельные
действия владельца.

## 1. Продуктовые правила

- Каноническая шкала — рейтинг ЦУП: числовой уровень `1…7` с грейдами
  `D, D+, C, C+, B, B+, A` (`PLAYER_RATING_MIN/MAX`, `ratingNumericToGrade`).
- Ограничение задаётся на **направление** Viva внутри категории:
  ключ `(tenantId, typeId, directionId)`, где `tenantId` — организация/тенант ЦУП,
  `typeId` — категория Viva, `directionId` — устойчивый ID направления.
- Имя категории, имя направления и станция **не являются ключом**. Переименование не меняет
  правило; удаление не переносит правило на соседний ID.
- Направление без правила — unrestricted. Новое направление, появившееся после миграции,
  не наследует правило категории и не получает ограничение автоматически.
- Ограничения соседнего направления и всей категории не применяются. Наследования
  «категория → направление» в guard нет. Legacy-правило категории сохраняется и отображается,
  но не участвует в допуске; перенос выполняется только явной согласованной миграцией.
- Обе границы обязательны; границы включительные; `minLevel <= maxLevel`.
- Снятие ограничения удаляет правило только выбранного направления.
- Правило не отменяет ранее подтверждённые записи: guard применяется только к новой попытке
  записи.
- Правила и проверка не меняют цену, скидки, права, резидентство, GAME и турнирные
  ограничения.

### 1.1 Почему directionId нельзя использовать без typeId

Сохранённый live-снимок Viva от 2026-12-05 показывает 206 строк направлений и только
202 уникальных `directionId`: одни и те же ID встречаются в разных категориях (например,
`2617` и `6078` в 839 и 840, `4971` в 605 и 1755, `6975` в 1013 и 1613).
Поэтому `directionId` сам по себе не является
глобальным ключом. Пара `(typeId, directionId)` обязательна и на записи, и на чтении.

## 2. Модель данных

Коллекции MongoDB (та же БД, что и рейтинги: `PLAYER_RATINGS_MONGODB_DB` /
`GAMES_MONGODB_DB`, по умолчанию `games`):

| Коллекция | Назначение | Индексы |
| --- | --- | --- |
| `training_direction_rule` | текущее правило на направление | unique `{tenantId:1,typeId:1,directionId:1}` — `training_direction_rule_key_uq` |
| `training_direction_rule_event` | неизменяемый журнал изменений направления | unique `{tenantId:1,idempotencyKey:1}` — `training_direction_rule_event_idem_uq`; `{occurredAt:-1,id:-1}` — `training_direction_rule_event_time_id`; `{tenantId:1,typeId:1,directionId:1,occurredAt:-1,id:-1}` — `training_direction_rule_event_key_time_id` |
| `training_level_rule` | **legacy** правило категории; read-only для guard | unique `{typeId:1}` — `training_level_rule_type_uq` (сохраняется) |
| `training_level_rule_event` | **legacy** журнал категории | `training_level_rule_event_idem_uq`, `training_level_rule_event_time_id`, `training_level_rule_event_type_time_id` |
| `training_type_catalog` | последний доверенный снимок каталога Viva с направлениями | unique `{tenantId:1}` — `training_type_catalog_tenant_uq` |
| `training_restrictions_meta` | монотонная ревизия набора правил | `_id` (встроенный) |

`training_direction_rule`:
`{ tenantId, typeId, directionId, minLevel, maxLevel, revision, schemaVersion: 2, updatedAt, updatedBy, lastEventId }`.

`training_direction_rule_event`:
`{ id, schemaVersion: 2, tenantId, typeId, directionId, action: SET|RESET, before, after, revisionBefore, revisionAfter, occurredAt, actor, reason, idempotencyKey }`.

Персональные данные и телефоны в правилах и журнале не хранятся: только
`actor.id/login/title/roles` и причина.

Изменение правила выполняется транзакцией: проверка `expectedRevision`, вставка события,
upsert/delete правила и инкремент ревизии — атомарно. Конкурентное изменение возвращает `409`.

### 2.1 Каталог направлений

Снимок `training_type_catalog` хранит для каждой категории массив
`directions: [{ directionId, name, deleted }]`. `directionCount` равен длине массива,
если массив присутствует. Для старых снимков без массива `directionCount` сохраняется,
но `catalog.directionsReady=false`: правила видны, а admission по направлению отказывает,
пока оператор не нажмёт «Обновить».

Live-обновление принимает ответ Viva только при наличии массива направлений у GROUP-категорий
и при отсутствии признаков усечения (`directionCount > directions.length`). Пустой или
неполный ответ не становится `LIVE` и не удаляет сохранённые правила.

### 2.2 Миграция индексов (production — verify-only)

В production runtime не создаёт индексы, а проверяет их наличие. Перед включением флагов
оператор выполняет идемпотентную проверку/миграцию:

```sh
npm run build

# Только проверка (ничего не создаёт), безопасно для production:
TRAINING_RESTRICTIONS_MONGODB_URI=... node scripts/training-restrictions-indexes.mjs --check

# Создание/доведение индексов; требует явного подтверждения:
TRAINING_RESTRICTIONS_MONGODB_URI=... TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM \
  node scripts/training-restrictions-indexes.mjs --apply
```

Скрипт проверяет дубликаты перед созданием unique-индексов. `missing` показывает
отсутствующие индексы, `mismatched` — расхождения с контрактом runtime. При любом
расхождении `--apply` завершается до создания индексов. После применения обе группы пусты.

## 3. Конфигурация

| Переменная | Назначение | По умолчанию |
| --- | --- | --- |
| `TRAINING_LEVEL_GUARD_ENABLED` | серверная проверка включена (enforce) | `false` |
| `TRAINING_LEVEL_GUARD_SHADOW` | считать решение, но не блокировать (`enforced=false`) | `false` |
| `TRAINING_RESTRICTIONS_ADMIN_ENABLED` | показывать страницу в ЦУП | `false` |
| `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` | серверный токен ЛК→ЦУП, минимум 32 символа | не задан → 503 |
| `TRAINING_RESTRICTIONS_MONGODB_URI` | переопределение БД правил | `PLAYER_RATINGS_MONGODB_URI` → `MONGODB_URI` |
| `TRAINING_RESTRICTIONS_MONGODB_DB` | имя БД | `PLAYER_RATINGS_MONGODB_DB` → `GAMES_MONGODB_DB` → `games` |
| `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` | максимальный возраст LIVE-наблюдения для admission | `86400000` |
| `VIVA_TENANT_ID` | ключ организации/тенанта Viva | `iSkq6G` |

Флаги принимают `1/true/yes/on` и `0/false/no/off`; непустое нераспознанное значение
останавливает старт приложения. Флаги тренировок независимы от игр, турниров и R3.
Токен — только серверный; никогда не попадает в frontend-конфиг, Node-RED browser responses
или логи.

Страница «Уровни → Ограничения тренировок» появляется при
`TRAINING_RESTRICTIONS_ADMIN_ENABLED=true` и праве `training-restrictions:read`. Так как
раздел «Уровни» — существующая вкладка ЦУП, для её видимости также нужен включённый
`PLAYER_RATING_ADMIN_ENABLED` и право `player-ratings:read`.

## 4. Права

- `training-restrictions:read` — просмотр категорий, направлений, правил и журнала.
  По умолчанию у `MANAGER` и `SUPER_ADMIN`.
- `training-restrictions:write` — сохранение и снятие правила направления, обновление
  каталога. По умолчанию только у `SUPER_ADMIN` (`*`).

Права выдаются через существующий редактор ролей ЦУП; отдельных ролей не вводится.
Все ответы административного API требуют staff-аутентификацию и соответствующее право.

## 5. Административный API

Base: `/api/admin/training-restrictions`.

### `GET /api/admin/training-restrictions`

Возвращает каталог категорий с направлениями, правила, ревизию, флаги и состояние источника:

```json
{
  "schemaVersion": 1,
  "revision": 3,
  "tenantId": "iSkq6G",
  "scale": { "min": 1, "max": 7, "grades": ["D","D+","C","C+","B","B+","A"], "precision": 5 },
  "flags": { "adminEnabled": true, "guardEnabled": false, "shadow": true },
  "catalog": { "source": "LIVE", "tenantId": "iSkq6G", "observedAt": "...", "fetchedAt": "...", "stale": false, "errorCode": null, "directionsReady": true },
  "types": [
    {
      "typeId": 605,
      "name": "Падел групповая тренировка",
      "format": "GROUP",
      "deleted": false,
      "showToUser": true,
      "directionCount": 3,
      "directionsAvailable": true,
      "restricted": true,
      "restrictedDirectionCount": 2,
      "rule": null,
      "legacyRule": null,
      "directions": [
        { "directionId": 3107, "name": "Тренировка D", "deleted": false, "catalogued": true, "restricted": true,
          "rule": { "minLevel": 2, "maxLevel": 4, "minGrade": "D+", "maxGrade": "B", "revision": 3, "updatedAt": "...", "updatedBy": { "id": "admin-1" } } },
        { "directionId": 3137, "name": "Сплит D+", "deleted": false, "catalogued": true, "restricted": true,
          "rule": { "minLevel": 5, "maxLevel": 7, "minGrade": "B+", "maxGrade": "A", "revision": 4, "updatedAt": "...", "updatedBy": { "id": "admin-1" } } },
        { "directionId": 3686, "name": "Групповая тренировка D+", "deleted": false, "catalogued": true, "restricted": false, "rule": null }
      ]
    }
  ]
}
```

- `restricted` отражает только правила направлений; legacy-правило категории `restricted`
  не включает и показывается отдельно через `legacyRule` + badge.
- `rule` — legacy-правило категории (alias `legacyRule`); оно **не применяется** guard-ом.
- `directions` строится из каталога и сохранённых правил. Правило удалённого/исчезнувшего
  направления остаётся видимым с `catalogued=false`, `deleted=true` и именем
  `Направление Viva #<id>`.
- `catalog.source`: `LIVE` (сохранённый успешный ответ Viva в пределах срока свежести),
  `CACHED` (снимок устарел или последнее обновление завершилось ошибкой), `UNAVAILABLE`
  (нет пригодного снимка). `directionsReady=false` означает старый снимок без массива
  направлений; страница остаётся читаемой, но admission по направлению отказывает.
- Для admission authority — **только `LIVE`** и только с разрешимым направлением.
  CACHED/UNAVAILABLE и старый снимок дают `SOURCE_UNAVAILABLE` (retryable) и никогда не
  выводят «нет правила».

### `PUT /api/admin/training-restrictions/:typeId/directions/:directionId`

```json
{
  "minLevel": 2,
  "maxLevel": 4,
  "expectedRevision": 3,
  "idempotencyKey": "b3f1c9d2-...",
  "reason": "Ограничение для направления D+..B по решению тренерского совета"
}
```

- `400` (class-validator) — отсутствующие/некорректные поля DTO.
- `400 INVALID_TRAINING_LEVEL`, `400 INVALID_TRAINING_RANGE`, `400 INVALID_REVISION`,
  `400 REASON_REQUIRED`, `400 INVALID_VIVA_TYPE_ID`, `400 INVALID_VIVA_DIRECTION_ID` —
  сервисная валидация.
- `400 TRAINING_TYPE_NOT_GROUP` — категория не `GROUP`.
- `404 TRAINING_TYPE_NOT_FOUND` — категории нет в каталоге.
- `404 TRAINING_DIRECTION_NOT_FOUND` — направления нет **в этой категории**.
- `409 TRAINING_TYPE_DELETED` / `409 TRAINING_DIRECTION_DELETED`.
- `409 TRAINING_RULE_REVISION_CONFLICT` — набор правил изменился; в теле `currentRevision`.
- `409 IDEMPOTENCY_KEY_REUSED` — ключ уже использован для другого направления/действия.
- `503 TRAINING_TYPE_CATALOG_UNAVAILABLE` — каталог недоступен.
- `503 TRAINING_DIRECTION_CATALOG_UNAVAILABLE` — в снимке нет массива направлений;
  сначала нажмите «Обновить».

Повтор с тем же `idempotencyKey` возвращает исходный результат (`replayed=true`) и не создаёт
второе событие. Если правило уже равно запрошенному, возвращается `changed=false` без события.

Ответ: `{ changed, replayed, revision, typeId, directionId, rule, event }`.

### `DELETE /api/admin/training-restrictions/:typeId/directions/:directionId`

```json
{
  "expectedRevision": 4,
  "idempotencyKey": "5c1e...",
  "reason": "Снятие ограничения после согласования"
}
```

Удаляет правило только этого направления. `404 TRAINING_RESTRICTION_NOT_FOUND`, если правила
нет. Ответ: `{ changed, replayed, revision, typeId, directionId, rule: null, event }`.

> Совместимость: старые `PUT /:typeId` и `DELETE /:typeId` оставлены как tombstone и
> возвращают `409 DIRECTION_SCOPE_REQUIRED`. Они никогда не создают и не меняют правило
> категории; старый UI/автоматизация получают явную ошибку вместо неоднозначного 404.

### `GET /api/admin/training-restrictions/events?typeId=605&directionId=3137&limit=20&before=<cursor>`

Журнал изменений, новые сверху. `nextBefore` — непрозрачный курсор
`occurredAt|eventId`. `limit` ограничен `100`. События legacy-категории возвращаются со
`scope=TYPE`, `directionId=null`; события направлений — `scope=DIRECTION`.

### `POST /api/admin/training-restrictions/catalog/refresh`

Принудительно перечитывает каталог Viva и возвращает `200` + overview. Каталог только
читается (`GET /api/v1/exercises/types?page=N&size=500`, страницы до `last`/полного
`totalElements`), snapshot сохраняется в ЦУП вместе с направлениями. При отсутствии
действующего токена кнопка получает его штатным password grant ЦУП; это единственная
операция, которой разрешён token POST. Неполный, пустой или некорректный ответ **не**
становится `LIVE`. Ошибка обновления сохраняет прежний снимок и все правила.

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
  "directionId": 3137,
  "clientId": "viva-client-uuid",
  "phone": "+79990000000",
  "requestId": "lk1-booking-<id>"
}
```

- `vivaTypeId` — обязательный положительный integer, `type.id` занятия.
- `directionId` — **обязателен для enforcement**: `exerciseDirection.id` конкретного
  занятия из server-owned проверки. Без него решение `DENY / DIRECTION_REQUIRED`.
- `clientId` и/или `phone` — идентичность клиента для канонического уровня ЦУП.
- `requestId` — необязательный correlation id, возвращается эхом.

Ответ `200` (решение всегда в теле; транспортная ошибка/таймаут трактуются как отказ):

```json
{
  "schemaVersion": 1,
  "requestId": "lk1-booking-123",
  "tenantId": "iSkq6G",
  "typeId": 605,
  "directionId": 3137,
  "decision": "DENY",
  "code": "OUT_OF_RANGE",
  "retryable": false,
  "enforced": true,
  "shadow": false,
  "rule": { "minLevel": 5, "maxLevel": 7 },
  "player": { "level": 4, "grade": "C+" },
  "evaluatedAt": "2026-12-07T09:00:00.000Z"
}
```

| `code` | `decision` | Значение |
| --- | --- | --- |
| `ELIGIBLE` | ALLOW | уровень в диапазоне (границы включительно) |
| `UNRESTRICTED` | ALLOW | правила на это направление нет |
| `OUT_OF_RANGE` | DENY | уровень ниже/выше диапазона |
| `DIRECTION_REQUIRED` | DENY | `directionId` не передан; категория не подставляется |
| `LEVEL_UNKNOWN` | DENY | канонический уровень игрока не определён |
| `LEVEL_IDENTITY_CONFLICT` | DENY | противоречивая идентичность; не retryable |
| `SOURCE_UNAVAILABLE` | DENY | хранилище/каталог недоступны; `retryable=true` |
| `GUARD_DISABLED` | ALLOW | флаг выключен; `enforced=false` |

Перед чтением правила guard разрешает target по каталогу: категория должна существовать,
быть `GROUP` и не `deleted`; направление должно принадлежать **этой** категории и быть
не `deleted`. В ENFORCE иначе возвращается `404 TRAINING_DIRECTION_NOT_FOUND`,
`400 TRAINING_TYPE_NOT_GROUP`, `409 TRAINING_TYPE_DELETED` /
`409 TRAINING_DIRECTION_DELETED`; при не-LIVE/старом снимке — `200 SOURCE_UNAVAILABLE`
с `retryable=true`. В SHADOW отказы target возвращаются как HTTP 200 `SOURCE_UNAVAILABLE`,
`retryable=false`, `enforced=false`.

Правила для клиента:

1. Блокировать необратимое действие при `decision=DENY && enforced=true`.
2. При `enforced=false` — продолжать, но логировать `code`.
3. Любой не-200 ответ, таймаут или невалидный JSON — отказ (fail-closed).
4. Не кэшировать `ALLOW` дольше одной попытки и никогда не кэшировать `DENY`.
5. Передавать `directionId` из server-owned exercise, а не из browser body.

## 7. Журнал изменений

Каждое сохранение/снятие создаёт неизменяемое событие с `actor`, временем, ревизией
до/после, причиной и `idempotencyKey`. Журнал доступен на странице и через `GET /events`;
legacy-события категории сохраняются и показываются со `scope=TYPE`. Отрицательные и
повторные операции не создают событий. Секреты, телефоны и имена клиентов в журнал не
пишутся.

## 8. UI

Вкладка «Уровни» → подвкладка «Ограничения тренировок»
(`client-sdk/phab-training-restrictions-admin.js`):

- иерархия: категория → раскрывающийся список направлений; у каждого направления свои
  нижняя/верхняя границы, предпросмотр грейдов, сохранение и снятие;
- категория показывает, сколько направлений ограничено, и badge `legacy`, если есть
  старое правило категории; legacy-правило отображается, но помечено как не применяющееся
  автоматически;
- новая категория/направление из Viva показываются без правила и остаются unrestricted;
- поиск по категории, направлению, `typeId` и `directionId`; фильтры GROUP / с
  ограничением / без ограничения;
- состояния loading/error/empty, предупреждение при `CACHED`/`UNAVAILABLE` и при
  `directionsReady=false`; ошибка обновления не сбрасывает правила, журнал и раскрытие;
- кнопка «Обновить» доступна только с `training-restrictions:write`; «Перечитать» —
  с `training-restrictions:read`;
- `409` перечитывает правила и просит повторить;
- мобильная раскладка, клавиатурный фокус, `aria-expanded` для категорий; без inline
  handlers;
- кнопки изменения скрыты/заблокированы без `training-restrictions:write`.

## 9. Совместимый переход и включение

### 9.1 Проверка сохранённого каталога направлений

Перед миграцией проверить, что в ЦУП есть снимок с `directions`:

```js
// read-only
const record = await db.collection('training_type_catalog').findOne({ tenantId: 'iSkq6G' });
const groupTypes = (record?.types || []).filter((t) => t.format === 'GROUP' && !t.deleted);
const ready = groupTypes.every((t) => Array.isArray(t.directions));
```

Если `ready=false`, нажать «Обновить» на странице (или выполнить штатный refresh) до
включения guard. Не считать старый `directionCount` списком направлений. В сохранённом
live-снимке от 2026-12-05 направления есть; в operator-снимке от 2026-12-03 — только
`directionCount`. Новых чтений Viva в этом релизе не выполнялось.

### 9.2 Порядок

0. При наличии доверенного read-only доступа проверить каталог Viva; без доступа
   зафиксировать зависимость и использовать сохранённый снимок.
1. Создать индексы (раздел 2.2) при выключенных флагах.
2. Задать `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` (≥32 символа).
3. Включить `TRAINING_RESTRICTIONS_ADMIN_ENABLED=true` (+ существующий
   `PLAYER_RATING_ADMIN_ENABLED=true`) и выдать права.
4. Убедиться, что каталог содержит направления (`directionsReady=true`).
5. Если есть legacy-правила категорий — выполнить согласованную миграцию:
   ```sh
   # dry-run: только план, без записи
   TRAINING_RESTRICTIONS_MONGODB_URI=... VIVA_TENANT_ID=iSkq6G \
     node scripts/training-migrate-direction-rules.mjs --check

   # применение только после подтверждения владельца/оператора
   TRAINING_RESTRICTIONS_MONGODB_URI=... VIVA_TENANT_ID=iSkq6G \
     TRAINING_DIRECTIONS_MIGRATION_APPLY=CONFIRM \
     node scripts/training-migrate-direction-rules.mjs --apply
   ```
   Миграция копирует legacy-диапазон на **существующие на момент запуска** направления,
   пропускает уже настроенные и удалённые, не удаляет legacy-правило и не создаёт правила
   для будущих направлений. Повторный запуск идемпотентен по детерминированному
   `idempotencyKey`, в том числе если перенесённое правило позже сняли вручную: событие
   миграции остаётся доказательством и правило не создаётся снова.
6. Включить `TRAINING_LEVEL_GUARD_SHADOW=true` — решения считаются, но `enforced=false`;
   сверить распределение `code`.
7. Включить `TRAINING_LEVEL_GUARD_ENABLED=true`, снять shadow после согласования.
8. Откат: выключить `TRAINING_LEVEL_GUARD_ENABLED`/`SHADOW`, при необходимости скрыть
   страницу и отозвать токен. Данные правил, журнал и индексы сохраняются; Viva не
   затрагивается. Удаление индексов/коллекций — только отдельным подтверждённым действием.

## 10. Проверки

```sh
npx tsc -p tsconfig.build.json --noEmit --incremental false
npx ts-node test/training-type-catalog.service.test.ts
npx ts-node test/training-restrictions.service.test.ts
node --test test/training-restrictions-admin-ui.test.mjs
node --test test/training-direction-migration-plan.test.mjs
npx ts-node test/training-restrictions.integration.test.ts  # real Mongo replica set
```

Интеграционный тест требует одноразовый Mongo replica set и явные переменные (см. раздел 11
и `docs/level-03-training-eligibility-api-contract.md`). Покрыто: разные диапазоны двух
направлений одной категории; одно направление restricted, второе unrestricted; сохранение и
повторное открытие; снятие только выбранного; переименование категории/направления; новое
направление без правила; одинаковый `directionId` в разных категориях; legacy-правило не
применяется; ошибка каталога не удаляет правила; старый снимок без направлений; cross-tenant
изоляция; audit scope; отсутствие записей GAME/турниров.

## 11. Остаточные риски и зависимости

- Прямые записи через Viva вне ЛК/ЦУП не покрываются — это ограничение канала, не кода.
- Эндпоинт guard защищён серверным токеном, но не имеет отдельного per-caller rate limit;
  при публикации за пределами приватной сети нужен ingress-лимит и мониторинг.
- Сохранённый live-каталог от 2026-12-05 — baseline идентичности, не production authority.
  До ручного refresh на целевом ЦУП нельзя утверждать актуальность направлений; guard
  использует только LIVE-снимок в пределах TTL.
- `directionId` повторяется в разных категориях; любой потребитель, который передаёт только
  `directionId`, неверен. Требуется пара `(typeId, directionId)`.
- Legacy-правила не удаляются миграцией; они остаются в `training_level_rule` как история и
  отображаются в UI. Если оператор не выполнит миграцию, старое ограничение перестанет
  применяться к направлениям — это осознанный fail-safe против неявного наследования.
- Legacy-документы `training_level_rule` не содержат `tenantId`; в мультитенантной БД они
  отображаются как legacy без организации, а миграция относит их к текущему `VIVA_TENANT_ID`.
  До появления `tenantId` в legacy-документе это считается single-tenant остатком.
- `training_restrictions_meta.revision` остаётся общей на deployment. Правила изолированы по
  `tenantId`, но CAS-ревизия общая; при нескольких организациях с высокой конкуренцией нужна
  отдельная ревизия на тенант.
- Mongo-транзакции, HTTP API и UI проверены локальными тестами на synthetic данных; на
  стенде с доверенным доступом и в браузере не проверялись.
- В репозитории пока нет вызывающего кода для guard: end-to-end enforcement появится в
  LEVEL-04/#69 вместе с решением о прямом канале Viva.

## 12. Совместимость с LEVEL-00 v1.1 (#65) и Codex #69

- Шкала, включительные границы, numeric `1…7`, precision 5 — совпадают.
- Endpoint, header и коды `ELIGIBLE/UNRESTRICTED/OUT_OF_RANGE/LEVEL_UNKNOWN/
  LEVEL_IDENTITY_CONFLICT/SOURCE_UNAVAILABLE/GUARD_DISABLED` сохранены; добавлен
  `DIRECTION_REQUIRED`, `directionId` уже был в ответе.
- `UNRESTRICTED` выдаётся только после успешного разрешения пары `(typeId, directionId)`;
  неизвестный/удалённый target, старый снимок или недоступный каталог — fail closed.
- Флаги OFF/SHADOW/ENFORCE независимы от игр, турниров и R3; default OFF.
- Точный контракт для Codex #69 для T05:
  [`level-03-direction-granularity-contract.md`](./level-03-direction-granularity-contract.md).
