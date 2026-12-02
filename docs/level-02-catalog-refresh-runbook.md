# LEVEL-02 · Актуализация каталога Viva через доверенный GET-only транспорт

Статус: **runbook подготовлен, live-чтение не выполнялось** (нет подтверждённого допуска).
Документ описывает единственный разрешённый способ обновить снимок каталога и получить
доказательство, не меняя Viva.

## 1. Граница и авторизация

- Транспорт: существующий `VivaAdminService.listExerciseTypes()` —
  `GET /api/v1/exercises/types?page=0&size=500`. Других запросов к Viva нет.
- Скрипт `scripts/training-catalog-readonly-check.mjs` **не пишет** в Viva и не меняет
  настройки ЦУП; он читает провайдера и (для baseline) сохранённый снимок, затем печатает
  diff и, по `--out`, локальный JSON-артефакт.
- Live-чтение допустимо только при одновременном наличии:
  1. явного разрешения владельца на read-only проверку доверенного стенда;
  2. trusted Viva admin token, уже настроенного в ЦУП (не передаётся в аргументах и не
     попадает в артефакт);
  3. `MONGODB_URI`, указывающего на доверенную среду ЦУП, и собранного `dist/`;
  4. `TRAINING_CATALOG_READONLY=CONFIRM` в окружении процесса.
- `--live` без `TRAINING_CATALOG_READONLY=CONFIRM` завершается с кодом 3.
- Запись нового снимка в ЦУП — отдельное действие (раздел 5). Это не production-разрешение
  и не меняет Viva.

## 2. Что считается «актуализацией»

1. Получить текущий список типов у Viva (GET-only).
2. Сравнить его с сохранённым снимком `training_type_catalog` (baseline).
3. Зафиксировать артефакт с провенансом: запрос, статус, время, SHA-256 снимка.
4. Передать diff на продуктовое решение:
   - добавленный GROUP-тип → появляется без правила, `UNRESTRICTED`; продукт решает,
     тренировка это или нет;
   - удалённый/переименованный тип → правило остаётся привязанным к `type.id`;
     переименование не переносит правило, удаление делает запись невозможной;
   - смена `format`/`deleted` → обязательная ручная проверка.
5. Только после ревью — обновить снимок ЦУП (раздел 5).

## 3. Подготовка (без live)

```sh
npm run build                     # нужен dist/ для --live
node scripts/training-catalog-readonly-check.mjs \
  --fixture <provider-json> --baseline <snapshot-json> --out <evidence.json>
```

Offline-режим проверен на снимке 2026-11-10 (22 типа, 18 GROUP, diff пуст). `--out`
создаёт новый файл (`wx`), чтобы не перезаписать предыдущее доказательство.

## 4. Live-проверка (только с допуском)

```sh
export TRAINING_CATALOG_READONLY=CONFIRM
export MONGODB_URI='<доверенная среда ЦУП>'
node scripts/training-catalog-readonly-check.mjs --live \
  --baseline <saved-snapshot.json> --out <evidence-$(date -u +%Y%m%dT%H%M%SZ).json>
```

Ожидаемый вывод: `source=LIVE`, `totalTypes`, `groupTypes`, `diff`, `reviewRequired`.
Код выхода 1 означает `stale=true` у baseline, а не ошибку чтения. Ошибки провайдера
печатаются как JSON с `ok=false` и не сопровождаются записями.

Что проверить в артефакте: `providerRequest` (только GET), `observedAt`, `fetchedAt`,
`diff.added/removed/renamed/changed`, `reviewRequired`. SHA-256 артефакта записать в ECP.

## 5. Обновление снимка ЦУП (отдельное подтверждение)

`POST /api/admin/training-restrictions/catalog/refresh` требует staff-auth и права
`training-restrictions:write`; внутри выполняется только GET к Viva, снимок сохраняется
в `training_type_catalog`. Это изменение данных ЦУП — выполняется оператором в согласованном
окне, не агентом автоматически.

После обновления:

1. `GET /api/admin/training-restrictions` → `catalog.source=LIVE`, `stale=false`,
   ожидаемые `totalTypes/groupTypes`.
2. Проверить, что правила по сохранённым ID не изменились (overview `types[].rule`).
3. Записать accepted receipt/артефакт с SHA снимка.

## 6. Реакция на diff

| Diff | Действие |
| --- | --- |
| Новый GROUP-тип | Продуктовое решение: тренировка/не тренировка; до правила тип `UNRESTRICTED` |
| Новый PERSONAL-тип | Вне scope ограничений; не заводить правило |
| Переименование | Правило сохраняется по `type.id`; обновить только отображаемое имя |
| Удалён/скрыт | Проверить orphan-правило; запись по deleted типу отклоняется |
| Смена format на PERSONAL | Правило не должно применяться; проверить admin/guard |
| Пустой/невалидный ответ | Не обновлять снимок; считать каталог недоступным, guard fail closed |

## 7. Ограничения и откат

- Admission-authority — только LIVE. CACHED (даже свежий) и UNAVAILABLE дают
  `SOURCE_UNAVAILABLE`, а не «нет правила»; возраст LIVE дополнительно ограничен
  `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` (default 24 часа). Поэтому простой Viva не
  превращается в неявный ALLOW.
- До включения SHADOW сначала выполните refresh каталога: иначе все evaluate будут
  `SOURCE_UNAVAILABLE` и shadow-окно не даст распределения `code`.
- Автоматического отката снимка нет. Baseline-файл и предыдущий снимок в Mongo сохраняются;
  восстановление — только отдельным подтверждённым действием владельца.
- Правила, журнал и флаги guard от обновления каталога не меняются. Guard по умолчанию OFF.
- Live-чтение из этого сеанса **не выполнялось**: нет подтверждённого допуска к доверенному
  стенду Viva. Каталог остаётся «снимок 2026-11-10 + обновление по кнопке» до получения допуска.
