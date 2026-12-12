# LEVEL-03 · доступный кандидат ЦУП для DIRECTION · 09.12.2026

Статус: **source/build кандидат, OFF**. Не установлен, не включён, production не разрешён.
Этот документ — пакет для Codex #69 и Hermes #70; он не является install/release решением.

## 1. Источник и состав

- Репозиторий: `Z6v6e6r/ph-admin`
- Ветка: `agent/level-direction-final-20261209`
- База: `e9328d73df7e981f71f922c46ef2f6f01a44a29d` — принятая OFF-поставка CUP
  (GAME bootstrap repair сохранён).
- Коммиты поверх базы:
  - `b43b8e3a` — direction-scoped rules и UI;
  - `40e7cc3d` — hardening правил, storage и migration;
  - `fd808b29` — wire `schemaVersion: 2` / `targetScope: "DIRECTION"`;
  - `0e638c94` — точная настройка wire-probe под consumer `f677f663`.
- Exact consumer: LK `f677f66330086b7973c7855e2400b7b12b426ec2`,
  `scripts/nodered_level_group_nodes/eligibility.js`.

Diff от `e9328d73`: 26 файлов, +3959/−460, только training/direction, docs, UI и
migration. Unrelated GAME/frontend/backend файлы не переписывались.

## 2. Контракт

`POST /api/internal/training-eligibility/evaluate`

Точный запрос (значения обезличены):

```json
{"targetScope":"DIRECTION","vivaTypeId":605,"directionId":3107,"clientId":"wire-actor","requestId":"wire-3107"}
```

Фактический ответ этого кандидата (HTTP 200):

```json
{"schemaVersion":2,"targetScope":"DIRECTION","requestId":"wire-3107","tenantId":"wire-fixture","typeId":605,"directionId":3107,"decision":"ALLOW","code":"ELIGIBLE","retryable":false,"enforced":true,"shadow":false,"rule":{"minLevel":2,"maxLevel":4},"player":{"level":3,"grade":"C"},"evaluatedAt":"2026-12-09T09:29:01.576Z"}
```

Свойства контракта:

- `targetScope: "DIRECTION"` — literal; любой другой scope/значение → HTTP 400
  глобальным `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`).
- `directionId` обязателен и положителен для DIRECTION; отсутствие/null/0/
  дробь/строка → HTTP 400 до evaluator.
- Правило читается по `(tenantId, typeId, directionId)`; направление обязано
  принадлежать этому `typeId` и быть не deleted.
- Для DIRECTION ответ всегда v2 и содержит `targetScope`; для запроса без
  `targetScope` — прежний v1 без поля `targetScope`.
- `schemaVersion` документа правила Mongo (2) не совпадает с wire-версией и
  отдельно не менялся.
- Exact consumer `f677f663` проверяет `schemaVersion`, `requestId`, `tenantId`,
  `typeId`, `directionId`; `targetScope` — явный echo режима, consumer его не
  требует.

## 3. Адресная проверка

### 3.1 Exact consumer HTTP → настоящий CUP handler

Команда:

```bash
npx ts-node test/training-direction-wire.test.ts /path/to/lk/f677f663/scripts/nodered_level_group_nodes/eligibility.js
```

Результат (09.12.2026):

```text
CUP v2/DIRECTION ELIGIBLE -> LK 200
CUP v2/DIRECTION OUT_OF_RANGE -> LK 409
CUP v2/DIRECTION UNRESTRICTED -> LK 200
PASS: strict DTO/token, exact target, v1 compatibility, and LK version/scope/echo fencing
```

Проверено: реальный Nest controller + global ValidationPipe + DTO + service +
repository boundary; v2 принимается LK; v1-запрос (без `targetScope`) получает
`schemaVersion: 1`, без `targetScope`, и LK отказывает до эффекта; mismatch
`requestId/tenantId/typeId/directionId` фенсится consumer; невалидные DTO → 400;
чужое направление → 404; неверный токен → 401; правило не читается для
невалидного DTO.

### 3.2 Focused tests

```bash
npx tsc -p tsconfig.build.json --noEmit --incremental false   # exit 0
npm run build                                                  # exit 0
npx ts-node test/training-restrictions.service.test.ts         # pass
npx ts-node test/training-restrictions-controller.test.ts      # pass
npx ts-node test/training-type-catalog.service.test.ts         # pass
npx ts-node test/viva-exercise-directions.test.ts              # pass
node --test test/training-direction-migration-plan.test.mjs test/training-restrictions-index-plan.test.mjs test/training-restrictions-admin-ui.test.mjs
                                                               # 23/23 pass
npx ts-node test/admin-ui-auth-isolation.test.ts               # pass (GAME bootstrap сохранён)

# изолированная Mongo 7.0.24 (127.0.0.1:27018, replicaSet=rs0), не production
TRAINING_RESTRICTIONS_TEST_MONGODB_URI='mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true' \
TRAINING_RESTRICTIONS_TEST_MONGODB_DB='phab_training_ci_1_<32hex>' \
npx ts-node test/training-restrictions.integration.test.ts     # passed
```

Dry-run переноса категорийных правил на той же изолированной Mongo
(синтетический fixture: legacy 605=2–4, 840=6–7, missing 999):

```text
mode=check; summary.types=2; summary.directions=3; skipped=0; blocked=1
605/3107 -> 2..4; 605/3137 -> 2..4; 840/2617 -> 6..7
999 -> CATALOG_TYPE_MISSING
```

Это доказывает, что dry-run учитывает существующие категорийные настройки,
не смешивает одинаковый `directionId` разных категорий и не молча теряет
заблокированное правило. Live-remainder действующей Mongo этим fixture не
подменяется.

### 3.3 Пять проверок этапа

| № | Проверка | Доказательство |
| --- | --- | --- |
| 1 | Два направления одной категории имеют разные диапазоны | wire: 3107 `ELIGIBLE` (2–4), 3137 `OUT_OF_RANGE` (5–7); integration scenario 2 |
| 2 | Сохранение и повторное открытие возвращают те же значения | integration PUT 605/3107=2–4, 605/3137=5–7, повторный overview отдаёт те же min/max |
| 3 | Правила не пересекаются между категориями | integration: type 839 и 840 с одним `directionId=2617` дают разные решения для одного уровня |
| 4 | Существующие категорийные настройки учтены в dry-run | 7 migration-plan тестов; integration сохраняет legacy `training_level_rule` и не применяет его; live-remainder не измерен (см. §4) |
| 5 | `directionsReady` по фактическим данным | integration: LIVE-снимок → true; старый снимок без `directions` → false; admission fail closed |

Storage/UI проверки выполняются integration-тестом на изолированной Mongo
(`phab_training_ci_<n>_<32hex>`), не на production.

## 4. Что не доказано и какой вход нужен

- Live dry-run фактического остатка `training_level_rule` на действующей Mongo:
  нужен read-only URI/доступ владельца CUP или выполнение Codex на целевом
  окружении. Код dry-run готов; на синтетических данных проверен.
- Authenticated browser save/reopen двух направлений: нужен staff-сеанс CUP;
  UI/HTTP-контракт покрыт тестами, но реальный браузерный прогон не выполнялся.
- Установка/включение ENFORCE: отдельное решение владельца; кандидат OFF.
- `origin/main d4ba408e` — отдельная линия, не входит в принятую базу
  `e9328d73`; изменения этой линии в кандидат не переносились.

## 5. Воспроизводимость

```bash
git fetch origin agent/level-direction-final-20261209
git checkout agent/level-direction-final-20261209
npm ci
npx tsc -p tsconfig.build.json --noEmit --incremental false
npm run build
```

Build: `dist/` (backend JS + copied client-sdk). Source package — git-ветка;
build package и SHA-256 публикуются в ECP #68 вместе с этим документом.
