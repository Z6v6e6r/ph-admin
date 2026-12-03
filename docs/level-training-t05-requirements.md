# LEVEL · T05: точные требования к серверному разрешению/отказу (для Codex)

Дата: 03.12.2026. Основание: ECP #64/7381996131 (TRAINING выпускается независимо после T05),
#70/7382632688 (T05 retained component 23/23; полный T05 BLOCKED на actual managed GROUP ingress).
Документ — требования к writer-стороне ЛК1; CUP-сторона уже реализована и проверена компонентно.

## 1. Контракт CUP (не менять)

`POST /api/internal/training-eligibility/evaluate`, сервер-к-серверу, заголовок
`x-cup-training-eligibility-token` (значение никогда не попадает в браузер).

Запрос: `{ vivaTypeId, directionId?, clientId?, phone?, requestId? }`.
Ответ HTTP 200: `{ schemaVersion, requestId, tenantId, typeId, directionId, decision, code,
retryable, enforced, shadow, rule, player, evaluatedAt }`.

Коды: `ELIGIBLE`, `UNRESTRICTED`, `OUT_OF_RANGE`, `LEVEL_UNKNOWN`,
`LEVEL_IDENTITY_CONFLICT`, `SOURCE_UNAVAILABLE`, `GUARD_DISABLED`.

Негативы CUP: нет токена → 401 `TRAINING_ELIGIBILITY_UNAUTHORIZED`; токен не настроен → 503
`TRAINING_ELIGIBILITY_TOKEN_NOT_CONFIGURED`; неизвестный/удалённый тип → отказ (только при
enforce — HTTP-ошибка, в shadow — DENY без блокировки); пустой/просроченный каталог → 
`SOURCE_UNAVAILABLE` retryable.

## 2. Обязательные требования к writer-путям

1. **Все инициированные из ЛК1 пути**: обычная групповая запись, пробная, по абонементу/benefit,
   составная (Игра+Тренер и аналогичные composite), а также любой legacy/Node-RED ingress,
   создающий тренировочную запись. Для каждого — вызов gate **до первого эффекта**: до создания
   брони, списания, удержания места или покупки.
2. **Authority на сервере.** Writer сам определяет actor и точный exercise/type из своих данных.
   Присланные браузером `typeId`/`clientId`/`phone` не являются authority; они лишь вход для
   резолва, который CUP перепроверяет.
3. **Binding и replay.** Каждый вызов несёт `requestId`; ответ CUP эхо-возвращает его. Повтор с
   тем же `requestId` не создаёт второй эффект. Для одного действия допускается не более одного
   retry, и только при `retryable=true`.
4. **Mapping** (не менять без нового контракта):
   - `ELIGIBLE` → разрешить;
   - `UNRESTRICTED` → разрешить (у активности нет ограничения; это не «нет уровня игрока»);
   - `OUT_OF_RANGE` → 409 `LEVEL_NOT_ALLOWED`;
   - `LEVEL_UNKNOWN` → 409 `PLAYER_LEVEL_REQUIRED`;
   - `LEVEL_IDENTITY_CONFLICT` → отдельная ошибка идентичности (не «нет уровня»);
   - `SOURCE_UNAVAILABLE` → 503 `PARTICIPATION_LEVEL_UNAVAILABLE`, fail closed, retryable;
   - `GUARD_DISABLED` → разрешить (guard выключен, эффекта ограничения нет).
5. **UNKNOWN ≠ NONE.** Недоступность провайдера, неизвестный тип, удалённый тип и устаревший
   каталог никогда не превращаются в «без ограничения» и не создают бронь.
6. **Отказ без побочных эффектов.** При DENY/503: 0 созданных броней, 0 списаний, 0 удержаний,
   0 операций оплаты. Существующие брони и членства не аннулируются.
7. **UI.** Пользователю показывается стабильный код причины (`LEVEL_NOT_ALLOWED`,
   `PLAYER_LEVEL_REQUIRED`, `PARTICIPATION_LEVEL_UNAVAILABLE`), без внутренних деталей.
8. **Запрещено** закрывать T05 только браузерным preflight ЦУП, только Node-RED ALLOW-ответом или
   прямым Viva POST в обход gate.

## 3. Что должно быть предъявлено как доказательство T05

- интегрированный HTTP/flow тест на каждый writer-путь (не unit-мок): inside (на обеих границах,
  включительно) → allow и ровно 1 эффект; below/above → deny и 0 эффектов; без уровня →
  `PLAYER_LEVEL_REQUIRED` и 0 эффектов; отсутствующий тип/каталог → 503 и 0 эффектов;
- физические счётчики эффектов (bookings created / debits / holds) до и после каждой негативной
  пробы;
- replay с тем же `requestId` → один эффект;
- readback членства/брони после allow — без изменений состава;
- для Node-RED: точный граф/функции/wiring и checksums, использованные в прогоне.

## 4. Что остаётся вне T05

Гейт отмены и возврата (T05 — только новое допущение), платежи/списания как таковые, GAME-путь,
Web ЛК2, миграции ЛК2, запись в Viva. SHADOW-режим не блокирует запись и не закрывает T05.
