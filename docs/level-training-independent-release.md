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
  `training_level_rule`, `training_level_rule_event`,
  `training_restrictions_meta`; GAME-правила живут в своих коллекциях.
- Общий модуль: `TrainingRestrictionsModule` импортирует `GameRestrictionsModule` и
  регистрирует `GameEligibilityController`. Поэтому «независимость TRAINING» — это
  независимость **флагов и данных**, а не отдельный деплой. При выпуске нужно явно
  подтвердить, что GAME-флаги остаются OFF и GAME-маршрут не получает трафик.

## 1a. Своя часть T01 и T04 — что закрывается этим документом

**T01 (каталог типов и устойчивая привязка), закрываемая часть:**

- принятый каталог: SHA-256 `364d9965f31a87098cf442e5ba9d4b99f97bc6af140f456c37e1142ef928d657`,
  22 ID (18 GROUP / 4 PERSONAL), исходный `observedAt` `2026-12-03T11:32:34.800Z`,
  провенанс: `releaseSha d09c7a59`, `clientSha256 fc025c50`, auth `password_grant 200`,
  страницы 10+10+2 и контроль `size=500` (22 строки, все совпали);
- `typeId` — только провайдерский `id`; `directionId` читается отдельным полем и не подменяет тип;
  правила хранятся по `typeId`, поэтому переименование не перепривязывает правило
  (`test/training-restrictions.service.test.ts:304-310`), а удалённый тип получает
  `TRAINING_TYPE_DELETED` и не переиспользуется по имени;
- каналы: ЦУП-страница настроек, `internal/training-eligibility/evaluate`, импортёр каталога —
  все читают один снимок `training_type_catalog`; Viva при этом не читается.
- **Остаётся открытым (не закрывается сам собой):** прямой провайдерский `organizationId`
  не подтверждён (`organization.directProviderIdStatus=UNVERIFIED`); сопоставление идёт по
  `tenantId iSkq6G` и кабинету «СТРУНА 66». Это отдельный серверный binding, а не T04/T05.

**T04 (новый тип без ограничения — NONE):**

- тип, успешно разрешённый в каталоге, но без правила, даёт `UNRESTRICTED`/`ALLOW`
  (`training-restrictions.service.ts:460-470`, тест `...service.test.ts:163`), в том числе
  при отсутствии уровня игрока;
- недоступность провайдера/каталога — `SOURCE_UNAVAILABLE` (не ALLOW, не «нет правила»),
  неизвестный/удалённый тип — отказ (в enforce — HTTP-ошибка); проверено тестами
  (`...service.test.ts:200,246,259`);
- негативы «переименование», «удаление», «outage» входят в T04 и покрыты тестами;
  позитивный контроль «новый тип + отсутствие правила» — тоже.

Обе части закрыты **компонентно** на исходниках кандидата; перенос на фактический target
подтверждается только матрицей `level-training-acceptance-matrix.md` (M2, M3, M11, M12).

## 2. Предусловия выпуска

1. T05 закрыт независимой приёмкой (серверное разрешение/отказ на границах), #70.
2. Принятый каталог сохранён в целевом ЦУП (см. `level-02-catalog-refresh-runbook.md`,
   раздел 5a) и readback совпал; rules SHA-256 не изменился.
3. Каталог LIVE и не старше `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` (по умолчанию 24 ч)
   на момент SHADOW/ENFORCE; иначе evaluate вернёт `SOURCE_UNAVAILABLE`.
4. Существующие диапазоны сохранены; ни один тип не получил чужое правило.
5. GAME-флаги OFF, GAME-маршрут без нового трафика.

## 3. Этапы (каждый — отдельное решение владельца)

| Этап | Изменение | Что доказывается | Не доказывает |
| --- | --- | --- | --- |
| INSTALL | Код и Mongo-индексы на целевом ЦУП; `ADMIN_ENABLED=true`, guard/shadow OFF | Страница настроек и каталог читаются, допуск выключен (`GUARD_DISABLED`) | Готовность блокировать |
| SHADOW | `GUARD_ENABLED=true`, `SHADOW=true` | Распределение `code` (ELIGIBLE/OUT_OF_RANGE/LEVEL_UNKNOWN/SOURCE_UNAVAILABLE) без блокировки | Корректность ENFORCE |
| ENFORCE | `SHADOW=false` при `GUARD_ENABLED=true` | Фактический deny по правилу на границах | Готовность GAME или ЛК2 |

Перед SHADOW обязателен refresh/импорт каталога: пустой или stale каталог даёт
`SOURCE_UNAVAILABLE` на всех evaluate, и окно не даёт распределения.

Точные флаги по этапам (значения — единственное изменение конфигурации):

| Этап | `TRAINING_RESTRICTIONS_ADMIN_ENABLED` | `TRAINING_LEVEL_GUARD_ENABLED` | `TRAINING_LEVEL_GUARD_SHADOW` | Ожидаемый код evaluate |
| --- | --- | --- | --- | --- |
| INSTALL | `true` | `false` | `false` | `GUARD_DISABLED` |
| SHADOW | `true` | `true` | `true` | ELIGIBLE/OUT_OF_RANGE/LEVEL_UNKNOWN/SOURCE_UNAVAILABLE, `enforced=false` |
| ENFORCE | `true` | `true` | `false` | те же коды, `enforced=true`, отказ на writer |

Всё остальное (GAME-флаги, каталог, правила) на этапах не меняется. Установка кандидата —
`install-request.md` пакета `ff76895` (PR #221), импорт каталога — `catalog-preservation-package.md`.

## 4. Откат

- SHADOW → INSTALL: `TRAINING_LEVEL_GUARD_SHADOW=false` (или guard=false).
- ENFORCE → SHADOW: `TRAINING_LEVEL_GUARD_SHADOW=true`; правила и журнал не удаляются.
- Полное выключение: `TRAINING_LEVEL_GUARD_ENABLED=false`, `SHADOW=false` → 
  `GUARD_DISABLED`; каталог и правила остаются для повторного включения.
- Каталог не откатывается автоматически: предыдущий снимок сохраняется, восстановление —
  отдельное подтверждённое действие.

## 4a. Передача

- Требования T05 для writer-стороны ЛК1: `level-training-t05-requirements.md` (Codex #69).
- Минимальная матрица независимой приёмки: `level-training-acceptance-matrix.md` (Hermes #70).
- Пакет-кандидат, preflight и rollback: PR #221, кандидат `ff768957621c`, tarball
  `ph-admin-ff768957621c-202612031636.tar.gz` (SHA-256 `c95b0ea2…88bb`).

## 5. Вне scope

GAME-флаги и GAME-маршрут, Web ЛК2, миграции ЛК2, платежи и брони, запись в Viva,
изменение цены/скидок/прав. B1 не повторяется: каталог берётся из принятого артефакта.
