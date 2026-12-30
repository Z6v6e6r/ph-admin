# CUP206 release and commercial admission

This is a release preparation package for the immutable server 147 topology. The
legacy installer and updater must never replace it. Preserve commit 280cb7c3
through a merge commit. Squashing or rebasing the initial convergence loses the
required ancestry. Changes to the LK FPR digest, studio coverage or required
runtime files need joint LK / CUP review.

For every promotion and rollback follow the [rating reader checks](../level-reader/README.md).
Keep the selector and its static drop-in intact across runtime switches.

## Before an authorized switch

1. Check the exact published main SHA and tree against GitHub and the clean Linux
   build. Require successful runtime, residency contracts, pinned LK consumer and
   binding promotion jobs on that SHA. Keep the previous runtime, unit settings,
   renewer, auditor and their hashes together. Verify the served LK bundles,
   Node-RED flow and effective publication against the approved release record.
   Do not use partial historical recovery payloads to undo a complete CUP release.
2. Verify artifact provenance, then run `sha256sum -c SHA256SUMS` inside the trusted
   downloaded artifact. Extract cup-runtime.tgz to a fresh root-owned, read-only
   runtime directory `/opt/ph-admin-releases/ph-admin-backend-<full SHA>`.
   Copy runtime-manifest.json alongside package.json. Keep configuration outside.
   Check the verified Node executable, database compatibility and rollback plan.
3. From the verified external artifact run the following as the deployment owner.
   Supply the exact main commit, manifest digest from verified CI and the previously
   approved incumbent renewer digest. Never derive approval from the target files.

   ```sh
   python3 -I -B residency/stage.py --source "$SOURCE" --manifest-sha "$MANIFEST_SHA" --incumbent-sha "$INCUMBENT_SHA"
   ```

   This verifies the full inventory and creates a new private staged directory
   under the handoff root. It copies only the pinned seed digest and already
   approved overlap policy from the incumbent. Keep this output off Git and out
   of logs. Staging neither authorizes nor performs installation.
4. Require the previous timer and fresh worker scan to be healthy with zero
   pending or unverified rights, the exact approved overlap and over four hours
   remaining. Rehearse the effective catalog with the staged runtime first.
   Under deployment and admission locks, recheck all preimages. Install the
   content-addressed auditor first, then replace the matching renewer atomically
   and switch the paired service. Preserve file ownership and mode 0600 for
   guard and auditor. Keep the protected seed, stop marker and original window.
   Avoid concurrent timer execution during handoff. Verify PID, working directory,
   listener, health and hashes, then release the admission lock before invoking
   the guard. On an uncertain restart inspect actual state before any retry.

## Optional continuous tenant activation

Install the matching v2-capable runtime, guard, auditor and independent watch together.
First complete the release checks below with the existing v1 window. Confirm the approved
overlaps and rights match the active cohort, leaving expired terms out of the comparison.
Keep the original protected seed. Retain the timed configuration for rollback.

Only on separate authorization for this tenant, use the installed guard with
`--enable-continuous` under the deployment lock. The action requires a valid timed tenant
grant outside the renewal window, fresh runtime checks and a full acceptance audit.
It preserves the approved cutoff, tenant, policy and issue time and atomically switches
to version 2 with `expiresAt` set to JSON null. Verify the readback and subsequent timer
and watch events. Regular timer runs cannot upgrade a timed grant or reopen STOP.

Keep the five-minute timer enabled. For v2 it checks the runtime, recent completed
scan and payment coverage. It repeats the independent provider audit after 16 hours
without a matching timer receipt. The watch alerts at 20 hours without a receipt.
An initial audit after conversion is expected when the operator ran the switch outside
the timer unit. The guard emits an alert on failures. The operator retains responsibility
for STOP on confirmed critical discrepancies. The guard never extends individual rights.

For rollback, issue `--stop` first, verify the serving worker sees STOP, wait for
in-flight writes and reconcile them. Keep the compatible reader and all issued rights.
Restore the previous runtime and guard only after compatibility checks. Restoring
timed activation requires an independently approved valid v1 window. Never reuse
an expired grant or replace a managed file with a generic open marker.

## Continuous audit budget

For the matched v2 guard and auditor, install a root-owned systemd drop-in for
`phab-residency-commercial-renew.service` with `[Service]` and
`TimeoutStartSec=275s`. Verify the effective timeout after daemon-reload before
switching the pair. Keep the existing timers, watch and admission unchanged.
The v2 audit allows 120 seconds for discovery within 235 seconds total, three
detail readers, and a 245-second subprocess limit. Timed grants and stopped
inventories retain 65/140/150 seconds. Each audit requires a complete result
before the deadline and a fresh matching worker scan. STOP can interrupt
acceptance without waiting for Viva. A changed control invalidates the proof.

Keep the old pair and timeout configuration for recovery. A changed auditor
requires a new successful timer receipt before watch can accept the generation.
For a coordinated rollback follow the STOP procedure above and remove only the
new timeout override once the prior matched pair is restored.

## Acceptance and monitoring

Run the installed guard with `--accept` under the deployment lock after a fresh
worker scan. It verifies all 20 mapped catalog entries and the pinned LK contract,
then reconciles 28 studios with activation disabled. It cannot extend the window.
Verify an authenticated read-only tournament quote, the lower existing price rule,
and automatic timer success separately. `--check` audits only when renewal is due.
For v1 a valid heartbeat does not prove a completed extension. Require a later renewed
event and read back the new expiry. Stop markers and expired windows require
separate operator handling. Never replay a payment or issue an automatic backfill.

After acceptance the paired watch units can be installed with the release.
They emit local systemd failure and journal ALERT events on missing heartbeats,
timer failures, renewal due, runtime drift or unpaid coverage gaps. External
notification delivery is separate. A failed acceptance blocks release sign-off.
Coordinate rollback of the exact prior service and guard pair under both locks,
preserve all current transaction state and repeat verification. Never restore
an old admission, database snapshot or expired window as part of code rollback.

## Обязательные детальные проверки при ускоренной сверке

Оплаченная транзакция и ранее выданное право могут сохраниться после досрочного завершения абонемента в Viva. Для каждой покупки, упомянутой в истории решений, обработчик запрашивает актуальные детали. Это относится также к REVIEW и REVOKE. Обработчик не читает закрытый журнал. Список не выдаёт прав, не подтверждает исключения и не заменяет проверку спорных оплат, независимый аудит или полный режим monitor.

1. При подготовке совместимой пары под STOP и под блокировкой выпуска получить список через новый контроль с параметром `--export-payment-rechecks`. Повторить при добавлении покупки в журнал и при ротации. Экспорт читает проверенный журнал под штатной блокировкой, выводит только версию, tenantId и отсортированные уникальные отпечатки покупок. Не направлять вывод в общий лог. Команда не меняет файлы и допуск.
2. Только с отдельным разрешением сохранить вывод успешного экспорта без переформатирования в новый приватный файл рядом с допуском и атомарно установить как `/etc/phab-residency/admission-cup206.payment-rechecks` (root, 0600, не более 64 КиБ). Сверить содержимое и права. Сам допуск и журнал остаются неизменными. При ошибке экспорта не устанавливать частичный результат.
3. При отсутствии или повреждении списка управляемый обработчик переходит на чтение деталей. Если список меняется во время прохода, результат неполный. При наличии локально зачтённых оплат контроль сверяет отпечаток списка с текущей историей. При `PAYMENT_RECHECK_DRIFT` оставить STOP, обновить список или отключить ускорение переносом списка из активного пути по отдельному согласованию. Дождаться новой полной сверки и проверки под STOP перед открытием.
4. После обновления списка убедиться, что число активных прав и доказательство исключений совпадают с независимой сверкой. Если независимый аудит выявил новое досрочное завершение вне списка, оставить STOP. По отдельному разрешению убрать список из активного пути, дождаться полной сверки с `settledPayments=0`, затем выполнить `--review-expired`, провести проверку решения и заново экспортировать список. Иначе `EXCEPTION_SCAN_DRIFT` может заблокировать получение доказательства. Откат выполнять парой на проверенную версию с полным чтением, сохраняя актуальные решения и права.

## Подтверждённое досрочное завершение в Viva

Исключение относится только к коммерческой сверке. Оплата остаётся в confirmedPayments и paidWithoutRights. Исключение не меняет абонемент, баланс, право на скидку, срок, возврат или разрешение на покупку. Обработчик по-прежнему показывает разрыв в ALERT. Только служба продления может учесть его при проверке. Для положительного результата нужны одновременно

- confirmedPayments = activeRights + approvedExceptions и paidWithoutRights = approvedExceptions
- точное совпадение проверяемых покупок и доказательств между свежим обходом, независимым аудитором и реестром решений
- отсутствие других пропусков, ошибок и ожидающих оплат, сохранение прежних проверок пересечений и контрольных покупок.

Первая версия поддерживает лишь прежнее подтверждённое право на полностью неиспользованный абонемент. Требуются та же организация, продукт, операция, экземпляр, исходный интервал, действующая политика продажи, подтверждённая карточная оплата 790 ₽, EXPIRED и отказ NOT_ACTIVE. Не покрыты использованные абонементы, неясный остаток, заморозки, возвраты, депозиты, незавершённые календарные дни, другие причины отказа и пересечения с защищёнными покупками. Изменение доказательства, в том числе сохранённой редакции, требует новой сверки. Ошибка чтения блокирует положительный результат. Решение не продлевается при продлении коммерческого окна.

### Порядок работы оператора

Новая логика требует совместимой версии ЦУП, аудитора, службы продления и наблюдения. При предыдущем выпуске в STOP требуется отдельно согласованная установка проверенной пары под сохранённым STOP. Старое окно не восстанавливать. Проверка --check-stopped работает только на уже установленной совместимой версии. Она не разрешает переключение или запуск продаж. Прежняя процедура обновления при действующем окне остаётся без изменений.

1. В закрытой операторской сессии root проверить выпуск и STOP. Не передавать приватные ответы в общий журнал. Получить через --review-expired инвентарь и revision. Разрешено только чтение. Для сопоставления с конкретным экземпляром сравнить purchase с полным результатом residencyPaidRecoveryFingerprint для проверенной пары в защищённом контуре. Не выбирать запись по позиции, фамилии, сумме или числу расхождений.
2. --record-decision читает из stdin один объект JSON до 4096 байт. Поля previous (последняя revision), case (точная тройка purchase, proof, until из инвентаря), action, actorDigest, basisDigest, validUntil. Хеши ссылок на доверенную личность ответственного и основание имеют формат sha256 и 64 строчные шестнадцатеричные цифры после двоеточия. Не передавать контакты, произвольный текст, даты рождения и клиентские идентификаторы. Время записи назначает сервер.
3. REVIEW с validUntil равным null фиксирует начало проверки и не снимает блокировку. Для CONFIRM_EARLY_EXPIRY требуется отдельное решение уполномоченного владельца о правомерности досрочного окончания конкретной покупки. Проверить историю Viva, условия продажи, полномочия и сроки. Использовать другой basisDigest со ссылкой на это решение и будущий validUntil в UTC с миллисекундами не позднее until. Не подтверждать по статусу или для прохождения выпуска. Получение инвентаря и подтверждение выполняют полную сверку в режиме чтения. При изменении состава остановиться и заново получить доказательства.
4. REVOKE с validUntil равным null отзывает открытое или подтверждённое решение по исходной тройке и свежей revision. Отзыв доступен без Viva. Все операции журнала требуют STOP. При необходимости немедленного отзыва сначала выполнить штатную остановку и проверить начатые операции. После изменения при необходимости дождаться полного обхода и выполнить --check-stopped. Выход из STOP требует отдельного решения. Затем обязательны штатная приёмка, таймер и --watch. Старые квитанции до обновления пары или перезапуска службы не подходят.
5. Если результат записи неизвестен, перечитать защищённый журнал и сверить последнюю квитанцию. Не воспроизводить команду с новым previous вслепую. Пока есть сомнения, сохранять STOP.

Реестр expired-decisions.json находится рядом с защищённым seed. Это хронологическая цепочка событий под общей блокировкой, файл root 0600 с атомарной заменой. При отсутствии файла нет разрешённых исключений. Никаких исключений по умолчанию или переносов из старого допуска. Ротация журнала выполняется отдельно в STOP до достижения предела 512 КиБ для новых решений, ещё 512 КиБ оставлены для отзывов. Доверенная граница — уполномоченный системный оператор. Хеши привязывают внешний документ к решению, но не проверяют сами полномочия и подлинность документа. Хранить последнюю revision, журнал полномочий и основания отдельно от сервера. При расхождении, пропаже истории или подозрении на возврат старого файла удерживать STOP. Не откатывать историю вместе с кодом. При возврате на версию без поддержки исключений все расхождения снова блокируют полную приёмку.

### Проверка истории после смены commercial-seed

Перед сменой проверить резервную копию seed и её SHA-256 по старому проверенному скрипту, контур, дату начала продаж и независимую квитанцию последнего решения. Сохранить число событий и ревизию. При несовпадении остановить подготовку. Для уже сменённого seed применять только подтверждённую архивную границу.

Для одной смены передать в stage.py параметр `--exception-rotation-sha` с согласованным SHA-256 файла и сам JSON через stdin. Обязательные поля — `previousSeed` и `currentSeed` (SHA-256 двух seed), `length` (длина старой истории), `revision` (её последняя ревизия с префиксом sha256). Не вычислять доверенную ревизию по непроверенному файлу на целевой машине. При следующей сборке скрипт сохранит параметры из проверенной предыдущей версии. Замена границы при повторной сборке запрещена.

Проверяющий скрипт читает исходный журнал целиком и сверяет цепочку до закреплённой ревизии. Он начинает новую ревизию без действующих разрешений и без незавершённых REVIEW. До переключения проверить чтение журнала подготовленной версией. Для актуальных исключений выполнить процедуру с STOP и новой проверкой выше. Прежняя квитанция не подтверждает новое доказательство. При откате вернуть согласованную пару кода и проверяющего скрипта под STOP, сохранить текущий журнал и заново проверить его совместимость.
