import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../client-sdk/phab-training-restrictions-admin.js', import.meta.url), 'utf8');
const serverTypes = readFileSync(new URL('../src/training-restrictions/training-restrictions.types.ts', import.meta.url), 'utf8');
const controller = readFileSync(new URL('../src/training-restrictions/training-restrictions.controller.ts', import.meta.url), 'utf8');
const eligibilityController = readFileSync(new URL('../src/training-restrictions/training-eligibility.controller.ts', import.meta.url), 'utf8');
const uiController = readFileSync(new URL('../src/ui/ui.controller.ts', import.meta.url), 'utf8');
const clientScript = readFileSync(new URL('../src/client-script/client-script.controller.ts', import.meta.url), 'utf8');
const releaseMaintenance = readFileSync(new URL('../src/common/release-maintenance.ts', import.meta.url), 'utf8');
const copyScript = readFileSync(new URL('../scripts/copy-client-sdk.mjs', import.meta.url), 'utf8');

function bands(text) {
  return [...text.matchAll(/\{ grade: '([^']+)', below: (null|\d+(?:\.\d+)?) \}/g)]
    .map((match) => [match[1], match[2] === 'null' ? null : Number(match[2])]);
}

test('UI mounts only when the admin flag and read permission allow it', () => {
  assert.match(source, /trainingRestrictionsAdminEnabled/);
  assert.match(source, /if \(!canReadTraining && !canReadGames\) return;/);
  assert.match(source, /training-restrictions:read/);
  assert.match(source, /training-restrictions:write/);
  assert.match(source, /roles\.indexOf\('SUPER_ADMIN'\)/);
  assert.match(source, /.phab-admin-player-ratings-section/);
  assert.match(source, /data-tr-view="restrictions"/);
});

test('display grade bands stay identical to the canonical CUP scale', () => {
  const ui = bands(source);
  const canonical = bands(serverTypes);
  assert.deepEqual(ui, canonical, 'the browser preview must not invent a second grade scale');
  assert.deepEqual(canonical, [
    ['D', 2], ['D+', 3], ['C', 3.5], ['C+', 4], ['B', 4.7], ['B+', 5.5], ['A', null]
  ]);
});

test('UI talks to the documented direction-scoped admin endpoints and never invents an API', () => {
  for (const marker of [
    "'/admin/training-restrictions'",
    "'/admin/training-restrictions/events'",
    "'/admin/training-restrictions/catalog/refresh'",
    "'/directions/' + state.editor.directionId",
    "'/directions/' + directionId"
  ]) assert.ok(source.includes(marker), marker);
  assert.match(source, /method: 'PUT'/);
  assert.match(source, /method: 'DELETE'/);
  assert.match(source, /method: 'POST', body: \{\}/);
  assert.match(controller, /@Get\(\)/);
  assert.match(controller, /@Get\('events'\)/);
  assert.match(controller, /@Post\('catalog\/refresh'\)/);
  assert.match(controller, /@Put\(':typeId\/directions\/:directionId'\)/);
  assert.match(controller, /@Delete\(':typeId\/directions\/:directionId'\)/);
  assert.match(eligibilityController, /@Post\('evaluate'\)/);
  assert.match(controller, /@Put\(':typeId'\)/);
  assert.match(controller, /@Delete\(':typeId'\)/);
  assert.match(controller, /DIRECTION_SCOPE_REQUIRED/);
  assert.doesNotMatch(controller, /legacySet[\s\S]{0,400}setDirectionRange/);
  assert.doesNotMatch(controller, /legacyReset[\s\S]{0,400}resetDirectionRange/);
});

test('the UI exposes a category tree with per-direction bounds and reset', () => {
  assert.match(source, /data-tr-toggle/);
  assert.match(source, /aria-expanded/);
  assert.match(source, /data-tr-edit-direction/);
  assert.match(source, /data-tr-reset-direction/);
  assert.match(source, /Направление ID/);
  assert.match(source, /Ограничение направления/);
  assert.match(source, /renderDirectionRows/);
  assert.match(source, /direction\.rule/);
  assert.match(source, /Правило категории \(legacy\)/);
  assert.match(source, /не применяется ко всем направлениям автоматически/);
  assert.doesNotMatch(source, /data-tr-edit="/);
  assert.doesNotMatch(source, /data-tr-reset="/);
});

test('writes send numeric bounds, revision and idempotency key; never the actor', () => {
  assert.match(source, /minLevel: Number\(state\.editor\.min\)/);
  assert.match(source, /maxLevel: Number\(state\.editor\.max\)/);
  assert.match(source, /expectedRevision: overview \? Number\(overview\.revision\) : 0/);
  assert.match(source, /idempotencyKey: randomKey\(\)/);
  assert.match(source, /crypto\.randomUUID/);
  assert.doesNotMatch(source, /actor\s*:/);
  assert.doesNotMatch(source, /directionName\s*:/);
  assert.doesNotMatch(source, /typeName\s*:/);
});

test('admin failures are surfaced and revision conflicts force a reload', () => {
  assert.match(source, /error\.status === 409 && error\.code === 'TRAINING_RULE_REVISION_CONFLICT'/);
  assert.ok(source.includes('Правила изменились параллельно'));
  assert.ok(source.includes('Не удалось сохранить ограничение'));
  assert.ok(source.includes('Не удалось снять ограничение'));
  assert.ok(source.includes('Не удалось загрузить ограничения'));
});

test('loading, empty, stale and unavailable catalogue states are explicit', () => {
  for (const marker of [
    'Загружаем типы и правила Viva…',
    'Ничего не найдено',
    'Каталог Viva недоступен',
    'Каталог типов Viva не обновлён',
    'CACHED',
    'UNAVAILABLE',
    'stale'
  ]) assert.ok(source.includes(marker), marker);
  assert.match(source, /state\.overview\.catalog\.source === 'UNAVAILABLE'/);
  assert.match(source, /overview\.catalog\.source !== 'LIVE'/);
});

test('the editor previews grades but submits only the canonical numeric range', () => {
  assert.match(source, /Диапазон: ' \+ gradeFor\(minValue\) \+ ' — ' \+ gradeFor\(maxValue\)/);
  assert.match(source, /minValue < 1 \|\| minValue > 7 \|\| maxValue < 1 \|\| maxValue > 7/);
  assert.match(source, /minValue > maxValue/);
  assert.ok(source.includes('Обе границы обязательны'));
  assert.match(source, /reason\.trim\(\)\.length < 10/);
});

test('keyboard, modal and mobile behaviour follow the existing admin patterns', () => {
  assert.match(source, /role="dialog" aria-modal="true"/);
  assert.match(source, /event\.key === 'Escape'/);
  assert.match(source, /first\.focus\(\)/);
  assert.match(source, /lastFocus\.focus\(\)/);
  assert.match(source, /aria-current/);
  assert.match(source, /@media\(max-width:820px\)/);
  assert.match(source, /\.phab-tr-table thead\{display:none\}/);
  assert.doesNotMatch(source, /\son[a-z]+\s*=\s*['"]/i);
  assert.doesNotMatch(source, /javascript:/i);
});

test('write actions are disabled without training-restrictions:write', () => {
  assert.match(source, /canWriteTraining \? '' : ' disabled'/);
  assert.match(source, /data-tr-refresh-catalog[^']*' \+ \(canWriteTraining && !state\.refreshing && !state\.loading \? '' : ' disabled'\)/);
  assert.match(source, /if \(!canWriteTraining \|\| state\.refreshing\) return;/);
});

test('the refresh control reports loading, the last successful update and errors', () => {
  assert.match(source, /data-tr-refresh-catalog aria-label="Обновить каталог типов Viva"/);
  assert.match(source, /state\.refreshing \? 'Обновляем…' : 'Обновить'/);
  assert.match(source, /state\.refreshing \? ' aria-busy="true"' : ''/);
  assert.match(source, /data-tr-status/);
  assert.match(source, /role="status" aria-live="polite"/);
  assert.ok(source.includes('Последнее успешное обновление:'));
  assert.match(source, /catalog\.fetchedAt/);
  assert.ok(source.includes('Ошибка обновления:'));
  assert.match(source, /state\.refreshError/);
  assert.match(source, /state\.refreshing = true/);
  assert.match(source, /state\.refreshing = false/);
  const action = source.slice(
    source.indexOf('async function refreshCatalogAction'),
    source.indexOf('async function loadEventsForType')
  );
  assert.ok(action.length > 0, 'the refresh action stays a single documented unit');
  assert.match(action, /'\/admin\/training-restrictions\/catalog\/refresh', \{ method: 'POST', body: \{\} \}/);
  assert.match(action, /state\.refreshing \|\| state\.loading/);
  assert.match(source, /await state\.refreshRequest\.catch/);
  assert.doesNotMatch(action, /state\.overview\s*=\s*(null|undefined)/, 'a failed refresh never clears the rules');
  assert.doesNotMatch(action, /state\.events\s*=\s*\[\]/, 'a failed refresh never clears the audit');
});

test('the training types come from the live catalogue, never a static id list', () => {
  assert.doesNotMatch(source, /ALLOWED_TYPE_IDS|allowedTypeIds|TYPE_ID_ALLOWLIST/);
  assert.doesNotMatch(source, /\b605\b/, 'the UI must not seed a hardcoded Viva type id');
  assert.match(source, /state\.overview\.types\.filter/);
  assert.match(source, /String\(type\.format\)\.toUpperCase\(\) !== 'GROUP'/);
});

test('the admin panel, client-script route and release fence serve the new UI', () => {
  assert.match(uiController, /trainingRestrictionsAdminEnabled/);
  assert.match(uiController, /TRAINING_RESTRICTIONS_ADMIN_ENABLED/);
  assert.ok(uiController.includes('<script src="/api/client-script/training-restrictions-admin.js"></script>'));
  assert.match(clientScript, /@Get\('training-restrictions-admin\.js'\)/);
  assert.match(clientScript, /phab-training-restrictions-admin\.js/);
  assert.match(copyScript, /'phab-training-restrictions-admin\.js'/);
  assert.match(releaseMaintenance, /'\/api\/client-script\/training-restrictions-admin\.js'/);
});

test('GAME preview expands saved game endpoints independently and clamps to the CUP scale', async () => {
  const { runInNewContext } = await import('node:vm');
  const sandbox = { window: {} };
  runInNewContext(source.replace('  start();', '  window.preview = gameRange;'), sandbox);
  const preview = sandbox.window.preview;
  const offsets = { lowerOffset: 0.25, upperOffset: 0.5 };
  const range = preview('3', '4', offsets);
  assert.deepEqual([range.minLevel, range.maxLevel], [2.75, 4.5]);
  const clipped = preview('1.1', '6.9', offsets);
  assert.deepEqual([clipped.minLevel, clipped.maxLevel, clipped.clampedLower, clipped.clampedUpper],
    [1, 7, true, true]);
  assert.equal(preview('4', '3', offsets), null);
  assert.equal(preview('', '3', offsets), null);
  assert.equal(preview('3', '4', { lowerOffset: -1, upperOffset: 0 }), null);
  assert.match(source, /gameRange\(state.game.previewMin, state.game.previewMax, form\)/);
  assert.doesNotMatch(source, /previewLevel|organizerLevel|относительно уровня организатора/);
});
