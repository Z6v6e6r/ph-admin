# Durable terminal lifecycle для выданного резидентства

Статус: локальный кандидат ECP #1 на пине ЦУП `27f71a1c`, projector **не включён**,
production не изменялся, backfill и платежи не выполнялись. Документ фиксирует контракт
перехода уже выданного права в терминальное состояние; он не является разрешением на apply.

## 1. Проблема

Проектор `SubscriptionProviderInstanceProjectorService` — одноразовый импорт полного
снимка Viva. После apply у экземпляра есть только один последующий переход:
`PENDING_ACTIVATION -> ACTIVE` (activation service). Переходов в `REFUNDED/REVOKED`
у выданного права нет. Возврат/отзыв, случившийся после проекции, не меняет сохранённый
экземпляр, а повторная проекция со снимком другого состояния падает
`SUBSCRIPTIONS_INSTANCE_PROJECTOR_IMMUTABLE_CONFLICT`. Это и есть
`PROJECTOR_NO_REVOCATION_PATH`.

## 2. Контракт перехода

Вход CLI — строгий JSON (`schemaVersion: 1`), без свободных полей:

| Поле | Правило |
|---|---|
| `tenantId`, `subscriptionInstanceId` | точное совпадение с сохранённым экземпляром |
| `expectedRevision`, `expectedState` | CAS-ожидание; несовпадение — конфликт, записи нет |
| `reason` | `PROVIDER_REFUND` или `PROVIDER_REVOCATION` |
| `providerProductId`, `providerClientId`, `clientSubscriptionId` | tenant/account/SKU binding; чужое — `IDENTITY_MISMATCH` |
| `settlement` | только для refund: `providerTransactionId`, `providerRefundId`, `amountMinor`, `RUB`, `settledAt`, `kind: FULL` |
| `providerTerminationId` | только для revocation; для refund обязан быть `null` |
| `evidenceRef` | `provider_settlement_evidence:sha256:…` для refund, `provider_termination_evidence:sha256:…` для revocation |
| `idempotencyKey`, `correlationId`, `actorId` | стабильные; ключ 8–200 символов без пробелов |

Сумма refund обязана точно равняться `purchasePrice.amountMinor`. Частичный возврат
не терминализирует право: `SUBSCRIPTIONS_INSTANCE_TERMINAL_SETTLEMENT_NOT_FULL`.
Это сознательная граница: правило частичного возврата не выводится из провайдерского
статуса и требует отдельного решения владельца.

## 3. Монотонная state machine

| Исходное состояние | Refund | Revocation |
|---|---|---|
| `PENDING_ACTIVATION` | `REFUNDED_PRE_ACTIVATION` | `CANCELLED_PRE_ACTIVATION` |
| `ACTIVE` | `REFUNDED` | `REVOKED` |
| `FROZEN` | `REFUNDED` | `REVOKED` |
| `EXPIRED / CANCELLED` | конфликт | конфликт |
| `REFUNDED / REVOKED / *_PRE_ACTIVATION` | `ALREADY_TERMINAL` либо exact replay | `ALREADY_TERMINAL` либо exact replay |

Инварианты:

- `activeFrom/activeTo` у активированного права сохраняются как история; `frozenUntil`
  очищается. Для pre-activation оба поля обязаны остаться `null`.
- `revision` увеличивается ровно на 1 в той же Mongo-транзакции, что и вставка
  `subscription_operations`, `subscription_usage_ledger`, `subscription_outbox`.
- Audit не удаляется и не перезаписывается: операция `REFUND` (refund) или
  `ADMIN_ADJUSTMENT` (revocation), ledger `PURCHASE_REFUNDED` / `INSTANCE_REVOKED`,
  settlement-поля только в immutable операции.
- Повторная активация невозможна: `activateRuntimeInstance` принимает только
  `PENDING_ACTIVATION`; терминальное состояние даёт `SUBSCRIPTION_ACTIVATION_CAS_CONFLICT`.
- `check` ничего не пишет; `apply` требует `APPLY_CONFIRMED_INSTANCE_TERMINAL_TRANSITION`
  и отдельного флага `SUBSCRIPTIONS_INSTANCE_TERMINAL_CONTRACTS_ENABLED`.

## 4. Idempotency, restart и порядок событий

- `operationId` детерминирован: `tenantId + subscriptionInstanceId + SHA-256(idempotencyKey)`.
- Повтор после потери ACK/рестарта находит операцию по `operationId`, сверяет
  `requestHash` и состояние экземпляра и возвращает `EXACT_REPLAY` без записи.
- Другой ключ на уже терминальном экземпляре отклоняется: второй refund не применяется.
- Refund до активации переводит право в pre-activation terminal; последующая активация
  отклоняется CAS.
- Refund до появления экземпляра не создаёт право: CLI вернёт
  `SUBSCRIPTIONS_INSTANCE_TERMINAL_INSTANCE_NOT_FOUND`. Такой случай закрывается
  снимком, в котором строка уже `REFUNDED`, либо ручной сверкой.
- Событие считается авторитетным только при полном settlement evidence; статус
  подписки сам по себе недостаточен.

## 5. Границы и незакрытые контракты

1. **Reconciliation после терминализации.** Проектор сравнивает `purchaseAndState`
   целиком. Если Viva после возврата очищает `activeFrom/activeTo`, снимок не совпадёт
   с сохранённой историей. Нужно решение: либо Viva сохраняет диапазон, либо
   reconciliation должен исключать lifecycle-поля из immutable-сравнения. Это delta
   для Codex #13; в текущем кандидате projector не менялся.
2. **Частичный возврат** не поддержан (см. §2).
3. **Терминализация уже `EXPIRED/CANCELLED`** требует ручного review.
4. **Checkpoint/watermark** не добавлялись: проектор остаётся одноразовым импортом.
5. **Apply на реальном контуре** не выполнялся; все проверки — локальная Mongo replica set
   и синтетические данные.

## 6. Проверки

```bash
SUBSCRIPTIONS_INSTANCE_TERMINAL_MONGODB_TEST_URI='mongodb://127.0.0.1:27018/?replicaSet=rs0' \
  npx ts-node test/subscriptions-instance-terminal.test.ts
SUBSCRIPTIONS_INSTANCE_PROJECTOR_MONGODB_TEST_URI='mongodb://127.0.0.1:27018/?replicaSet=rs0' \
  npx ts-node test/subscriptions-provider-instance-projector.test.ts
npx tsc -p tsconfig.build.json --noEmit --incremental false
```

Покрыто: active->refunded, pending->refunded-pre-activation, frozen->revoked, exact replay,
duplicate key, restart replay, stale revision, partial settlement, foreign tenant/SKU/account,
refund before activation, no reactivation after terminal, отсутствие повторной записи
operation/ledger/outbox.

## 7. Эксплуатация

```bash
SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT=/absolute/private/command.json \
  npx ts-node scripts/managed-subscriptions-instance-terminal.ts --check
# после независимой сверки evidence и отдельного разрешения:
SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT=/absolute/private/command.json \
  npx ts-node scripts/managed-subscriptions-instance-terminal.ts --apply
```

CLI требует абсолютный приватный файл (0600, владелец — текущий uid), точный tenant,
actor, evidence-ref, expected DB и target fingerprint; auto-create indexes запрещён.
