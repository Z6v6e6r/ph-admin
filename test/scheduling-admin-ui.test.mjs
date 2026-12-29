import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const ui = readFileSync(new URL('../client-sdk/phab-scheduling-admin.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');
const controller = readFileSync(new URL('../src/scheduling/scheduling.controller.ts', import.meta.url), 'utf8');
const service = readFileSync(new URL('../src/scheduling/scheduling.service.ts', import.meta.url), 'utf8');
const permissions = readFileSync(new URL('../src/common/rbac/permissions.ts', import.meta.url), 'utf8');
const uiController = readFileSync(new URL('../src/ui/ui.controller.ts', import.meta.url), 'utf8');
const clientScript = readFileSync(new URL('../src/client-script/client-script.controller.ts', import.meta.url), 'utf8');
const copyScript = readFileSync(new URL('../scripts/copy-client-sdk.mjs', import.meta.url), 'utf8');

test('preblocked desk cards have one hold action and reuse a key without a generic create fallback', () => {
  const drawer = ui.slice(ui.indexOf("if (item.source === 'LK2')"), ui.indexOf("if (item.source === 'VIVA') {", ui.indexOf("if (item.source === 'LK2')")));
  assert.match(drawer, /data-sch-action="desk-hold"/);
  assert.doesNotMatch(drawer, /edit-event|move-event|cancel-event|history-event/);
  const hold = ui.slice(ui.indexOf('async function holdDeskWindow()'), ui.indexOf('function readFormValues('));
  assert.match(hold, /deskKeys.get\(item.id\) \|\| 'lk2desk\.'/);
  assert.match(hold, /deskPoolVersion: item.poolVersion/);
  assert.match(hold, /receipt.state !== 'HELD'/);
  assert.equal(hold.match(/apiRequest\(/g)?.length, 1);
  assert.doesNotMatch(hold, /paymentStatus|quoteId|holdId|openCreate|submitCreate/);
});

test('CUP mounts the schedule tab and hides it without schedule:read', () => {
  assert.match(panel, /tabSchedule\.textContent = 'Расписание'/);
  assert.match(panel, /function canAccessSchedule\(cfg\)/);
  assert.match(panel, /!canAccessSchedule\(cfg\) && nextTab === 'schedule'/);
  assert.match(panel, /scheduleSection\.id = 'phab-schedule-section'/);
  assert.match(panel, /dom\.tabSchedule\.addEventListener\('click'/);
  assert.match(uiController, /client-script\/scheduling-admin\.js/);
  assert.match(clientScript, /streamSchedulingAdmin/);
  assert.match(clientScript, /'scheduling-admin\.js'/);
  assert.match(copyScript, /'phab-scheduling-admin\.js'/);
});

test('new permissions exist in the server catalog and the role editor options', () => {
  for (const key of ['schedule:read', 'schedule:write', 'schedule:cancel']) {
    assert.ok(permissions.includes(key), 'server catalog missing ' + key);
    assert.ok(panel.includes("['" + key + "'"), 'panel role editor missing ' + key);
  }
  assert.match(permissions, /\[Role\.STATION_ADMIN\]: \[[\s\S]*?'schedule:write'/);
});

test('UI uses real CUP scheduling endpoints and idempotency keys', () => {
  for (const marker of [
    "'/admin/scheduling/day?'",
    "'/admin/scheduling/occurrences'",
    "'/admin/scheduling/occurrences/' + encodeURIComponent(id) + '/cancel'",
    "'/admin/scheduling/occurrences/' + encodeURIComponent(id) + '/events'",
    "headers['Idempotency-Key'] = opts.idempotencyKey",
    "method: 'POST'",
    "method: 'PATCH'"
  ]) assert.ok(ui.includes(marker), marker);
  assert.match(controller, /@Get\('day'\)/);
  assert.match(controller, /@Post\('occurrences'\)/);
  assert.match(controller, /@Patch\('occurrences\/:id'\)/);
  assert.match(controller, /@Post\('occurrences\/:id\/cancel'\)/);
  assert.match(controller, /@Get\('occurrences\/:id\/events'\)/);
  assert.match(controller, /@Permissions\('schedule:read'\)/);
  assert.match(controller, /@Permissions\('schedule:write'\)/);
  assert.match(controller, /@Permissions\('schedule:cancel'\)/);
  assert.match(controller, /@Headers\('idempotency-key'\)/);
  assert.match(service, /SCHEDULE_RESOURCE_CONFLICT/);
  assert.match(service, /SCHEDULE_VERSION_CONFLICT/);
  assert.match(service, /IDEMPOTENCY_KEY_REUSED/);
  assert.match(service, /IDEMPOTENCY_KEY_REQUIRED/);
  assert.match(service, /SCHEDULE_STATION_FORBIDDEN/);
});

test('UI exposes loading, error, conflict and read-only states', () => {
  for (const marker of [
    'Загружаем расписание…',
    'Не удалось загрузить данные',
    'Только просмотр',
    'Событие уже изменено другим сотрудником',
    'Слот уже занят',
    'Найти слот',
    'data-sch-form="create"',
    'data-sch-form="edit"',
    'data-sch-form="move"',
    'data-sch-form="cancel"'
  ]) {
    assert.ok(ui.includes(marker) || service.includes(marker), marker);
  }
  assert.ok(!ui.includes('На этот день событий нет'), 'empty-day block must stay removed');
  assert.ok(!ui.includes('Создать событие'), 'empty-day CTA must stay removed');
  assert.match(ui, /if \(!hasPermission\('schedule:read'\)\) return;/);
  assert.match(ui, /credentials: 'same-origin'/);
  assert.doesNotMatch(ui, /localStorage\.setItem\([^\n]*(?:phone|token)/i);
});

test('UI syntax is valid JavaScript', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../client-sdk/phab-scheduling-admin.js', import.meta.url))]);
});

test('Lunda occupancy stays read-only and unverified availability cannot suggest free slots', () => {
  const panelStart = ui.indexOf("if (item.source === 'LUNDA') {");
  assert.ok(panelStart > 0);
  const external = ui.slice(panelStart, ui.indexOf('var ready =', panelStart));
  assert.match(external, /Только просмотр/);
  assert.match(external, /return;/);
  assert.doesNotMatch(external, /edit-event|move-event|cancel-event|history-event/);
  assert.match(ui, /Свободные окна неизвестны/);
  assert.match(ui, /state\.lunda && !state\.lunda\.available/);
  assert.doesNotMatch(ui, /X-Api-Key|partner-api\.lundapadel|lundaUid|lundaJob/i);
});

test('Zavidovo uses a staff-scoped read check and never treats the snapshot as a reservation', () => {
  assert.match(controller, /@Get\('check'\)\s+@Header\('Cache-Control', 'private, no-store'\)\s+@Permissions\('schedule:read'\)/);
  assert.match(ui, /apiRequest\('\/admin\/scheduling\/check\?' \+ params.toString\(\), \{ method: 'GET' \}\)/);
  assert.match(ui, /reply.status === 'NO_OVERLAP' && reply.reserved === false/);
  assert.match(ui, /Проверка не резервирует корт/);
  assert.match(ui, /state.viva.mode !== 'primary'/);
  assert.match(ui, /els\.kpis\.style\.display = state\.viva \? 'none' : ''/);
  assert.match(ui, /return state\.viva\.rentalStarts\.find/);
  assert.match(ui, /slot\.startMinute > after && slot\.durationMinutes >= 60/);
  assert.match(ui, /checkViva\(els\.drawer\.querySelector/);
  assert.match(ui, /Viva не предлагает аренду/);
  assert.match(ui, /Аренда не проверена/);
  assert.match(ui, /Нет данных Viva/);
  assert.match(ui, /if \(state.viva\) return;\s+if \(kind === 'create'\)/);
  assert.doesNotMatch(ui, /api\.vivacrm|VIVA_ADMIN_API_TOKEN|35a83a42/);
});

test('review distinguishes closures, partial coverage and non-binding offers', () => {
  for (const marker of ['Техническое закрытие · Viva', 'Нет данных о закрытиях Viva',
    'Закрыт весь день', 'state.viva.reviewStarts', 'state.viva.offerConflicts',
    'Предложения Viva по 30 мин', 'has-verified-slots', 'reply.offered === true && reply.reserved === false',
    'Время занято', 'Видимых пересечений нет']) assert.ok(ui.includes(marker), marker);
  assert.doesNotMatch(ui, /if \(!state\.viva \|\| !state\.loaded \|\| state\.loading\) return;/);
  assert.doesNotMatch(ui, /\.createdBy|\.linkedExerciseId|\.cancellationReason/);
});

test('joint review keeps both external cards and identifies Lunda in the check result', () => {
  for (const text of ['Viva + ЦУП + Лунда', 'Лунда · Техническое закрытие', 'Лунда · Бронь',
    'Пересечение с Лундой', 'Занятость в Лунде не проверена', 'is-paired.is-lunda',
    "s === 'LUNDA' ? 'Лунда'", '(!state.lunda || state.lunda.available)']) assert.ok(ui.includes(text), text);
});

test('review desk separates display filters, fresh interval checks and the cross-source queue', () => {
  for (const text of ['Центр расхождений', 'Поиск окон', 'Все источники', 'Видимые корты', 'Сверка неполная',
    'Лунда не подключена', 'Занято · вне фильтра', 'Повторите сверку', 'reply.concurrentCheck',
    'state.reviewIssues.length', 'state.viva.unverifiedCourts.indexOf(slot.courtId)', '[60,90,120]']) {
    assert.ok(ui.includes(text), text);
  }
  const windows = ui.slice(ui.indexOf('function reviewWindows()'), ui.indexOf('function selectable('));
  assert.match(windows, /!reviewReady\(\)/);
  assert.match(windows, /!state\.occurrences\.some/);
  assert.doesNotMatch(windows, /visibleOccurrences|apiRequest|fetch\(/);
  const reveal = ui.slice(ui.indexOf('function revealInterval('), ui.indexOf('function visibleOccurrences('));
  assert.match(reveal, /openVivaCheck\(slot.courtId, slot.startMinute, slot.durationMinutes\)/);
  assert.match(reveal, /checkViva\(/);
  assert.doesNotMatch(reveal, /openCreate|submitCreate|POST/);
});

test('card confirmation stays opt-in, sends only the saved reference and exposes recovery', () => {
  const section = ui.slice(ui.indexOf('async function saveCard('), ui.indexOf('function deskPanel('));
  const command = section.slice(section.indexOf('var command ='), section.indexOf('var stamp ='));
  for (const field of ["action:'CONFIRM'", "source:'CUP'", 'holdId:draft.id', 'cardVersion:draft.version']) {
    assert.ok(command.includes(field), field);
  }
  assert.doesNotMatch(command, /customer|phone|coach|note|price|payment|startMinute|courtId/);
  assert.match(section, /confirm && state\.simulation && state\.simulation\.confirmation/);
  assert.match(section, /idempotencyKey:draft\.confirmKey/);
  assert.match(section, /pending\.canRetry/);
  assert.match(section, /retry \? 'RETRY'/);
  assert.match(ui, /ownedCard\(response\.id\)\) await openCard\(response\.id\)/);
  assert.ok(ui.indexOf('data-card-save>') < ui.indexOf('data-card-confirm>'));
});

test('review distinguishes closed dates, no offers and failed checks without enabling a hold', () => {
  const panel = ui.slice(ui.indexOf('function windowPanel()'),ui.indexOf('function revealInterval('));
  for (const text of ['state.viva.closedAllDay', 'Техническое закрытие на весь день',
    'На выбранную дату нет доступных окон аренды', 'Не удалось проверить аренду']) assert.ok(panel.includes(text),text);
  assert.doesNotMatch(panel, /data-sch-action="hold"|apiRequest\(/);
  assert.match(ui, /if \(verified && fullClosure\)/);
  assert.match(ui, /recheckReason\(r\.reason\)/);
  assert.match(ui, /escapeHtml\(label\)/);
});
