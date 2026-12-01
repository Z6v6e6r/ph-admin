# Публичная покупка резидентства: переход на runtime sale-binding до projector

Статус: design delta для Codex #13 и Hermes #36. Код прямого sale-binding в этом
кандидате **не включён**; документ фиксирует интерфейс, порядок cutover, preflight/STOP
и границы владения. Projector, флаги, backfill и production не затрагивались.

## 1. Почему нельзя включить projector первым

Сейчас публичное наблюдение резидентства (`residency-observation.repository.ts:169-179`)
падает `PUBLIC_PROJECTOR_STATE`, если включён любой projector-флаг, существует checkpoint
или `fence.lastProjectorReconciliationDigest !== null`. Одновременно
`SubscriptionSaleBindingService.confirm` требует `saleReadiness.checkTrusted`, а readiness
возвращает `binding` только при `instanceProjector.status === 'CURRENT'`, то есть при
существующем checkpoint. Получается замкнутый круг:

```
public sale-binding -> readiness -> projector checkpoint
projector checkpoint -> public observation refused -> новые продажи ломаются
```

Поэтому публичная покупка должна перейти на sale-binding, который **не зависит от
checkpoint**, и только после этого можно включать projector для исторического снимка.

## 2. Direct release-program source (контракт)

Новый режим readiness: `SUBSCRIPTIONS_SALE_BINDING_SOURCE = DIRECT_RELEASE_PROGRAM`
(default — текущий `PROJECTOR_CHECKPOINT`; при любом другом значении — fail-closed).

Вход `POST /internal/subscriptions/sale-readiness` не меняется. Выход расширяется
обратно совместимо:

```json
{
  "bindingSource": "DIRECT_RELEASE_PROGRAM",
  "instanceProjector": { "status": "UNAVAILABLE", "checkpointAsOf": null },
  "binding": {
    "mappingId": "...",
    "mappingRevision": 12,
    "subscriptionTypeId": "...",
    "publicationId": "...",
    "policyVersion": 3,
    "policyDigest": "sha256:...",
    "fenceId": "...",
    "fenceRevision": 4,
    "fenceDigest": "sha256:...",
    "releaseProgramId": "...",
    "releaseProgramRevision": 7,
    "releasePhaseId": "...",
    "projectorReconciliationDigest": null
  }
}
```

Правила DIRECT_RELEASE_PROGRAM (все обязательны, иначе blocker и `ready: false`):

1. mapping `VERIFIED`, tenant/scope/product совпадают с запросом, `verifiedAt` свежий.
2. publication — текущая `PUBLISHED` версия политики; `effectiveAt <= now`; не
   `DISABLED_FOR_NEW_OPERATIONS`; `mappingId` совпадает.
3. fence существует, `fence.binding` побитово равен `subscriptionProjectionFenceBinding(mapping, publication)`,
   digest пересчитан; `lastProjectorReconciliationDigest === null` (иначе STOP, см. §3).
4. checkpoint для этого (tenant, product, scope) **отсутствует**. Если появился —
   `SALE_BINDING_SOURCE_AMBIGUOUS`; автоматически переключаться нельзя.
5. ровно один `ACTIVE` release program на `(subscriptionTypeId, stationId)`; в нём
   ровно одна фаза с `providerProductRef === providerProductId`, `mode === 'DAILY_DROP'`,
   `totalQuantity = 100`, `dailyDropQuantity = 10`, `price.amountMinor > 0`.
6. station allowlist публикации и `homeStationId` совпадают.
7. Никаких обращений к Viva сверх существующего read-back, который уже передаёт
   purchase DTO; новых endpoint не вводится.

`POST /internal/subscriptions/sale-bindings/confirm` получает те же поля, но
`expectedProjectorReconciliationDigest` становится `null` для direct source; обязательны
`expectedReleaseProgramId/Revision/PhaseId` и `expectedFence*`. Сервер повторно
разрешает release program и падает `SUBSCRIPTIONS_SALE_BINDING_RELEASE_CONFLICT` при
любом расхождении. Запись экземпляра, операции `PURCHASE`, ledger `PURCHASE_PAID`
и outbox — существующим кодом `applyConfirmedRuntimeSaleBinding`, без изменения формы.

Ownership/API границы:

| Граница | Владелец | Что не меняется |
|---|---|---|
| mapping/publication/fence/release program, readiness, sale-binding confirm | ЦУП (этот репозиторий) | существующие DTO, токены, идемпотентность, Mongo-схемы |
| публичный checkout, котировка, idempotency key, выбор SKU | LK1 / Node-RED (Codex #13) | маршруты CREATE/JOIN, split recovery, возврат оплаты |
| приёмка, immutable evidence, STOP/GO | Hermes #36 | — |
| projector lifecycle, terminal/revocation | этот кандидат ECP #1 | — |

## 3. Cutover: preflight, STOP и порядок

Фаза 0 — read-only preflight (без флагов, без записи):
для каждой из 25 студий проверить §2.1–§2.6, наличие checkpoint (должен отсутствовать),
текущий public observation path (должен быть активен до переключения) и точный
`homeStationId`. Выход: таблица `station / mapping / publication / fence / releaseProgram /
phase / price / checkpoint / verdict`. Любой `NO_GO` блокирует cutover целиком.

STOP-условия (немедленно, без «дожать»):

- появился checkpoint или `lastProjectorReconciliationDigest != null`;
- public observation path уже пишет при включённом projector;
- более одного ACTIVE release program/фазы на станцию;
- publication/fence изменились между preflight и confirm;
- price/phase/product/station не совпали;
- обнаружена конкурирующая внешняя бронь без однозначной связи (см. #2);
- любая попытка применить backfill или включить projector до завершения фазы 3.

Фаза 1 — выпустить код direct source с флагами off; прогнать contract/negative tests.

Фаза 2 — включить `SUBSCRIPTIONS_SALE_BINDING_SOURCE=DIRECT_RELEASE_PROGRAM` на стенде,
перевести публичный checkout на `sale-bindings/confirm` (Codex #13), проверить:
exact replay, lost ACK, duplicate key, tenant/SKU/station mismatch, price mismatch,
отсутствие checkpoint. Реальные платежи не выполнять; только synthetic/staging.

Фаза 3 — убедиться, что публичные покупки больше не проходят через
`residency-observation.repository` public path. Только после этого:

1. включить `SUBSCRIPTIONS_INSTANCE_PROJECTOR_CONTRACTS_ENABLED` (гейт apply);
2. выполнить station-scoped `INITIAL_FULL` snapshot для истории;
3. включить `SUBSCRIPTIONS_INSTANCE_PROJECTOR_READINESS_ENABLED`;
4. перевести readiness обратно на `PROJECTOR_CHECKPOINT` отдельным решением, когда
   checkpoint станет CURRENT; direct source остаётся аварийным путём только по STOP-процедуре.

Откат: выключить direct source и projector-флаги, вернуть checkout на прежний путь.
Уже созданные экземпляры и операции не удаляются; terminal lifecycle применяется
только к подтверждённым возвратам/отзывам.

## 4. Минимальный формат all-studio экспорта

Для preflight и будущего манифеста нужен ровно один санитизированный файл:

```json
{
  "schemaVersion": 1,
  "cutoff": "2026-12-01T09:18:00.000Z",
  "envelope": { "source": "VIVA", "observedAt": "...", "readOnly": true },
  "stations": [{
    "homeStationId": "...",
    "providerClientId": "...",
    "clientSubscriptionId": "...",
    "providerProductId": "4037a3a3-e551-4f9a-a9db-1410e46b8635",
    "mappingId": "...",
    "mappingState": "VERIFIED",
    "publicationId": "...",
    "policyVersion": 3,
    "policyDigest": "sha256:...",
    "releaseProgramId": "...",
    "releasePhaseId": "...",
    "phaseProductRef": "...",
    "phasePriceMinor": 79000,
    "currency": "RUB",
    "state": "ACTIVE|PENDING_ACTIVATION|REFUNDED|REVOKED|...",
    "purchasedAt": "...",
    "activeFrom": "...",
    "activeTo": "..."
  }]
}
```

Обязательны `homeStationId`, `VERIFIED` mapping, phase/product/status, cutoff и envelope.
Без `homeStationId` манифест проектора собрать нельзя (подтверждено dry-run 40 строк).
