# Уровень → Ограничения игр (LEVEL-07 / ECP #83)

Страница ЦУП и административные/серверные API для настройки коридора присоединения к играм и
глобального переключателя ограничений игр. Реализация использует существующие режимы
`GAME_LEVEL_GUARD_MODE` — `off`, `shadow`, `enforce` — и не вводит второй механизм включения.
Тренировки и турниры не меняются.

> **Статус семантики (LEVEL-D04, уточнение владельца 03.12.2026).** Единый коридор
> присоединения задаётся администраторами ЦУП **на всю сеть PadlHub** и является обязательным
> сетевым правилом при включённых ограничениях. Организатор не может его расширить или
> отключить; настроек по станциям нет. Основа расчёта — **сохранённый диапазон игры**,
> выбранный организатором при создании (не личный рейтинг организатора). Сетевые смещения
> расширяют этот диапазон, каноническая шкала обрезает результат. Сервер ЦУП применяет
> политику в `POST /api/internal/game-eligibility/evaluate`; `OFF` снимает новые LEVEL-veto,
> `SHADOW` считает решение без блокировки, `ENFORCE` — действующий режим. Ретроактивных
> отмен нет. Переключатель — существующий GAME-режим, второго флага нет.
> Старый контракт `level-game-corridor-v1` (organizer rating anchor) **выведен из обращения**:
> запрос с ним получает `400 POLICY_CONTRACT_RETIRED` и не оценивается.

## 1. Продуктовые правила

- Каноническая шкала — рейтинг ЦУП: числовой уровень `1…7`, точность 5 знаков, грейды
  `D, D+, C, C+, B, B+, A` (`PLAYER_RATING_MIN/MAX`, `ratingNumericToGrade`).
- Глобальный переключатель имеет ровно три значения: `OFF`, `SHADOW`, `ENFORCE`.
  `OFF` не удаляет сохранённые настройки и не отменяет подтверждённые участия; `SHADOW`
  считает решение, но не блокирует новую запись; `ENFORCE` — действующий режим проверки.
- Основа политики — **сохранённый диапазон игры** `minLevel…maxLevel` (в формулах ниже
  `gameMin/gameMax`), который организатор выбрал при создании (например, числовой `2…3`).
  Личный рейтинг организатора не участвует.
- Сетевой коридор задаётся двумя неотрицательными смещениями `lowerOffset` (вниз) и
  `upperOffset` (вверх), от `0` до `6`, точность 5 знаков, и **расширяет** сохранённый
  диапазон игры:
  `effectiveMin = max(canonicalMin, gameMin − lowerOffset)`,
  `effectiveMax = min(canonicalMax, gameMax + upperOffset)`.
  Пример: `gameMin=2, gameMax=3` и `1/1` дают `1…4`.
- Границы включительные; результат обрезается по канонической шкале `1…7`
  (`clampedLower/clampedUpper` в ответе показывают, произошла ли обрезка).
- Коридор может быть не задан (`null`) только вне `ENFORCE`. `ENFORCE` без коридора
  отклоняется (`400 GAME_CORRIDOR_REQUIRED_FOR_ENFORCE`): иначе переключатель выглядел бы
  включённым, но никого не ограничивал.
- Обе границы сохранённого диапазона отсутствуют — игра **unrestricted** (сохранённое
  поведение G02): сетевые смещения не изобретают диапазон, рейтинг участника для LEVEL не
  читается, `decision=ALLOW`, `code=UNRESTRICTED`.
- Одна граница задана, границы перевёрнуты или диапазон помечен `UNRESOLVED` — явная
  недоступность/невалидный wire, а не молчаливое «разрешено всем».
- Для игры с достоверным сохранённым диапазоном **не требуется** исторический рейтинг или
  anchor организатора: сервер не перечитывает организатора ни при `CREATE_GAME`, ни при
  `JOIN_GAME`, ни при `PROMOTE_GAME_WAITLIST`.
- Актуальный уровень **присоединяющегося участника** читается в момент нового `JOIN`.
  Изменение рейтинга позже влияет только на следующий JOIN и никогда не отменяет уже
  подтверждённое участие.
- Ограничения игр независимы от ограничений тренировок и от турниров: отдельные коллекции,
  отдельные права, отдельный admin-флаг, отдельный экземпляр настроек.
- Правило не меняет цену, скидки, права, резидентство, R3 и обработку оплаченных операций.
- Подтверждённые и оплаченные участия, callback/replay и reconciliation не отменяются настройкой.

## 2. Модель данных

Коллекции MongoDB (та же БД, что и рейтинги: `GAME_RESTRICTIONS_MONGODB_DB` →
`PLAYER_RATINGS_MONGODB_DB` → `GAMES_MONGODB_DB` → `games`):

| Коллекция | Назначение | Индексы |
| --- | --- | --- |
| `game_restrictions_settings` | одна актуальная настройка (`_id: "settings"`) | `_id` (встроенный) |
| `game_restrictions_event` | неизменяемый журнал изменений | unique `{idempotencyKey:1}` — `game_restrictions_event_idem_uq`; `{occurredAt:-1,id:-1}` — `game_restrictions_event_time_id` |

`game_restrictions_settings`:
`{ _id: "settings", schemaVersion, mode, corridor: { lowerOffset, upperOffset } | null, revision,
updatedAt, updatedBy, lastEventId }`.

`game_restrictions_event`:
`{ id, schemaVersion, action: "UPDATE", before, after, revisionBefore, revisionAfter, occurredAt,
actor, reason, idempotencyKey }`. Персональные данные и телефоны не хранятся: только
`actor.id/login/title/roles` и причина.

Изменение выполняется транзакцией MongoDB: проверка `expectedRevision`, вставка события и
upsert настройки — атомарно. Конкурентное изменение возвращает `409`. Запись требует MongoDB
replica set; иначе `503 GAME_RESTRICTIONS_TRANSACTION_REQUIRED`.

В runtime используются `ensureMongoIndex`: вне production индексы создаются при подключении, в
`NODE_ENV=production` — только проверяются. Оператор обязан заранее применить индексы скриптом
(см. ниже); иначе admin/API отвечают `503 GAME_RESTRICTIONS_INDEX_NOT_READY`, а guard не
переходит в тихий ALLOW. Отдельного versioned migration framework в ph-admin нет.

### Индексы (production — verify-only)

```sh
# Только проверка, ничего не создаёт:
GAME_RESTRICTIONS_MONGODB_URI=... node scripts/game-restrictions-indexes.mjs --check

# Создание/доведение индексов; требует явного подтверждения:
GAME_RESTRICTIONS_MONGODB_URI=... GAME_RESTRICTIONS_INDEX_APPLY=CONFIRM \
  node scripts/game-restrictions-indexes.mjs --apply
```

Скрипт создаёт только индексы и не меняет данные; перед unique-индексом проверяет дубликаты;
повторный запуск идемпотентен. Backfill не требуется: пустая настройка означает bootstrap-режим
из окружения.

## 3. Конфигурация

| Переменная | Назначение | По умолчанию |
| --- | --- | --- |
| `GAME_LEVEL_GUARD_MODE` | существующий bootstrap-режим GAME guard: `off`, `shadow`, `enforce` | `off` |
| `GAME_RESTRICTIONS_ADMIN_ENABLED` | показывать страницу «Ограничения игр» в ЦУП | `false` |
| `GAME_RESTRICTIONS_INTEGRATION_TOKEN` | серверный токен ЛК→ЦУП для чтения правил, минимум 32 символа | не задан → `503` |
| `GAME_RESTRICTIONS_MONGODB_URI` | переопределение БД настроек | `PLAYER_RATINGS_MONGODB_URI` → `MONGODB_URI` |
| `GAME_RESTRICTIONS_MONGODB_DB` | имя БД | `PLAYER_RATINGS_MONGODB_DB` → `GAMES_MONGODB_DB` → `games` |
| `VIVA_TENANT_ID` | ключ тенанта | `iSkq6G` |

Флаг `GAME_RESTRICTIONS_ADMIN_ENABLED` принимает `1/true/yes/on`. Он управляет только
видимостью страницы и не включает enforcement.

`GAME_RESTRICTIONS_INTEGRATION_TOKEN` — отдельный секрет от
`GAME_ELIGIBILITY_INTEGRATION_TOKEN`: чтение правил личным кабинетом не даёт права вызывать
оценочный guard и ротируется независимо. Оба токена server-to-server; ни один не попадает в
браузер, URL или логи.

### Один источник режима

- Пока настройка `game_restrictions_settings` отсутствует, **legacy/bootstrap** GAME guard
  использует `GAME_LEVEL_GUARD_MODE` — это существующее совместимое поведение установок, которые
  ещё не открывали страницу ЦУП. D04-вызов (`policyContract`) в этом состоянии получает
  `503 GAME_RESTRICTIONS_SETTINGS_UNAVAILABLE`: локальный env-режим не является D04-решением.
- После первого сохранения на странице ЦУП сохранённый `mode` становится авторитетным; значение
  окружения больше не переопределяет его. В ответе admin overview это видно как
  `modeSource: "SETTINGS"` (до сохранения — `"ENVIRONMENT"`).
- Каждый новый admission читает `mode + corridor + revision` **одним свежим authoritative
  чтением**. Кэша режима/коридора нет: даже недавно прочитанный `OFF` не может авторизовать
  последующий JOIN после переключения на `ENFORCE`.
- Если хранилище настроек недоступно, guard отвечает
  `503 GAME_RESTRICTIONS_MODE_UNAVAILABLE` (fail-closed). Последний известный режим и env-режим
  как fallback не используются: иначе сохранённый `ENFORCE` мог бы молча превратиться в `ALLOW`.
- Если сохранённый режим или коридор повреждён, guard отвечает
  `503 GAME_RESTRICTIONS_SETTINGS_INVALID`, а не молча понижает режим.
- Если сохранённая настройка уже есть, а значение окружения стало невалидным, admin overview и
  cabinet API продолжают работать от сохранённой настройки; `flags.environmentModeValid=false`
  показывает расхождение. Guard также использует сохранённую настройку.

## 4. Права

Добавлены в каталог RBAC:

- `game-restrictions:read` — просмотр страницы, настроек и журнала; по умолчанию у `MANAGER`,
  `SUPER_ADMIN`.
- `game-restrictions:write` — сохранение настроек; по умолчанию у `SUPER_ADMIN` (`*`).

Права независимы от `training-restrictions:*` и турнирных прав. Все ответы admin API требуют
staff-аутентификацию и соответствующее право. Страница видна только при
`GAME_RESTRICTIONS_ADMIN_ENABLED=true` и включённом разделе «Уровни»
(`PLAYER_RATING_ADMIN_ENABLED=true` + `player-ratings:read`), как и существующая страница
ограничений тренировок.

## 5. Административный API

Base: `/api/admin/game-restrictions`.

### `GET /api/admin/game-restrictions`

```json
{
  "schemaVersion": 1,
  "tenantId": "iSkq6G",
  "revision": 2,
  "mode": "SHADOW",
  "modeSource": "SETTINGS",
  "corridor": { "lowerOffset": 0.5, "upperOffset": 0.5 },
  "updatedAt": "2026-12-02T10:00:00.000Z",
  "updatedBy": { "id": "admin-1", "login": "chief" },
  "scale": { "min": 1, "max": 7, "grades": ["D","D+","C","C+","B","B+","A"], "precision": 5 },
  "flags": { "adminEnabled": true, "environmentMode": "OFF", "environmentModeValid": true }
}
```

### `PUT /api/admin/game-restrictions`

```json
{
  "mode": "SHADOW",
  "corridor": { "lowerOffset": 0.5, "upperOffset": 0.5 },
  "expectedRevision": 1,
  "idempotencyKey": "b3f1c9d2-...",
  "reason": "Пилот коридора для игр, согласование с владельцем"
}
```

`corridor: null` снимает коридор. Ответ:
`{ changed, replayed, revision, settings, event }`.

Ошибки:

- `400 INVALID_GAME_RESTRICTION_MODE` — режим не `OFF/SHADOW/ENFORCE`.
- `400 INVALID_GAME_CORRIDOR` — отсутствует одна граница, значение вне `0…6` или не число.
- `400 REASON_REQUIRED`, `400 INVALID_IDEMPOTENCY_KEY`, `400 INVALID_REVISION`.
- `409 GAME_RESTRICTIONS_REVISION_CONFLICT` — настройку изменили параллельно; в теле
  `currentRevision`.
- `409 IDEMPOTENCY_KEY_REUSED` — ключ уже использован для другого изменения.
- `503 GAME_RESTRICTIONS_STORE_UNAVAILABLE` / `GAME_RESTRICTIONS_TRANSACTION_REQUIRED`.
- `503 GAME_RESTRICTIONS_INDEX_NOT_READY` — в production не применены индексы; запустите
  `scripts/game-restrictions-indexes.mjs --check`, затем `--apply` с `CONFIRM`.
- `503 GAME_LEVEL_MODE_INVALID` — значение окружения не `off/shadow/enforce`, пока нет сохранённой
  настройки.

Повтор с тем же `idempotencyKey` и теми же данными возвращает `replayed=true` без нового события.
Если настройка уже равна запрошенной, возвращается `changed=false` без события.

### `GET /api/admin/game-restrictions/events?limit=20&before=<cursor>`

Журнал, новые сверху. `nextBefore` — непрозрачный курсор `occurredAt|eventId`; `limit` до `100`.

## 6. API для личных кабинетов

`GET /api/internal/game-restrictions/rules`

Заголовки:

```text
x-cup-game-restrictions-token: <GAME_RESTRICTIONS_INTEGRATION_TOKEN>
```

Токен только server-to-server; никогда не попадает в браузер, URL, логи или Node-RED responses.
Ответ `200`:

```json
{
  "schemaVersion": 1,
  "tenantId": "iSkq6G",
  "revision": 2,
  "mode": "SHADOW",
  "modeSource": "SETTINGS",
  "enforced": false,
  "shadow": true,
  "corridorApplied": true,
  "corridorEnforced": false,
  "corridor": { "lowerOffset": 0.5, "upperOffset": 0.5 },
  "networkScope": "ALL_STATIONS",
  "updatedAt": "2026-12-02T10:00:00.000Z",
  "effectiveRange": null
}
```

Необязательный query `organizerLevel` (канонический `1…7`) добавляет **только
административный предпросмотр** вокруг указанного уровня. Это не политика v2 и не основание
для допуска: боевой evaluator использует сохранённый диапазон игры и игнорирует личный
рейтинг организатора. Страница ЦУП сохранена без изменений.

```json
"effectiveRange": {
  "organizerLevel": 4,
  "minLevel": 3.5,
  "maxLevel": 4.5,
  "minGrade": "C+",
  "maxGrade": "B",
  "clampedLower": false,
  "clampedUpper": false
}
```

`corridorApplied` = коридор задан и режим не `OFF` (коридор участвует в решении);
`corridorEnforced` = коридор задан и режим `ENFORCE` (коридор запрещает).
`networkScope` всегда `ALL_STATIONS`: локальных переопределений нет.

Ошибки: `401 GAME_RESTRICTIONS_UNAUTHORIZED`, `503 GAME_RESTRICTIONS_TOKEN_NOT_CONFIGURED`,
`400 INVALID_ORGANIZER_LEVEL`, `503 GAME_RESTRICTIONS_STORE_UNAVAILABLE`,
`503 GAME_RESTRICTIONS_INDEX_NOT_READY`, `503 GAME_RESTRICTIONS_MODE_UNAVAILABLE`.

Клиент не должен трактовать недоступность API или `null`-коридор как «ограничений нет»:
недоступность — это отдельное состояние, которое запрещает новый ENFORCE, а не разрешает запись.

### Оценка допуска к игре (writer contract LEVEL-D04 v2 для Codex #66/#69)

`POST /api/internal/game-eligibility/evaluate` — единственная точка применения политики.
Один и тот же endpoint обслуживает два явно разделённых контракта:

- **D04 v2** — запрос с `policyContract: "level-game-range-expansion-v2"` и обязательным `gameContext`;
- **legacy compatibility** — прежний envelope без `policyContract`. Он остаётся совместимым, но
  **не является D04 binding**: в ответе нет D04-маркера, а организатор по-прежнему резолвится
  live. D04-managed writer не должен использовать legacy-ответ как разрешение.
- **v1 retired** — `policyContract: "level-game-corridor-v1"` получает
  `400 POLICY_CONTRACT_RETIRED`. Любой неизвестный marker получает
  `400 POLICY_CONTRACT_UNSUPPORTED`, без downgrade в legacy.

D04 v2-запрос (точный wire):

```json
{
  "requestId": "join-42:1",
  "activityId": "game-42",
  "action": "JOIN_GAME",
  "tenantId": "iSkq6G",
  "clientId": "player-123",
  "phone": "79990000000",
  "minLevel": 2,
  "maxLevel": 3,
  "policyContract": "level-game-range-expansion-v2",
  "gameContext": {
    "revision": "7",
    "individualRuleState": "RESOLVED"
  }
}
```

Правила wire:

- `policyContract` и `gameContext` обязательны вместе; одно без другого — `400`.
  `gameContext.revision` — непустая server-owned версия exact game/draft.
- `minLevel/maxLevel` — **исходный сохранённый диапазон игры** на канонической шкале `1…7`,
  точность 5 знаков. Оба поля обязаны присутствовать: числа либо `null`.
  `null/null` — unrestricted-игра (G02). Это не legacy individual rule и не заранее
  расширенный диапазон.
- `gameContext.individualRuleState` обязателен: `RESOLVED` (диапазон достоверен) или
  `UNRESOLVED` (persisted диапазон нечитаем и передан как `null/null` placeholders).
- `gameContext.anchor` для v2 не обязателен; legacy поле может отсутствовать или быть `null`
  и **игнорируется**. `gameContext.organizerClientId` остаётся business/ACL metadata и не
  участвует в формуле. Response всегда отдаёт `anchor: null`; фиктивный snapshot не создаётся.
- Топ-level `organizerClientId/organizerPhone` относятся к legacy envelope и в v2 отклоняются
  (`400 GAME_CONTEXT_INVALID`).
- Одна граница `null`, `minLevel > maxLevel`, отсутствие поля или `UNRESOLVED` с числами —
  `400 GAME_RANGE_INVALID` / `400 GAME_CONTEXT_INVALID` (часть случаев с отсутствующим полем
  отклоняется flat DTO validation до контроллера).

D04 v2-ответ (успешный ENFORCE, игра `2…3`, смещения `1/1`):

```json
{
  "schemaVersion": 1,
  "requestId": "join-42:1",
  "activityId": "game-42",
  "action": "JOIN_GAME",
  "tenantId": "iSkq6G",
  "clientId": "player-123",
  "decision": "ALLOW",
  "code": "ELIGIBLE",
  "retryable": false,
  "enforced": true,
  "shadow": false,
  "rule": { "minLevel": 1, "maxLevel": 4 },
  "networkRange": { "organizerLevel": null, "minLevel": 1, "maxLevel": 4, "clampedLower": false, "clampedUpper": false },
  "effectiveRange": { "minLevel": 1, "maxLevel": 4 },
  "networkScope": "ALL_STATIONS",
  "revision": 7,
  "policyRevision": 7,
  "policyContract": "level-game-range-expansion-v2",
  "gameContextRevision": "7",
  "mode": "ENFORCE",
  "policySource": "SETTINGS",
  "corridorApplied": true,
  "individualRange": { "minLevel": 2, "maxLevel": 3 },
  "individualRuleState": "RESOLVED",
  "anchor": null,
  "player": { "level": 3.25, "grade": "C" },
  "evaluatedAt": "2026-12-03T10:00:00.000Z"
}
```

Семантика полей:

- `clientId` — echo актуального участника; именно его текущий canonical level читается в момент
  запроса. Writer сравнивает clientId со связанным actor вместе с
  `tenantId/activityId/action/requestId/gameContextRevision/policyContract`.
- `individualRange` — исходный сохранённый диапазон (echo `minLevel/maxLevel`), `null` для G02.
- `rule` — эффективный расширенный диапазон; `networkRange` — совместимое диагностическое
  представление того же диапазона (не дополнительное пересечение). `effectiveRange` — alias
  `rule` для существующих потребителей.
- `networkRange.organizerLevel` в v2 всегда `null`: organizer anchor не используется.
  `clampedLower/clampedUpper` показывают обрезку вычисленных границ по шкале.
- `corridorApplied=true` при успешном расчёте диапазона, включая нулевые offsets; `false` для
  `OFF`, G02, `UNRESOLVED` и отсутствия коридора при наличии диапазона.
- `anchor` в v2 всегда `null`; `individualRuleState` — echo `RESOLVED/UNRESOLVED`.
- `code=ELIGIBLE` для `CREATE_GAME` означает, что сохранённый диапазон допустим; `player=null`,
  уровень создателя/организатора не читался. Это не participant admission.
- `policyRevision` — revision авторитетной настройки; `revision` сохранён для совместимости.
  `policySource` у D04 v2 всегда `SETTINGS`.

Режимы:

| Состояние | Ответ D04 v2 |
| --- | --- |
| Свежий trusted `OFF` | `ALLOW/GUARD_DISABLED`, `enforced=false`, `shadow=false`, `corridorApplied=false`, `rule/networkRange=null`; participant для LEVEL не читается. |
| Свежий trusted `SHADOW` | тот же расчёт и would-deny, `enforced=false`, `shadow=true`; LEVEL-ошибка наблюдается, но не блокирует команду. |
| `ENFORCE`, участник без canonical уровня | `LEVEL_UNKNOWN/DENY`, `retryable=false`. |
| `ENFORCE`, identity conflict | `LEVEL_IDENTITY_CONFLICT/DENY`, без bypass. |
| `CREATE_GAME` с сохранённым диапазоном | `ALLOW/ELIGIBLE`, `player=null`, `rule/networkRange` рассчитаны; уровень создателя/организатора не читается. |
| Нет сохранённого диапазона (оба `null`) | `ALLOW/UNRESTRICTED`, G02; participant не читается; коридор не требуется. |
| Диапазон есть, но `UNRESOLVED` / нет corridor (SHADOW или ENFORCE) | `SOURCE_UNAVAILABLE/DENY`, `retryable=true`, reason `GAME_RANGE_UNRESOLVED` или `GAME_CONTEXT_UNRESOLVED`; новых effects 0. Защитный случай нечитаемого persisted-диапазона после валидации — тот же ответ. |
| Невалидный wire-диапазон (одна граница, `minLevel > maxLevel`, отсутствие поля, `UNRESOLVED` с числами) | HTTP `400 GAME_RANGE_INVALID` / `GAME_CONTEXT_INVALID` либо flat DTO validation 400; до любой оценки и до чтения уровня. |
| Нет persisted настройки или storage недоступен | HTTP `503` (`GAME_RESTRICTIONS_SETTINGS_UNAVAILABLE` / `GAME_RESTRICTIONS_MODE_UNAVAILABLE`), не `OFF`. |

`CREATE_GAME` использует тот же v2-контракт: writer передаёт выбранный организатором диапазон
как `minLevel/maxLevel`, а ЦУП проверяет сам диапазон под действующей политикой и возвращает
`ALLOW/ELIGIBLE` с `player=null`. Уровень создателя/организатора при CREATE не читается:
создание не является JOIN, а личный рейтинг организатора не должен ограничивать выбор
диапазона. Если CREATE впервые записывает организатора участником, его участие проходит
отдельный `JOIN_GAME` evaluator с текущим уровнем. `JOIN_GAME` (включая приём в
WAITLIST) оценивает текущий canonical уровень `clientId` и работает без исторического
anchor; `PROMOTE_GAME_WAITLIST` продолжает уже принятую запись без повторной LEVEL-оценки
(см. D05 ниже). При отсутствии обеих границ сохраняется G02 (unrestricted), без anchor
fallback.

Обязанности writer'а Codex: передавать точный server-owned `gameContext` с сохранёнными
`minLevel/maxLevel` и `individualRuleState`, сохранять выбранный организатором диапазон в
записи игры, уважать `decision` при `enforced=true`, не блокировать при `shadow=true`, не
кэшировать решение как transferable grant, не пересчитывать уже подтверждённые участия и не
подставлять личный рейтинг организатора вместо сохранённого диапазона. Для `CREATE_GAME`
принимать `ALLOW/ELIGIBLE` как разрешение диапазона, а не как проверку участника; участника
оценивать отдельным `JOIN_GAME`/`PROMOTE_GAME_WAITLIST`.

### D05 — персональное приглашение и continuity принятой очереди

D05 не меняет формулу D04, шкалу, настройки, storage, RBAC/audit. Это две точечные
исключения из **LEVEL**-veto и один запрет на повторную оценку:

- обычный новый `JOIN_GAME` (включая приватную игру по обычной ссылке и приём в WAITLIST)
  проверяет текущий canonical уровень участника против расширенного сохранённого диапазона;
- **действительное персональное приглашение** разрешает вступление вне диапазона. Исключение
  только из LEVEL: auth, tenant/game/actor ACL, вместимость, очередь и исходные финансовые
  правила сохраняются. Обычная ссылка, `invitationId`/URL или клиентский boolean сами по себе
  исключения не дают;
- `PROMOTE_GAME_WAITLIST` для **той же уже принятой серверной записи** не перечитывает уровень
  и не вводит повторный LEVEL-veto из-за изменённого уровня/диапазона/коридора. Проверка
  принадлежности и факта принятия записи, capacity/CAS/оплата/идемпотентность остаются у
  writer'а. Голый `action=PROMOTE` без подтверждённой записи не является accepted promotion;
  выход и новое вступление — новый admission.

Дополнительное поле запроса (только D04 v2):

```json
"admissionContext": {
  "kind": "PERSONAL_INVITE",
  "reference": "invite:opaque-server-reference",
  "verifiedAt": "2026-12-03T10:00:00.000Z",
  "proof": "<64 lowercase hex>"
}
```

- `kind`: `PERSONAL_INVITE` (только `JOIN_GAME`, обязателен `phone`) или
  `ACCEPTED_WAITLIST_PROMOTION` (только `PROMOTE_GAME_WAITLIST`).
- `reference`: opaque server-side ссылка на приглашение/принятую запись очереди, не флаг и не
  browser-значение.
- `verifiedAt`: канонический UTC timestamp server-проверки в единственной форме
  `YYYY-MM-DDTHH:MM:SS.sssZ` (результат `Date.prototype.toISOString()`). Timestamp входит в
  подпись, поэтому 20-символьная форма отклоняется: иначе один момент времени давал бы две
  разные подписи.
- `proof`: `hex(HMAC-SHA256(integration token, canonicalTuple))`, где

```text
canonicalTuple = JSON.stringify([
  "level-game-admission-v1", tenantId, activityId, action, clientId, phone ?? "",
  minLevel, maxLevel, gameContext.revision, kind, reference, verifiedAt, requestId
])
```

Ключ — тот же server-only `GAME_ELIGIBILITY_INTEGRATION_TOKEN`, что и в заголовке
`x-cup-game-eligibility-token`; proof никогда не возвращается. CUP проверяет proof и
привязку к tenant/activity/action/clientId/phone/диапазону/revision/requestId. Приглашение или
запись очереди проверяет trusted LK1 issuer/reader **до** выпуска proof; браузер не должен
передавать `admissionContext` напрямую.

Ошибки:

| Ситуация | Ответ |
| --- | --- |
| `admissionContext` без v2 marker | `400 POLICY_CONTRACT_REQUIRED`; legacy branch не оценивает |
| `PROMOTE_GAME_WAITLIST` без `admissionContext` | `400 ADMISSION_CONTEXT_REQUIRED`; голый action не даёт continuity. Для v2 это wire-требование, оно имеет приоритет и над `OFF`, и над G02: promotion обязан доказать принятую запись, даже когда LEVEL-вето в данный момент не действует |
| `kind` не соответствует action, `CREATE_GAME` с контекстом, invite без `phone` | `400 ADMISSION_CONTEXT_INVALID` |
| proof отсутствует/не совпал/принадлежит другому attempt | `400 ADMISSION_PROOF_INVALID`; fallback в обычную оценку нет |
| валидный invite/promotion | `ALLOW/ELIGIBLE`, `player=null`, `admission={kind,reference,verifiedAt}`, reason `PERSONAL_INVITE_LEVEL_EXEMPT` или `ACCEPTED_WAITLIST_CONTINUITY` |
| `OFF` | `ALLOW/GUARD_DISABLED`; LEVEL-исключение не требуется |
| G02 (`null/null`, RESOLVED) | `ALLOW/UNRESTRICTED`; LEVEL-исключение не требуется |
| `SHADOW` | тот же would-allow, `shadow=true`, `enforced=false` |
| сохранённый диапазон стал `UNRESOLVED` при accepted promotion | continuity сохраняется: `ALLOW/ELIGIBLE`, `rule=null`; повторного LEVEL-veto нет |

`admissionContext` не отменяет проверку свежих SETTINGS/mode: недоступная настройка остаётся
`503`, а не превращается в `OFF`. Комбинация «приглашение + WAITLIST» в CUP не описывается:
LEVEL-исключение применяется, очередь/вместимость остаются у writer'а; неописанная граница
передаётся владельцу, а не выдаётся за PASS.

Дополнительные границы D05:

- **Отсутствующий коридор при доказанном исключении.** Для нормального JOIN диапазон без
  коридора — `SOURCE_UNAVAILABLE`. Для доказанного персонального приглашения или accepted
  promotion D05 применяет LEVEL-исключение/continuity: ответ `ALLOW/ELIGIBLE`, `rule=null`,
  `corridorApplied=false`, повторного LEVEL-veto нет. Это continuity-правило, а не обход
  настроек: сохранение настроек по-прежнему запрещает `ENFORCE` без коридора, а
  `policyRevision`/mode echo остаются в ответе.
- **Replay.** Proof привязан к точному attempt (`requestId` + actor/game/range) и не является
  transferable capability; evaluator stateless. Повтор того же запроса даёт тот же ответ, а
  идемпотентность операции обеспечивает writer. CUP не проверяет возраст proof: writer
  обязан проверить действующий grant/принятую запись в момент выпуска proof и не кэшировать
  proof между операциями. Отдельный ключ proof вместо transport-токена — возможное
  последующее усиление, не часть этого минимального контракта.
- **Audit.** Endpoint остаётся read-only (`@SkipAdminMutationAudit`); решение и `admission`
  echo должен аудировать writer вместе с операцией. Настройки/аудит/RBAC ЦУП не меняются.

### Integration binding D04/D05 для #66/#69

- Выбранная CUP-реализация — **PR207 / эта ветка**: `level-game-range-expansion-v2`,
  top-level сохранённые `minLevel/maxLevel`, `gameContext.revision/individualRuleState`,
  ответ `individualRange/rule/networkRange/effectiveRange`, плюс `admission` из D05.
- LK1 D04-адаптер должен использовать этот marker/envelope: принять `networkRange` как
  диагностическое представление effective range (не требовать `null`), отправлять
  сохранённый диапазон, проверять `admission` echo и выпускать HMAC proof для D05.
- CUP PR208 и marker `level-game-corridor-v2` **исключены** из этого состава: это другая
  форма ответа; LK1 pin, собранный под неё, не совместим с PR207 без адаптера. Два wire не
  выдаются за один состав.

## 7. Журнал изменений

Каждое **изменяющее** сохранение создаёт неизменяемое событие с `actor` из аутентифицированного
пользователя, временем, ревизиями до/после, режимом и коридором до/после, причиной и
`idempotencyKey`. Повторные/невалидные операции событий не создают. Сохранение без изменения
возвращает `changed=false, event=null`; ключ идемпотентности для такого no-op не сохраняется, и
повтор после параллельного изменения может быть применён заново. Журнал доступен на странице и
через `GET /events`; секреты, телефоны и имена клиентов не пишутся.

## 8. UI

Вкладка «Уровни» → подвкладка «Ограничения игр»
(`client-sdk/phab-training-restrictions-admin.js`, общий скрипт раздела «Уровни»):

- глобальный переключатель существующих режимов `OFF/SHADOW/ENFORCE` с пояснением каждого;
- нижняя и верхняя границы сетевого коридора (`0…6`); отдельного чекбокса «включить
  коридор» нет — единственный переключатель это режим, а `ENFORCE` требует заданного коридора;
- живой предпросмотр допустимого диапазона для выбранного уровня организатора, с грейдами и
  отметкой обрезки по шкале `1…7`;
- обязательная причина изменения (минимум 10 символов) и `expectedRevision`;
- обработка `409` перечитывает ревизию, **сохраняет черновик** пользователя и просит проверить
  данные перед повторным сохранением (без ложного сообщения «сохранено»);
- журнал изменений с «Показать ещё»;
- loading/error/empty состояния; кнопка сохранения заблокирована без
  `game-restrictions:write`;
- мобильная раскладка, клавиатурный фокус, отсутствие inline-обработчиков;
- текст страницы фиксирует LEVEL-D04: коридор задаётся на всю сеть PadlHub, применяется
  сервером, организатор не может его расширить или отключить, тренировки и турниры независимы.

Страница сохранена без изменений по указанию владельца. Её предпросмотр вокруг выбранного
уровня организатора — административная иллюстрация, а не основание допуска: боевой evaluator v2
использует сохранённый диапазон игры и не читает личный рейтинг организатора.

Страница независима от страницы ограничений тренировок: если `TRAINING_RESTRICTIONS_ADMIN_ENABLED`
выключен, «Ограничения игр» продолжает работать при своём флаге и правах.

## 9. Включение и откат

1. Убедиться, что существующий GAME guard настроен и проверен; значение
   `GAME_LEVEL_GUARD_MODE` остаётся bootstrap-режимом.
2. Применить индексы: `node scripts/game-restrictions-indexes.mjs --check`, затем `--apply` с
   `GAME_RESTRICTIONS_INDEX_APPLY=CONFIRM`; после рестарта повторить `--check`. Скрипт не меняет
   данные и идемпотентен.
3. Задать `GAME_RESTRICTIONS_INTEGRATION_TOKEN` (новый секрет ≥32 символа, не переиспользовать
   старые/скомпрометированные значения).
4. Включить `GAME_RESTRICTIONS_ADMIN_ENABLED=true` (и существующий `PLAYER_RATING_ADMIN_ENABLED=true`),
   выдать права ролям. Существующим ролям `MANAGER` нужно явно выдать `game-restrictions:read`, если
   их сохранённый список прав не содержит новый ключ.
5. Сохранить настройку в ЦУП при `OFF` — это фиксирует CUP как авторитетный источник режима.
6. Для наблюдения выбрать `SHADOW`, сверить распределение решений; для блокировки — `ENFORCE`
   с заданным коридором только после отдельного допуска владельца.
7. Откат: выбрать `OFF` (настройка сохраняется, новые LEVEL-отказы для игр не применяются) или
   скрыть страницу `GAME_RESTRICTIONS_ADMIN_ENABLED=false`. Данные и журнал сохраняются;
   тренировки/турниры/R3 не затрагиваются.

**Production, реальные платежи, запись Viva, изменение Node-RED и включение ENFORCE требуют
отдельного разрешения владельца.** Эта реализация не выполняет выкладку.

## 10. Проверки

```sh
npx tsc -p tsconfig.build.json --noEmit --incremental false
npx ts-node test/game-restrictions.service.test.ts
npx ts-node test/game-level-eligibility.test.ts
npx ts-node test/game-corridor-enforcement.test.ts
npx ts-node test/game-corridor-range-v2.test.ts
npx ts-node test/game-d04-wire.test.ts
node --test test/game-restrictions-admin-ui.test.mjs test/training-restrictions-admin-ui.test.mjs
npm run build
```

Интеграционная проверка с реальным Mongo описана в
`test/game-restrictions.integration.test.ts`; она требует одноразовый replica set и явные
`GAME_RESTRICTIONS_TEST_MONGODB_URI`/`GAME_RESTRICTIONS_TEST_MONGODB_DB` (см. раздел 2
`docs/training-restrictions.md` для формата запуска). Без disposable Mongo тест не запускается и
не выдаётся за PASS.

## 11. Остаточные риски и зависимости

- **Применение ограничено управляемым серверным writer'ом.** ЦУП применяет сетевой коридор в
  `/internal/game-eligibility/evaluate` (LEVEL-D04), но сам `CREATE`/`JOIN` в ЛК1/Node-RED
  остаётся ответственностью Codex #66/#69: пока writer не вызывает evaluate, покрытие считается
  неподтверждённым. Прямые записи через Viva вне ЛК/ЦУП не покрываются (LEVEL-D01).
- **Существующий LK1-переключатель.** В ЛК1/Node-RED может оставаться собственный
  `LK_GAME_LEVEL_MODE`. CUP-настройка авторитетна для `/internal/game-eligibility/evaluate`, но
  пока не доказано, что все writer-пути ЛК1 используют этот endpoint. Это остаётся границей
  интеграции #66/#69; второй независимый флаг в ЦУП не вводится.
- **Доступность Mongo.** Каждый новый admission читает настройку свежим запросом; кэша режима
  нет. При сбое хранилища guard отвечает `503 GAME_RESTRICTIONS_MODE_UNAVAILABLE`, а не последним
  известным `OFF` и не env-режимом: иначе сохранённый `ENFORCE` мог бы молча превратиться в
  `ALLOW`. Эту fail-closed границу нужно подтверждать на целевом runtime, а не по локальному
  mock.
- **Права и аудит.** Изменения прав RBAC и новый публичный internal-контракт требуют
  независимого review; интеграция с реальным ЛК не проверена в этом сеансе.
- **Индексы.** В production runtime только проверяет индексы; оператор применяет их скриптом
  `scripts/game-restrictions-indexes.mjs`. Без этого admin/API отвечают
  `503 GAME_RESTRICTIONS_INDEX_NOT_READY`.
- **Один тенант в MVP.** Настройка хранится одним документом `_id:"settings"` без tenant-ключа,
  как и правила тренировок; `VIVA_TENANT_ID` только возвращается в ответах. Для нескольких
  организаций потребуется ключ `(tenantId)` и миграция.
- **Исторические игры без диапазона и без якоря.** Для игры с достоверным сохранённым
  `minLevel/maxLevel` исторический рейтинг/anchor организатора не требуется. Если обе границы
  отсутствуют, сохраняется G02: игра unrestricted, LEVEL-проверка не применяется, рейтинг
  организатора не реконструируется. Если диапазон помечен `UNRESOLVED` или нечитаем,
  `ENFORCE` отвечает `SOURCE_UNAVAILABLE` / `GAME_RANGE_UNRESOLVED` (retryable), а не
  молчаливым ALLOW. Ретроактивных изменений и массового backfill нет: настройка не переписывает
  существующие игры и подтверждённые участия.
- **Старый v1-контракт.** Любой writer, всё ещё отправляющий `level-game-corridor-v1`, получает
  `400 POLICY_CONTRACT_RETIRED`; это не ошибка транспорта и не повод повторять запрос как v2.
  Writer обязан перейти на `level-game-range-expansion-v2` и передавать сохранённый диапазон игры.
