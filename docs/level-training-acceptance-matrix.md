# LEVEL · минимальная матрица обязательных проверок TRAINING (для Hermes)

Дата: 03.12.2026. Основание: ECP #64/7381996131 п.5, #70/7382632688. Матрица — минимальный
набор, ниже которого независимая приёмка TRAINING не выдаётся. Повторять уже принятые
компонентные прогоны (T02/T03, B1, D04/D05, старые native suites) не требуется.

| # | Проверка | Обязательное доказательство | Ожидание |
| --- | --- | --- | --- |
| M1 | Фактическая база и пакет | на 147: `install.sh --preflight-only`, вывод preflight | `installed.baseSha` прочитан; `base.status` MATCH для `--expect-base`; SHA-256 пакета совпал |
| M2 | Установка и схема | `listCollections` + `training-restrictions-indexes.mjs --check` | 4 training-коллекции; 5 training-индексов по именам; GAME-флаг OFF |
| M3 | Сохранение каталога | импорт `--apply` + readback | 22 типа (18 GROUP/4 PERSONAL), исходный `observedAt`, `rulesFingerprint` не изменился, посторонних событий 0 |
| M4 | Guard OFF | `POST internal/training-eligibility/evaluate` | `GUARD_DISABLED`, allow, 0 записей в правила/журнал |
| M5 | SHADOW | пробы inside/below/above/нет уровня/неизвестный тип | коды распределены, `enforced=false`, ни одна запись не заблокирована и не создана |
| M6 | ENFORCE на writer | интегрированный прогон Codex | below/above → deny, эффектов 0; inside (обе границы) → allow, ровно 1 эффект |
| M7 | Негативы токена | 3 запроса | без токена 401, чужой токен 401, ненастроенный токен 503 |
| M8 | Независимость от GAME | env + трафик | TRAINING-флаги не читают GAME; GAME OFF; на GAME-маршрут нет нового трафика |
| M9 | Откат | переключение флагов ENFORCE→SHADOW→OFF | меняются только флаги; каталог, правила и журнал сохраняются после рестарта |
| M10 | Импорт без Viva | лог импортёра | `providerCalls=0`, обращений к Viva нет; чужой tenant отклонён |
| M11 | Устаревший каталог | проба старше `TRAINING_TYPE_CATALOG_MAX_STALENESS_MS` | `SOURCE_UNAVAILABLE` (retryable), не allow |
| M12 | Удалённый тип | проба удалённого `typeId` | отказ/`TRAINING_TYPE_DELETED`, не allow и не «нет правила» |

Правила применения: M1–M3 — до SHADOW; M4 — сразу после INSTALL; M5 — отдельное решение;
M6–M12 — до ENFORCE и для приёмки T05. Любая M, не выполненная на фактическом target, — NOT_RUN,
а не PASS. Компонентные PASS T02/T03 и retained T05 23/23 сохраняются и не переигрываются.
