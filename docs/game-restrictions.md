# Уровень → Ограничения игр (LEVEL-07 / ECP #83)

Страница ЦУП и административные/серверные API для настройки коридора присоединения к играм и
глобального переключателя ограничений игр. Реализация использует существующие режимы
`GAME_LEVEL_GUARD_MODE` — `off`, `shadow`, `enforce` — и не вводит второй механизм включения.
Тренировки и турниры не меняются.

> **Статус семантики (LEVEL-D04, решение владельца 02.12.2026).** Единый коридор присоединения
> задаётся администраторами ЦУП **на всю сеть PadlHub** и является обязательным сетевым правилом
> при включённых ограничениях. Организатор не может его расширить или отключить; настройки по
> станциям нет. Сервер ЦУП применяет коридор в `POST /api/internal/game-eligibility/evaluate`
> под режимом `ENFORCE`; индивидуальное правило игры может только дополнительно сузить диапазон.
> `OFF` снимает новые LEVEL-veto, `SHADOW` считает решение без блокировки. Ретроактивных
> отмен нет. Переключатель — существующий GAME-режим, второго флага нет.

## 1. Продуктовые правила

- Каноническая шкала — рейтинг ЦУП: числовой уровень `1…7`, точность 5 знаков, грейды
  `D, D+, C, C+, B, B+, A` (`PLAYER_RATING_MIN/MAX`, `ratingNumericToGrade`).
- Глобальный переключатель имеет ровно три значения: `OFF`, `SHADOW`, `ENFORCE`.
  `OFF` не удаляет сохранённые настройки и не отменяет подтверждённые участия; `SHADOW`
  считает решение, но не блокирует новую запись; `ENFORCE` — действующий режим проверки.
- Коридор задаётся двумя неотрицательными смещениями относительно канонического уровня
  организатора: `lowerOffset` (вниз) и `upperOffset` (вверх), от `0` до `6`, точность 5 знаков.
  Например, организатор `4` и смещения `0.5/0.5` дают `3.5–4.5`.
- Границы включительные; результат обрезается по шкале `1…7` (для организатора `1` нижняя
  граница не опускается ниже `1`, для `7` верхняя не поднимается выше `7`).
- Коридор может быть не задан (`null`) только вне `ENFORCE`. `ENFORCE` без коридора
  отклоняется (`400 GAME_CORRIDOR_REQUIRED_FOR_ENFORCE`): иначе переключатель выглядел бы
  включённым, но никого не ограничивал.
- При `ENFORCE` действующий диапазон = пересечение сетевого коридора и индивидуального
  правила игры. Индивидуальное правило может быть только уже; более широкое обрезается.
  Пустое пересечение — отказ (`OUT_OF_RANGE`, reason `EMPTY_INTERSECTION`), а не «разрешено всем».
- Якорь коридора — **неизменяемый canonical snapshot организатора**, сохранённый доверенным
  writer'ом при создании игры. D04 `JOIN_GAME`/`PROMOTE_GAME_WAITLIST` не перечитывает текущий
  уровень организатора и не переякоривает коридор. Только `CREATE_GAME` под `ENFORCE` без
  сохранённого snapshot может один раз получить его свежим canonical-чтением ЦУП. Историческая
  игра без snapshot получает `SOURCE_UNAVAILABLE` / reason `GAME_ANCHOR_UNRESOLVED` (retryable),
  а не молчаливый обход или live lookup, выданный за исторический snapshot.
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

Необязательный query `organizerLevel` (канонический `1…7`) добавляет серверный предпросмотр:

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

### Оценка допуска к игре (writer contract LEVEL-D04 для Codex #66/#69)

`POST /api/internal/game-eligibility/evaluate` — единственная точка применения коридора.
Один и тот же endpoint обслуживает два явно разделённых контракта:

### D04 после уточнения выбора диапазона

ЛК1-кандидат использует `policyContract: "level-game-corridor-v2"` на том же внутреннем маршруте. В `gameContext` он передаёт `revision` и `individualRuleState`. `minLevel` и `maxLevel` содержат сохранённые границы для JOIN и PROMOTE, а для CREATE — выбор для нового черновика. Значения `null/null` с состоянием `RESOLVED` обозначают игру без диапазона. Для `UNRESOLVED` применяется существующий код недоступности источника.

При JOIN и PROMOTE ЦУП читает сохранённые GAME-настройки одним запросом, расширяет обе границы на соответствующие offsets в канонической шкале 1–7 и оценивает актуальный канонический уровень участника включительно. Ответ возвращает исходные границы в `individualRange` и применённые в `effectiveRange`. CREATE проверяет форму диапазона без чтения уровня организатора. G02 и свежий OFF также обходятся без чтения рейтинга. Ревизия, режим и идентификаторы запроса остаются в ответе.

Ветку `level-game-corridor-v1` ниже обслуживаем для совместимости с прежними потребителями. Для применения уточнённой механики вызывающая сторона должна запросить и проверить версию v2.

- **D04** — запрос с `policyContract: "level-game-corridor-v1"` и обязательным `gameContext`;
- **legacy compatibility** — прежний envelope без `policyContract`. Он остаётся совместимым, но
  **не является D04 binding**: в ответе нет D04-маркера, а организатор по-прежнему резолвится
  live. D04-managed writer не должен использовать legacy-ответ как разрешение.

D04-запрос (точный wire):

```json
{
  "requestId": "join-42:1",
  "activityId": "game-42",
  "action": "JOIN_GAME",
  "tenantId": "iSkq6G",
  "clientId": "player-123",
  "phone": "79990000000",
  "minLevel": null,
  "maxLevel": null,
  "policyContract": "level-game-corridor-v1",
  "gameContext": {
    "revision": "2",
    "organizerClientId": "organizer-9",
    "anchor": {
      "ratingNumeric": 4,
      "scale": "padel-rating-grade-v1",
      "capturedAt": "2026-01-01T10:00:00.000Z"
    },
    "individualRuleState": "RESOLVED"
  }
}
```

Правила wire:

- `policyContract` и `gameContext` обязательны вместе; одно без другого — `400`.
  `gameContext.revision` — непустая server-owned версия exact game/draft.
- Для `CREATE_GAME` `organizerClientId` обязателен. Для исторического `JOIN_GAME`/
  `PROMOTE_GAME_WAITLIST` допускается `null` — это явная unresolved identity, не auth bypass.
  Если `anchor` задан, `organizerClientId` обязателен.
- `anchor` — нормализованный snapshot `{ratingNumeric, scale, capturedAt}`; `source` и
  `organizerClientId` добавляет ЦУП в ответе. Числовой якорь из браузера не принимается.
- `minLevel/maxLevel` — индивидуальное правило игры; `null/null` означает отсутствие
  индивидуального правила, но не отменяет сетевой коридор.
- `individualRuleState` обязателен: `RESOLVED` (нет правила или валидная пара) либо
  `UNRESOLVED` (persisted правило нечитаемо). `UNRESOLVED` передаётся с `null/null`
  placeholders и никогда не трактуется как unrestricted.

D04-ответ (успешный ENFORCE):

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
  "rule": { "minLevel": 3.5, "maxLevel": 4.5 },
  "networkRange": { "organizerLevel": 4, "minLevel": 3.5, "maxLevel": 4.5, "clampedLower": false, "clampedUpper": false },
  "effectiveRange": { "minLevel": 3.5, "maxLevel": 4.5 },
  "networkScope": "ALL_STATIONS",
  "revision": 7,
  "policyRevision": 7,
  "policyContract": "level-game-corridor-v1",
  "gameContextRevision": "2",
  "mode": "ENFORCE",
  "policySource": "SETTINGS",
  "corridorApplied": true,
  "anchor": {
    "organizerClientId": "organizer-9",
    "ratingNumeric": 4,
    "scale": "padel-rating-grade-v1",
    "capturedAt": "2026-01-01T10:00:00.000Z",
    "source": "CUP_CANONICAL"
  },
  "individualRange": null,
  "individualRuleState": "RESOLVED",
  "player": { "level": 4.2, "grade": "C+" },
  "evaluatedAt": "2026-12-02T10:00:00.000Z"
}
```

Семантика полей:

- `clientId` — echo актуального участника, не организатора. Writer сравнивает его со связанным
  actor вместе с `tenantId/activityId/action/requestId/gameContextRevision/policyContract`.
- `anchor` — нормализованный snapshot с `source: "CUP_CANONICAL"`; `null`, если snapshot
  отсутствует или не был получен. Даты и числа не выдумываются.
- `rule` для D04 — **effective range** (пересечение), `individualRange` — исходное
  индивидуальное правило; при `UNRESOLVED` `individualRange: null` не доказывает отсутствие
  правила.
- `policyRevision` — revision авторитетной настройки; `revision` сохранён для совместимости.
  `policySource` у D04 всегда `SETTINGS`.

Режимы:

| Состояние | Ответ D04 |
| --- | --- |
| Свежий trusted `OFF` | `ALLOW/GUARD_DISABLED`, `enforced=false`, `shadow=false`, `corridorApplied=false`, `rule/networkRange=null`; participant/anchor для LEVEL не читаются; `anchor` может быть `null`. |
| Свежий trusted `SHADOW` | тот же расчёт и would-deny, `enforced=false`, `shadow=true`; LEVEL-ошибка наблюдается, но не блокирует команду. |
| `ENFORCE`, участник без canonical уровня | `LEVEL_UNKNOWN/DENY`, `retryable=false`. |
| `ENFORCE`, identity conflict | `LEVEL_IDENTITY_CONFLICT/DENY`, без bypass. |
| `ENFORCE`, нет anchor / `UNRESOLVED` / нет corridor | `SOURCE_UNAVAILABLE/DENY`, `retryable=true`, reason `GAME_ANCHOR_UNRESOLVED` или `GAME_CONTEXT_UNRESOLVED`; новых effects 0. |
| Нет persisted настройки или storage недоступен | HTTP `503` (`GAME_RESTRICTIONS_SETTINGS_UNAVAILABLE` / `GAME_RESTRICTIONS_MODE_UNAVAILABLE`), не `OFF`. |

`CREATE_GAME` с `anchor: null` под `ENFORCE` один раз получает свежий canonical snapshot
организатора и возвращает его в `anchor`. `JOIN_GAME`/`PROMOTE_GAME_WAITLIST` с `anchor: null`
под `ENFORCE` получают `SOURCE_UNAVAILABLE`, без live-перечитывания организатора.

Обязанности writer'а Codex: передавать точный server-owned `gameContext` и immutable `anchor`,
сохранять полученный при CREATE snapshot, уважать `decision` при `enforced=true`, не блокировать
при `shadow=true`, не кэшировать решение как transferable grant и не отменять ранее подтверждённые
участия при изменении сетевой настройки.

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
- **Исторические игры без якоря.** D04 `JOIN_GAME`/`PROMOTE_GAME_WAITLIST` использует только
  сохранённый server-owned snapshot организатора. Если его нет, `ENFORCE` отвечает
  `SOURCE_UNAVAILABLE` / `GAME_ANCHOR_UNRESOLVED` (retryable), а не перечитывает текущий уровень
  организатора и не пропускает запись. Ретроактивных изменений и массового backfill нет: настройка
  не переписывает существующие игры и подтверждённые участия. Отдельная последующая server-owned
  фиксация anchor — только как явная операция, не автоматическая.
