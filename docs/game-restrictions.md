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
  Пустое пересечение — отказ (`RULE_OUTSIDE_CORRIDOR`), а не «разрешено всем».
- Якорь коридора — канонический уровень организатора, который ЦУП читает из своего хранилища
  рейтингов. Числовой якорь от вызывающей стороны не принимается: иначе клиент мог бы сдвинуть
  коридор под себя. Историческая игра без resolvable-якоря получает явный
  `LEVEL_ANCHOR_UNAVAILABLE` (DENY), а не молчаливый обход.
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

- Пока настройка `game_restrictions_settings` отсутствует, GAME guard использует
  `GAME_LEVEL_GUARD_MODE` — это существующее поведение и bootstrap для установок, которые ещё
  не открывали страницу ЦУП.
- После первого сохранения на странице ЦУП сохранённый `mode` становится авторитетным; значение
  окружения больше не переопределяет его. В ответе admin overview это видно как
  `modeSource: "SETTINGS"` (до сохранения — `"ENVIRONMENT"`).
- Если хранилище настроек недоступно, guard не подставляет env-режим:
  - при наличии последнего успешно прочитанного сохранённого режима используется он
    (`SETTINGS_CACHED`); быстрый путь кэшируется на 2 с, а при ошибке чтения последний известный
    режим сохраняется до следующего успешного чтения;
  - если сохранённый режим ещё ни разу не читался, guard отвечает
    `503 GAME_RESTRICTIONS_MODE_UNAVAILABLE` (fail-closed), а не `ALLOW`/`GUARD_DISABLED`.
  Отсутствие документа настроек очищает кэш.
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

### Оценка допуска к игре (writer contract для Codex #66/#69)

`POST /api/internal/game-eligibility/evaluate` — единственная точка применения коридора.

Запрос дополняется идентичностью организатора; числовой якорь не принимается:

```json
{
  "requestId": "join-42",
  "activityId": "game-42",
  "action": "JOIN_GAME",
  "tenantId": "iSkq6G",
  "clientId": "player-123",
  "organizerClientId": "organizer-9",
  "minLevel": null,
  "maxLevel": null
}
```

Ответ (фрагмент новых полей):

```json
{
  "decision": "DENY",
  "code": "OUT_OF_RANGE",
  "rule": null,
  "networkRange": { "organizerLevel": 4, "minLevel": 3.5, "maxLevel": 4.5, "clampedLower": false, "clampedUpper": false },
  "effectiveRange": { "minLevel": 3.5, "maxLevel": 4.5 },
  "networkScope": "ALL_STATIONS",
  "revision": 7
}
```

Новые коды: `LEVEL_ANCHOR_UNAVAILABLE` (нет канонического уровня организатора — DENY,
не retryable), `RULE_OUTSIDE_CORRIDOR` (пересечение пусто — DENY).
Существующие коды и `enforced`/`shadow` не изменились.

Обязанности writer'а Codex: передавать организатора для `CREATE_GAME`/`JOIN_GAME`/
`PROMOTE_GAME_WAITLIST`, уважать `decision` при `enforced=true`, не блокировать при
`shadow=true`, не кэшировать `effectiveRange` дольше ревизии и не отменять ранее подтверждённые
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
- **Доступность Mongo.** Если сохранённая настройка уже читалась, при сбое используется последний
  известный режим (`SETTINGS_CACHED`, TTL 2 с). Если сохранённой настройки ещё нет в кэше, guard
  отвечает `503 GAME_RESTRICTIONS_MODE_UNAVAILABLE`, а не подставляет env-режим: иначе сохранённый
  `ENFORCE` мог бы молча превратиться в `ALLOW`. После подключения writer-а нужно подтвердить эту
  fail-closed границу.
- **Права и аудит.** Изменения прав RBAC и новый публичный internal-контракт требуют
  независимого review; интеграция с реальным ЛК не проверена в этом сеансе.
- **Индексы.** В production runtime только проверяет индексы; оператор применяет их скриптом
  `scripts/game-restrictions-indexes.mjs`. Без этого admin/API отвечают
  `503 GAME_RESTRICTIONS_INDEX_NOT_READY`.
- **Один тенант в MVP.** Настройка хранится одним документом `_id:"settings"` без tenant-ключа,
  как и правила тренировок; `VIVA_TENANT_ID` только возвращается в ответах. Для нескольких
  организаций потребуется ключ `(tenantId)` и миграция.
- **Исторические игры без якоря.** Коридор считается от канонического уровня организатора; если
  для исторической игры его нельзя достоверно определить, `ENFORCE` отвечает
  `LEVEL_ANCHOR_UNAVAILABLE` (DENY), а не пропускает запись. Ретроактивных изменений нет:
  настройка не переписывает существующие игры и подтверждённые участия.
