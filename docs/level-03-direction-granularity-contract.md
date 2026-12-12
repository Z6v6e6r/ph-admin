# LEVEL-03 · Direction-scoped admission contract для Codex #69 / T05

Статус: **кандидат релизного пакета, не установлен**. Документ фиксирует контракт, который
Codex #69 использует в точке T05 и в серверных writer-ах. Он совместим с LEVEL-00 v1.1 (#65)
и расширяет LEVEL-03 с категории на направление. Не разрешает production, merge, deploy,
изменение Viva или включение ENFORCE.

- Репозиторий: `Z6v6e6r/ph-admin`
- База: `e9328d73` (принятая OFF-поставка CUP + GAME bootstrap), рабочая ветка
  `agent/level-direction-final-20261209`
- Шкала: CUP canonical numeric `1…7`, precision 5, `padel-rating-grade-v1`.
- Флаги: `TRAINING_LEVEL_GUARD_ENABLED`, `TRAINING_LEVEL_GUARD_SHADOW` (default OFF).
- Секрет: `TRAINING_ELIGIBILITY_INTEGRATION_TOKEN` (≥ 32 символа, только server-to-server).

## 1. Главное изменение для T05

Guard отвечает на вопрос: **можно ли конкретному игроку начать новую запись на конкретное
направление конкретной категории групповой тренировки Viva**.

Правило хранится по ключу `(tenantId, typeId, directionId)`. `directionId` нельзя
использовать без `typeId`: Viva повторяет один и тот же direction id в разных категориях
(подтверждено сохранённым снимком: `2617` и `6078` в 839 и 840, `4971` в 605 и 1755,
`6975` в 1013 и 1613).

T05 обязан передавать оба server-owned идентификатора:

- `vivaTypeId` — `exercise.type.id` (или `exerciseTypeId`) конкретного занятия;
- `directionId` — `exercise.exerciseDirection.id` (или эквивалентное server-owned поле
  направления) того же занятия.

Нельзя:

- передавать `directionId` из browser body/path/query без server-owned проверки;
- подставлять `typeId` категории по названию;
- использовать `direction.name` как ключ;
- вызывать guard без `directionId` и трактовать ответ как «нет ограничения»;
- применять правило категории, соседнего направления или последнего выбранного направления.

## 2. Endpoint

`POST /api/internal/training-eligibility/evaluate`

```text
Content-Type: application/json
x-cup-training-eligibility-token: <TRAINING_ELIGIBILITY_INTEGRATION_TOKEN>
Cache-Control: no-store
```

Токен только server-to-server. Он не попадает в браузер, Node-RED browser response, логи,
URL или клиентский конфиг.

### 2.1 Request

| Поле | Тип | Обяз. | Смысл |
| --- | --- | --- | --- |
| `targetScope` | literal `DIRECTION` | да для T05 | выбирает wire v2 |
| `vivaTypeId` | integer > 0 | да | `type.id` actual exercise |
| `directionId` | integer > 0 | да с `targetScope: "DIRECTION"` | `exerciseDirection.id` того же exercise |
| `clientId` | string ≤ 120 | один из | Viva client id из verified identity |
| `phone` | string ≤ 40 | один из | телефон; нормализуется внутри ЦУП |
| `requestId` | string ≤ 80 | нет | correlation id попытки; возвращается эхом |

Нужен хотя бы один из `clientId`/`phone`. Присланные браузером `level`, `allowed`,
`playerId`, `tenantId`, `type.name` или `direction.name` не являются authority.

Обезличенный пример T05:

```json
{
  "targetScope": "DIRECTION",
  "vivaTypeId": 605,
  "directionId": 3137,
  "clientId": "client-0000-0000-0000-000000000001",
  "requestId": "lk1-t05-7f3c2a"
}
```

### 2.2 Response 200

Для явного запроса `targetScope: "DIRECTION"` ЦУП возвращает wire
`schemaVersion: 2` и `targetScope: "DIRECTION"` на всех HTTP 200.
Exact consumer LK `f677f663` проверяет `schemaVersion`, `requestId`,
`tenantId`, `typeId` и `directionId`; `targetScope` в ответе — явный echo
режима, consumer его не требует. Запросы без `targetScope` сохраняют формат v1
без поля scope.
Версия документов правил в MongoDB задаётся отдельно и не меняется.
Решение всегда в теле. `decision=DENY` при HTTP 200 — не разрешение.

```json
{
  "schemaVersion": 2,
  "targetScope": "DIRECTION",
  "requestId": "lk1-t05-7f3c2a",
  "tenantId": "iSkq6G",
  "typeId": 605,
  "directionId": 3137,
  "decision": "DENY",
  "code": "OUT_OF_RANGE",
  "retryable": false,
  "enforced": true,
  "shadow": false,
  "rule": { "minLevel": 5, "maxLevel": 7 },
  "player": { "level": 3, "grade": "C" },
  "evaluatedAt": "2026-12-07T09:00:00.000Z"
}
```

| `code` | `decision` | `retryable` | Значение |
| --- | --- | --- | --- |
| `ELIGIBLE` | ALLOW | false | правило есть, уровень внутри включительно |
| `UNRESTRICTED` | ALLOW | false | правило именно этого направления отсутствует |
| `OUT_OF_RANGE` | DENY | false | уровень ниже/выше диапазона |
| `DIRECTION_REQUIRED` | DENY | false | legacy-запрос без scope и `directionId`; категория не подставляется |
| `LEVEL_UNKNOWN` | DENY | false | canonical read успешен, уровня нет |
| `LEVEL_IDENTITY_CONFLICT` | DENY | false | противоречивая идентичность/состояние |
| `SOURCE_UNAVAILABLE` | DENY | true* | правило/уровень/каталог недостоверны |
| `GUARD_DISABLED` | ALLOW | false | OFF; не доказательство допуска |

\* `retryable=true` для сбоя источника/хранилища, включая недоступный, не-LIVE или старый
каталог без направлений. В SHADOW отказ разрешения target (неизвестное/удалённое
направление, personal-категория) отдаётся как HTTP 200 `SOURCE_UNAVAILABLE`,
`retryable=false`, `enforced=false`: наблюдение не должно блокировать запись через non-200.

Инварианты:

- границы включительные: `minLevel <= level <= maxLevel`;
- `UNRESTRICTED` не читает уровень игрока и допустим только после успешного разрешения
  пары `(typeId, directionId)`;
- `GUARD_DISABLED` не читает ни правило, ни уровень;
- `enforced=false` при shadow или OFF; `shadow` отражает флаг;
- `rule` присутствует только когда правило реально прочитано;
- `player=null` для no-rule/disabled/source failure/direction required;
- категория никогда не используется как fallback для правила направления.

## 3. Ошибки транспорта и target

| HTTP | `code` | Когда |
| --- | --- | --- |
| 401 | `TRAINING_ELIGIBILITY_UNAUTHORIZED` | токен отсутствует/неверен |
| 503 | `TRAINING_ELIGIBILITY_TOKEN_NOT_CONFIGURED` | секрет не настроен |
| 400 | `PLAYER_IDENTITY_REQUIRED` | нет `clientId`/`phone` |
| 400 | (class-validator; без машинного `code`) | неверный `targetScope`, отсутствующий `directionId` с `DIRECTION`, невалидный ID или неизвестное поле |
| 400 | `TRAINING_TYPE_NOT_GROUP` | категория PERSONAL/не GROUP |
| 404 | `TRAINING_TYPE_NOT_FOUND` | категории нет в каталоге |
| 404 | `TRAINING_DIRECTION_NOT_FOUND` | направления нет **в этой категории** |
| 409 | `TRAINING_TYPE_DELETED` | категория deleted |
| 409 | `TRAINING_DIRECTION_DELETED` | направление deleted |
| 200 | `DIRECTION_REQUIRED` | legacy-запрос без scope и `directionId` при включённом guard |
| 200 | `SOURCE_UNAVAILABLE` | каталог UNAVAILABLE/не-LIVE/старый; retryable=true |

Для T05: любой non-200, таймаут или невалидный JSON — **fail closed** для новой записи.
`SOURCE_UNAVAILABLE` можно повторить с backoff; `LEVEL_UNKNOWN`, `OUT_OF_RANGE` и
`DIRECTION_REQUIRED` — нет (это не transient). Коды `INVALID_VIVA_TYPE_ID`/
`INVALID_VIVA_DIRECTION_ID` остаются сервисными (admin/direct call); HTTP evaluator с
глобальным `ValidationPipe` отдаёт generic 400 без `code`, поэтому T05 не должен
полагаться на машинный код для невалидного DTO.

## 4. Точка вставки в T05

1. Server-owned auth/tenant/actor и exact exercise.
2. Извлечь **оба** идентификатора из одного server-owned exercise:
   `vivaTypeId = exercise.type.id`, `directionId = exercise.exerciseDirection.id`.
   Если направление отсутствует/не разрешено — не вызывать guard с пустым значением и не
   продолжать необратимое действие; вернуть существующую публичную ошибку target.
3. Existing operation/idempotency lookup. Exact resume/paid finalize/status/reconcile
   продолжают original operation; **не** вызывают новый admission и не создают новый key.
4. Для новой операции: свежий вызов guard с парой `(vivaTypeId, directionId)` и verified
   identity.
5. `decision=DENY && enforced=true` → существующий публичный error mapping, zero new
   effects.
6. `enforced=false` → продолжить, записать наблюдаемое решение.
7. Только после `ALLOW` либо при `enforced=false` после логирования наблюдаемого решения —
   существующий reserve/provider write.

Черновой публичный маппинг (подлежит ACK Codex #69; базовые коды LEVEL-00 v1.1 сохранены):

| `code` | Публичная ошибка writer-а |
| --- | --- |
| `OUT_OF_RANGE` | 409 `LEVEL_NOT_ALLOWED` |
| `DIRECTION_REQUIRED` | 409 `LEVEL_NOT_ALLOWED` (draft; target contract error, отдельный лог) |
| `LEVEL_UNKNOWN` | 409 `PLAYER_LEVEL_REQUIRED` |
| `LEVEL_IDENTITY_CONFLICT` | 409 (отдельный identity conflict code) |
| `SOURCE_UNAVAILABLE` | 503 `PARTICIPATION_LEVEL_UNAVAILABLE` |
| non-200/таймаут/невалидный JSON | fail closed; для enforce — отказ |

`requestId` — correlation, не capability. Binding к actor+exact target+исходной operation
остаётся в existing owner operation. `directionId` — часть exact target; его нельзя
заменить категорией или именем.

## 5. Каталог и storage (что T05 должен знать)

- Каталог ЦУП хранит `directions` внутри категории. Admission использует только `LIVE`
  снимок в пределах `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` (default 24 ч).
- Старый снимок без `directions` остаётся читаемым в админке, но дает
  `SOURCE_UNAVAILABLE` на admission до ручного refresh.
- Правило = `{ tenantId, typeId, directionId, minLevel, maxLevel, revision, schemaVersion:2 }`.
- Legacy-правило категории (`training_level_rule`) не применяется. Если оно есть, его нужно
  явно перенести скриптом `scripts/training-migrate-direction-rules.mjs` на существующие
  направления; новые направления остаются unrestricted.
- Переименование категории/направления не меняет правило. Удаление направления оставляет
  правило видимым, но не переносит его на соседний ID.

## 6. Минимальная матрица T05

| Сценарий | Ожидание |
| --- | --- |
| Два направления одной категории, разные диапазоны | разные решения для одного уровня |
| Направление A restricted, B unrestricted | A `OUT_OF_RANGE`, B `UNRESTRICTED` (B не читает уровень) |
| `directionId` отсутствует | T05 отклоняет до evaluator. DTO запроса `DIRECTION` возвращает HTTP 400 |
| `directionId` из другой категории | ENFORCE — 404; SHADOW — 200 `SOURCE_UNAVAILABLE`, `enforced=false`; запись не создаётся |
| Направление deleted | ENFORCE — 409; SHADOW — 200 `SOURCE_UNAVAILABLE`, `enforced=false` |
| Каталог CACHED/старый | `SOURCE_UNAVAILABLE` fail closed |
| Переименование | правило сохраняется по ID |
| Снятие ограничения | только выбранное направление становится unrestricted |
| Legacy-правило категории | не применяется без явной миграции |
| GAME/турниры | не меняются; отдельные коллекции/флаги |

Матрица предполагает, что T05 передаёт `directionId` всегда. Строка «направление отсутствует»
описывает только защиту evaluator-а; T05 не должен использовать её как разрешение вызвать
guard без направления.

## 7. Открытые вопросы для Codex #69

- Точное имя server-owned поля направления в T05 (`exercise.exerciseDirection.id` или
  эквивалент) и место его извлечения до первого эффекта.
- Публичный error code для `DIRECTION_REQUIRED` (предложение: 409 `LEVEL_NOT_ALLOWED` с
  отдельным логом, не новый пользовательский текст).
- Подтверждение, что T05 не создаёт новый operation/idempotency key при
  `SOURCE_UNAVAILABLE` и продолжает original operation.
- Подтверждение, что ни один T05-путь не вызывает evaluator без `directionId` и не
  кэширует `ALLOW`.

До письменного подтверждения этих пунктов T05 остаётся в SHADOW/OFF, а контракт — кандидатом.
