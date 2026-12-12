# LEVEL-03 · Контракт API допуска по уровню для Codex (#66/#69)

> **Direction-level update 2026-12-07.** Ниже сохранён исторический контракт уровня
> категории. Он заменён контрактом
> [`level-03-direction-granularity-contract.md`](./level-03-direction-granularity-contract.md):
> правило хранится по `(tenantId, typeId, directionId)`, а `directionId` обязателен для
> enforcement. Фразы «правило на тип» и «directionId — необязательный контекст» ниже
> устарели и не должны использоваться в T05.

Статус: **кандидат PR #184, не установлен**. Документ фиксирует точный контракт, который
Codex использует в серверных точках записи. Он совместим с LEVEL-00 v1.1 (#65) и не
разрешает production, merge, деплой или изменение Viva.

- Репозиторий: `Z6v6e6r/ph-admin`
- Ветка: `agent/level-03-training-restrictions`
- Исходный кандидат: `72ce6930` (PR #184, 9/9 CI PASS); итоговый head с bounded
  исправлениями F1/C06 и F3/C08 — в PR #184 (точный SHA в handoff ECP #68).
- Шкала: CUP canonical numeric `1…7`, precision 5, `padel-rating-grade-v1`.
- Флаги: `TRAINING_LEVEL_GUARD_ENABLED`, `TRAINING_LEVEL_GUARD_SHADOW` (default OFF).
- Секрет: `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` (≥ 32 символа, только server-to-server).

## 1. Назначение и граница

Guard отвечает на один вопрос: **можно ли конкретному игроку начать новую запись на
конкретный тип групповой тренировки Viva**. Он не является финансовым writer-ом, не
создаёт бронь, не резервирует место, не списывает право и не заменяет существующие
owner/admission/recovery контуры.

Правило хранится по `(tenantId, type.id, direction.id)` Viva. Имя типа, имя направления и
станция не являются ключом. `directionId` нельзя использовать без `typeId`: провайдер
повторяет direction id в разных категориях.
Новое направление без правила — unrestricted **только после успешного разрешения пары
(type, direction)**. Неизвестный/удалённый тип или направление, недоступный/старый каталог
или сбой хранилища — fail closed. Категория не подставляется вместо направления.

## 2. Внутренний endpoint

`POST /api/internal/training-eligibility/evaluate`

Заголовки:

```text
Content-Type: application/json
x-cup-training-eligibility-token: <TRAINING_ELIGIBILITY_INTEGRATION_TOKEN>
Cache-Control: no-store
```

Токен передаётся только с сервера на сервер. Он не попадает в браузер, Node-RED browser
response, логи, URL или клиентский конфиг. В CORS allowlist заголовок добавлен как
`X-Cup-Training-Eligibility-Token`; это не делает endpoint браузерным.

### 2.1 Request

| Поле | Тип | Обяз. | Смысл |
| --- | --- | --- | --- |
| `vivaTypeId` | integer > 0 | да | `type.id` actual exercise из server-owned проверки |
| `directionId` | integer > 0 | да для enforcement | `exerciseDirection.id` того же exercise; без него `DIRECTION_REQUIRED` |
| `clientId` | string ≤ 120 | один из | Viva client id; должен быть получен из verified identity |
| `phone` | string ≤ 40 | один из | телефон; нормализуется внутри ЦУП |
| `requestId` | string ≤ 80 | нет | correlation id попытки; возвращается эхом, не является capability |

Нужен хотя бы один из `clientId`/`phone`. Присланные браузером `level`, `allowed`,
`playerId`, `tenantId` или `type.name` не являются authority и не принимаются.

Обезличенный пример:

```json
{
  "vivaTypeId": 605,
  "directionId": 3686,
  "clientId": "client-0000-0000-0000-000000000001",
  "requestId": "lk1-booking-7f3c2a"
}
```

### 2.2 Response 200

Решение всегда в теле. `decision=DENY` при HTTP 200 — не разрешение.

```json
{
  "schemaVersion": 1,
  "requestId": "lk1-booking-7f3c2a",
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

| `code` | `decision` | `retryable` | Значение |
| --- | --- | --- | --- |
| `ELIGIBLE` | ALLOW | false | правило есть, уровень внутри включительно |
| `UNRESTRICTED` | ALLOW | false | правило успешно прочитано и отсутствует |
| `OUT_OF_RANGE` | DENY | false | уровень ниже/выше диапазона |
| `LEVEL_UNKNOWN` | DENY | false | canonical read успешен, уровня нет |
| `LEVEL_IDENTITY_CONFLICT` | DENY | false | противоречивая идентичность/состояние |
| `SOURCE_UNAVAILABLE` | DENY | true* | правило/уровень/каталог недостоверны |
| `GUARD_DISABLED` | ALLOW | false | OFF; не доказательство допуска |

\* `retryable=true` для сбоя источника/хранилища, включая недоступный или не-LIVE каталог.
В SHADOW отказ разрешения target (неизвестный/deleted/PERSONAL тип) отдаётся как HTTP 200
`SOURCE_UNAVAILABLE`, `retryable=false`, `enforced=false`, `shadow=true`: наблюдение не
должно блокировать запись через non-200. Сбой или не-LIVE источник в SHADOW сохраняет
`retryable=true`. В ENFORCE target-ошибки остаются `404/400/409`, недоступный источник —
`200 SOURCE_UNAVAILABLE`.

Инварианты:

- границы включительные: `minLevel <= level <= maxLevel`;
- `UNRESTRICTED` не читает уровень игрока;
- `GUARD_DISABLED` не читает ни правило, ни уровень;
- `enforced=false` при shadow или OFF; `shadow` отражает флаг;
- `rule` присутствует только когда правило реально прочитано;
- `player=null` для no-rule/disabled/source failure.

### 2.3 Ошибки транспорта и target

| HTTP | `code` | Когда |
| --- | --- | --- |
| 401 | `TRAINING_ELIGIBILITY_UNAUTHORIZED` | токен отсутствует/неверен |
| 503 | `TRAINING_ELIGIBILITY_TOKEN_NOT_CONFIGURED` | секрет не настроен |
| 400 | `PLAYER_IDENTITY_REQUIRED` | нет `clientId`/`phone` |
| 400 | (class-validator; без машинного `code`) | typeId/directionId не positive integer |
| 400 | `TRAINING_TYPE_NOT_GROUP` | тип PERSONAL/не GROUP |
| 404 | `TRAINING_TYPE_NOT_FOUND` | типа нет в актуальном/сохранённом каталоге |
| 409 | `TRAINING_TYPE_DELETED` | тип помечен deleted |
| 200 | `SOURCE_UNAVAILABLE` | каталог UNAVAILABLE/не-LIVE; retryable=true |
| 200 | `SOURCE_UNAVAILABLE` | SHADOW: target отклонён; retryable=false, enforced=false |

Для Codex: любой non-200, таймаут или невалидный JSON — **fail closed** для новой записи.
`SOURCE_UNAVAILABLE` можно повторить с backoff; `LEVEL_UNKNOWN` и `OUT_OF_RANGE` — нет.

## 3. Флаги и режимы

| Режим | `TRAINING_LEVEL_GUARD_ENABLED` | `TRAINING_LEVEL_GUARD_SHADOW` | Поведение |
| --- | --- | --- | --- |
| OFF | false | false | `GUARD_DISABLED`, `enforced=false`, ALLOW |
| SHADOW | false | true | считается решение, `enforced=false`, запись продолжается |
| ENFORCE | true | false | `DENY` блокирует новую запись |
| ENFORCE+shadow | true | true | считается решение, `enforced=false` (наблюдение) |

В SHADOW отказ разрешения target (404/400/409) возвращается как 200
`SOURCE_UNAVAILABLE` с `enforced=false` и `retryable=false`; `decision=DENY` остаётся
вычисленным решением, но не блокирует. Недоступный или не-LIVE каталог в любом режиме
даёт `SOURCE_UNAVAILABLE` retryable. В ENFORCE target-ошибки сохраняют 4xx/200-семантику §2.3.

Codex обязан логировать `code`, `enforced`, `shadow`, `requestId` и exact target. Нельзя
превращать `enforced=false` в отказ и нельзя превращать `DENY` при HTTP 200 в allow.

## 4. Точка вставки у writer-а

Guard вызывается **до первого необратимого эффекта** новой операции: до SEAT_RESERVED,
entitlement reserve, создания exercise/booking, покупки права, debit/transaction.

Минимальная последовательность для #66/#69:

1. Server-owned auth/tenant/actor и exact exercise/type.
2. Existing operation/idempotency lookup. Exact resume/paid finalize/status/reconcile
   продолжают original operation; **не** вызывают новый admission и не создают новый key.
3. Для новой операции: свежий вызов guard с server-resolved `vivaTypeId` и verified
   identity.
4. `decision=DENY && enforced=true` → существующий публичный error mapping, zero new
   effects.
5. `enforced=false` → продолжить, записать наблюдаемое решение.
6. Только после ALLOW — существующий reserve/provider write.

Публичный маппинг, согласованный в LEVEL-00 v1.1:

| `code` | Публичная ошибка writer-а |
| --- | --- |
| `OUT_OF_RANGE` | 409 `LEVEL_NOT_ALLOWED` |
| `LEVEL_UNKNOWN` | 409 `PLAYER_LEVEL_REQUIRED` |
| `LEVEL_IDENTITY_CONFLICT` | 409 (отдельный identity conflict code) |
| `SOURCE_UNAVAILABLE` | 503 `PARTICIPATION_LEVEL_UNAVAILABLE` |
| non-200/таймаут/невалидный JSON | fail closed; для enforce — отказ |

`requestId` — correlation, не capability. Binding к actor+exact target+исходной operation
остаётся в existing owner operation. Отдельный global ledger, distributed transaction или
обязательный `sourceRevision` не являются prerequisite.

## 5. Правила, каталог и storage

- Коллекции: `training_direction_rule`, `training_direction_rule_event`,
  `training_type_catalog`, `training_restrictions_meta`; legacy `training_level_rule` и
  `training_level_rule_event` сохраняются read-only для истории/миграции.
- Уникальные индексы: `training_direction_rule_key_uq`
  (`{tenantId:1,typeId:1,directionId:1}`), `training_direction_rule_event_idem_uq`,
  `training_type_catalog_tenant_uq`; журнал также `training_direction_rule_event_time_id`,
  `training_direction_rule_event_key_time_id`.
- Изменение правила — транзакция: CAS по `expectedRevision`, событие, upsert/delete,
  инкремент ревизии. Конкурентный writer получает 409.
- `idempotencyKey` уникален; повтор возвращает `replayed=true` без второго события.
- Rule = `{ tenantId, typeId, directionId, minLevel, maxLevel, revision, schemaVersion:2, updatedAt, updatedBy, lastEventId }`.
  Персональные данные и телефоны не хранятся.
- `LIVE` — сохранённый успешный ответ после кнопки «Обновить» в пределах срока свежести.
  `CACHED` — снимок после сбоя обновления или за пределами срока свежести. При `UNAVAILABLE`
  нет пригодных данных каталога и изменение правила отклоняется. Правила по сохранённым ID видны при CACHED.
- Admission использует **только LIVE**: CACHED (даже свежий) и UNAVAILABLE дают
  `SOURCE_UNAVAILABLE` (retryable) и никогда не выводят отсутствие правила. Дополнительно
  возраст LIVE-наблюдения (`TRAINING_TYPE_CATALOG_MAX_STALENESS_MS`, default 86400000;
  самый старый из `observedAt`/`fetchedAt`, неизвестный/будущий возраст) ограничен.
  Админский просмотр и admin write сохраняют CACHED-fallback; это display/ops путь, не admission.
- Каталог читается существующим `VivaAdminService.listExerciseTypes()` — только
  `GET /api/v1/exercises/types?page=N&size=500`, страницы до `last`/полного
  `totalElements`; Viva не изменяется. Неполный, пустой или некорректный ответ даёт
  `VIVA_CATALOG_INCOMPLETE`/`VIVA_CATALOG_INVALID`/`VIVA_CATALOG_EMPTY` и никогда не `LIVE`.
  Транспорт дополнительно отказывает на редиректе (`VIVA_CATALOG_REDIRECT`) и при
  недоступной авторизации (`VIVA_CATALOG_AUTH_UNAVAILABLE`). Кнопка «Обновить» использует
  действующий токен, а при его отсутствии — штатный password grant ЦУП; это единственная
  ручная операция, которой разрешён token POST. Admission и пассивное чтение используют Mongo
  без вызовов Viva.
- Тип без правила = unrestricted только если тип найден в каталоге, не deleted и GROUP.
- Переименование типа не меняет правило (ключ typeId). Удалённый тип не переносит правило
  на другой ID; правило остаётся видимым в админке как orphan.

## 6. Административный API (для UI и оператора)

Base: `/api/admin/training-restrictions`, staff auth + RBAC.

| Метод | Путь | Право | Ответ |
| --- | --- | --- | --- |
| GET | `/` | `training-restrictions:read` | overview: scale, flags, catalog, types, rules |
| GET | `/events?typeId=&directionId=&limit=&before=` | read | журнал, новые сверху, `nextBefore` |
| PUT | `/:typeId/directions/:directionId` | `training-restrictions:write` | `{changed,replayed,revision,typeId,directionId,rule,event}` |
| DELETE | `/:typeId/directions/:directionId` | write | то же, `rule=null` |
| POST | `/catalog/refresh` | write | 200 overview после GET-only чтения Viva и направлений |

Обезличенный PUT:

```json
{
  "minLevel": 2,
  "maxLevel": 4,
  "expectedRevision": 3,
  "idempotencyKey": "00000000-0000-4000-8000-000000000001",
  "reason": "Ограничение D+..B по решению тренерского совета"
}
```

Обезличенный DELETE:

```json
{
  "expectedRevision": 4,
  "idempotencyKey": "00000000-0000-4000-8000-000000000002",
  "reason": "Снятие ограничения после согласования"
}
```

Ошибки admin: 400 (class-validator; `INVALID_TRAINING_LEVEL`, `INVALID_TRAINING_RANGE`,
`REASON_REQUIRED`, `INVALID_REVISION`, `INVALID_IDEMPOTENCY_KEY`, `INVALID_VIVA_TYPE_ID`,
`INVALID_CURSOR`), 404 `TRAINING_TYPE_NOT_FOUND`/`TRAINING_RESTRICTION_NOT_FOUND`,
409 `TRAINING_TYPE_DELETED`/`TRAINING_RULE_REVISION_CONFLICT`/`IDEMPOTENCY_KEY_REUSED`,
503 `TRAINING_TYPE_CATALOG_UNAVAILABLE`/`TRAINING_RESTRICTIONS_STORE_UNAVAILABLE`.
Тело 409 revision conflict содержит `currentRevision`.

## 7. Обезличенные примеры решений

ELIGIBLE:

```json
{"schemaVersion":1,"requestId":"req-1","tenantId":"iSkq6G","typeId":605,"directionId":3686,
 "decision":"ALLOW","code":"ELIGIBLE","retryable":false,"enforced":true,"shadow":false,
 "rule":{"minLevel":2,"maxLevel":4},"player":{"level":3,"grade":"C"},
 "evaluatedAt":"2026-12-02T07:00:00.000Z"}
```

UNRESTRICTED (no rule, player level not read):

```json
{"schemaVersion":1,"requestId":"req-2","tenantId":"iSkq6G","typeId":847,"directionId":null,
 "decision":"ALLOW","code":"UNRESTRICTED","retryable":false,"enforced":true,"shadow":false,
 "rule":null,"player":null,"evaluatedAt":"2026-12-02T07:00:01.000Z"}
```

LEVEL_UNKNOWN:

```json
{"schemaVersion":1,"requestId":"req-3","tenantId":"iSkq6G","typeId":605,"directionId":null,
 "decision":"DENY","code":"LEVEL_UNKNOWN","retryable":false,"enforced":true,"shadow":false,
 "rule":{"minLevel":2,"maxLevel":4},"player":null,"evaluatedAt":"2026-12-02T07:00:02.000Z"}
```

SOURCE_UNAVAILABLE (catalog or store down; retryable):

```json
{"schemaVersion":1,"requestId":"req-4","tenantId":"iSkq6G","typeId":605,"directionId":null,
 "decision":"DENY","code":"SOURCE_UNAVAILABLE","retryable":true,"enforced":true,"shadow":false,
 "rule":null,"player":null,"evaluatedAt":"2026-12-02T07:00:03.000Z"}
```

SHADOW (would deny, not enforced):

```json
{"schemaVersion":1,"requestId":"req-5","tenantId":"iSkq6G","typeId":605,"directionId":null,
 "decision":"DENY","code":"OUT_OF_RANGE","retryable":false,"enforced":false,"shadow":true,
 "rule":{"minLevel":2,"maxLevel":4},"player":{"level":1,"grade":"D"},
 "evaluatedAt":"2026-12-02T07:00:04.000Z"}
```

## 8. Чек-лист Codex #66/#69

- [ ] Использовать endpoint/header/DTO/коды из этого документа; не создавать второй evaluator.
- [ ] Вызывать guard после server-owned auth/target и до первого эффекта.
- [ ] Передавать `directionId` из того же server-owned exercise, что и `vivaTypeId`;
      не подставлять категорию и не вызывать evaluator без направления.
- [ ] Не принимать level/type/direction/identity из browser body как authority.
- [ ] Сохранить original operation для replay/paid finalize/status/reconcile; не создавать
      новый key из-за level outage.
- [ ] Реализовать публичный error mapping из §4 без изменения цен/скидок/прав/резидентства.
- [ ] Логировать code/enforced/shadow/requestId без токена и персональных данных.
- [ ] Покрыть negative/compatibility/recovery тестами: deny → zero new effects; shadow →
      запись продолжается (включая target rejection и stale snapshot — оба HTTP 200,
      enforced=false); source outage → fail closed; paid/confirmed → не отменяется.
- [ ] Не включать ENFORCE в production этим PR; флаги остаются OFF.

## 9. Что не входит

- Прямые записи в Viva из кабинета/приложения/админки Viva — внешний канал, вне scope
  (LEVEL-D01); это не обещание enforcement.
- Изменение турнирной `accessLevels` логики, цен, платежей, возвратов, residency.
- Новый платёжный/бронирующий/ledger framework.
- Production-операции, миграция live-данных, изменение Viva, merge/deploy.

## 10. Проверки кандидата

```sh
npx ts-node test/training-type-catalog.service.test.ts
npx ts-node test/training-restrictions.service.test.ts
node --test test/training-restrictions-admin-ui.test.mjs
npx ts-node test/training-restrictions.integration.test.ts  # real Mongo + Nest HTTP integration
npx tsc -p tsconfig.build.json --noEmit --incremental false
```

Интеграционный тест поднимает реальный Nest HTTP app, реальный Mongo replica set,
подменяет только Viva и canonical level reader, и проверяет: live/cached/unavailable
каталог, запись правила, индексы, ревизию, идемпотентность, снятие диапазона,
переименование, новый тип, границы, shadow/OFF, 401/404/409/503 и отдачу admin UI script.
Целевые контроли F1/C06 и F3/C08: CACHED (свежий и stale) → `SOURCE_UNAVAILABLE` на HTTP
evaluate; LIVE positive → `ELIGIBLE`/`UNRESTRICTED`; SHADOW + deleted target → HTTP 200,
`enforced=false, retryable=false`; SHADOW + не-LIVE источник → `retryable=true`;
ENFORCE + deleted target → 409; битое сохранённое правило → `SOURCE_UNAVAILABLE`.
