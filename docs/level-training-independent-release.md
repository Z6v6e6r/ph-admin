# LEVEL · независимый выпуск TRAINING

Статус: **подготовка**, выпуск не разрешён. Основание — решение владельца
ECP #64/7381996131, п. 5: TRAINING выпускается независимо после закрытия T05 и
соответствующей независимой приёмки, не дожидаясь GAME или Web ЛК2. Установка,
SHADOW и ENFORCE фиксируются отдельными решениями; согласование этапности не
является установкой.

## 1. Что проверено в исходниках (aec045e)

- Флаги TRAINING не читают флаги GAME: `TRAINING_RESTRICTIONS_ADMIN_ENABLED`,
  `TRAINING_LEVEL_GUARD_ENABLED`, `TRAINING_LEVEL_GUARD_SHADOW`
  (`src/training-restrictions/training-restrictions.types.ts:236-238`). GAME использует
  отдельный `GAME_LEVEL_GUARD_MODE`.
- Режимы допуска вычисляются независимо (`training-restrictions.service.ts:369-405`):
  - `guard=false, shadow=false` → `GUARD_DISABLED`, без обращения к каталогу;
  - `shadow=true` → решение считается, но `enforced=false` (would-deny);
  - `guard=true, shadow=false` → `enforced=true`.
- Хранилище TRAINING — отдельные коллекции `training_type_catalog`,
  `training_direction_rule`, `training_direction_rule_event`,
  `training_restrictions_meta`; legacy `training_level_rule`/`training_level_rule_event`
  сохраняются read-only. GAME-правила живут в своих коллекциях.
- Общий модуль: `TrainingRestrictionsModule` импортирует `GameRestrictionsModule` и
  регистрирует `GameEligibilityController`. Поэтому «независимость TRAINING» — это
  независимость **флагов и данных**, а не отдельный деплой. При выпуске нужно явно
  подтвердить, что GAME-флаги остаются OFF и GAME-маршрут не получает трафик.

## 2. Предусловия выпуска

1. T05 закрыт независимой приёмкой (серверное разрешение/отказ на границах), #70.
2. Принятый каталог сохранён в целевом ЦУП (см. `level-02-catalog-refresh-runbook.md`,
   раздел 5a) и readback совпал; rules SHA-256 не изменился. Снимок содержит
   `directions` (`directionsReady=true`).
3. Каталог LIVE и не старше `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` (по умолчанию 24 ч)
   на момент SHADOW/ENFORCE; иначе evaluate вернёт `SOURCE_UNAVAILABLE`.
4. Существующие диапазоны сохранены; ни одно направление не получило чужое правило.
   Legacy-правила категорий явно перенесены на направления до ENFORCE.
5. GAME-флаги OFF, GAME-маршрут без нового трафика.

## 3. Этапы (каждый — отдельное решение владельца)

| Этап | Изменение | Что доказывается | Не доказывает |
| --- | --- | --- | --- |
| INSTALL | Код и Mongo-индексы на целевом ЦУП; `ADMIN_ENABLED=true`, guard/shadow OFF | Страница настроек и каталог читаются, допуск выключен (`GUARD_DISABLED`) | Готовность блокировать |
| SHADOW | `GUARD_ENABLED=true`, `SHADOW=true` | Распределение `code` (ELIGIBLE/OUT_OF_RANGE/LEVEL_UNKNOWN/SOURCE_UNAVAILABLE) без блокировки | Корректность ENFORCE |
| ENFORCE | `SHADOW=false` при `GUARD_ENABLED=true` | Фактический deny по правилу на границах | Готовность GAME или ЛК2 |

Перед SHADOW обязателен refresh/импорт каталога: пустой или stale каталог даёт
`SOURCE_UNAVAILABLE` на всех evaluate, и окно не даёт распределения.

## 4. Откат

- SHADOW → INSTALL: `TRAINING_LEVEL_GUARD_SHADOW=false` (или guard=false).
- ENFORCE → SHADOW: `TRAINING_LEVEL_GUARD_SHADOW=true`; правила и журнал не удаляются.
- Полное выключение: `TRAINING_LEVEL_GUARD_ENABLED=false`, `SHADOW=false` → 
  `GUARD_DISABLED`; каталог и правила остаются для повторного включения.
- Каталог не откатывается автоматически: предыдущий снимок сохраняется, восстановление —
  отдельное подтверждённое действие.

## 5. Вне scope

GAME-флаги и GAME-маршрут, Web ЛК2, миграции ЛК2, платежи и брони, запись в Viva,
изменение цены/скидок/прав. B1 не повторяется: каталог берётся из принятого артефакта.
