import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../client-sdk/phab-training-restrictions-admin.js', import.meta.url), 'utf8');
const adminController = readFileSync(new URL('../src/game-restrictions/game-restrictions.controller.ts', import.meta.url), 'utf8');
const internalController = readFileSync(new URL('../src/game-restrictions/game-restrictions-internal.controller.ts', import.meta.url), 'utf8');
const service = readFileSync(new URL('../src/game-restrictions/game-restrictions.service.ts', import.meta.url), 'utf8');
const permissions = readFileSync(new URL('../src/common/rbac/permissions.ts', import.meta.url), 'utf8');
const uiController = readFileSync(new URL('../src/ui/ui.controller.ts', import.meta.url), 'utf8');
const gameEligibility = readFileSync(new URL('../src/training-restrictions/game-eligibility.controller.ts', import.meta.url), 'utf8');

test('game restrictions page mounts under Levels with its own flag and read/write permissions', () => {
  assert.match(source, /gameRestrictionsAdminEnabled/);
  assert.match(source, /data-tr-view="games"/);
  assert.match(source, /game-restrictions:read/);
  assert.match(source, /game-restrictions:write/);
  assert.match(source, /Ограничения игр/);
  assert.match(source, /Уровень → Ограничения игр/);
  assert.match(uiController, /gameRestrictionsAdminEnabled/);
  assert.match(uiController, /GAME_RESTRICTIONS_ADMIN_ENABLED/);
});

test('the page exposes the existing GAME OFF/SHADOW/ENFORCE modes and no parallel switch', () => {
  assert.match(source, /GAME_MODES/);
  assert.match(source, /id: 'OFF'/);
  assert.match(source, /id: 'SHADOW'/);
  assert.match(source, /id: 'ENFORCE'/);
  assert.match(source, /data-game-mode/);
  assert.doesNotMatch(source, /GAME_RESTRICTIONS_ENABLED|gameRestrictionsEnabled/);
  assert.match(source, /Существующий режим GAME|существующий режим GAME/);
});

test('the page edits both corridor bounds, previews the range and requires a reason', () => {
  assert.match(source, /data-game-lower/);
  assert.match(source, /data-game-upper/);
  assert.match(source, /data-game-preview-level/);
  assert.match(source, /data-game-preview-box/);
  assert.match(source, /Нижняя граница/);
  assert.match(source, /Верхняя граница/);
  assert.match(source, /Границы коридора должны быть в диапазоне 0–6/);
  assert.match(source, /Причина должна содержать минимум 10 символов/);
  assert.ok(source.includes('Черновик сохранён'));
  assert.doesNotMatch(source, /game-restrictions:read'\) >= 0 \|\| isManager/);
  assert.match(source, /method: 'PUT'/);
  assert.match(source, /expectedRevision: overview \? Number\(overview\.revision\) : 0/);
  assert.match(source, /idempotencyKey: randomKey\(\)/);
  assert.doesNotMatch(source, /actor\s*:/);
});

test('the page talks only to the documented admin endpoints', () => {
  assert.ok(source.includes("'/admin/game-restrictions'"));
  assert.ok(source.includes("'/admin/game-restrictions/events'"));
  assert.match(adminController, /@Controller\('admin\/game-restrictions'\)/);
  assert.match(adminController, /@Get\(\)/);
  assert.match(adminController, /@Get\('events'\)/);
  assert.match(adminController, /@Put\(\)/);
  assert.match(adminController, /game-restrictions:read/);
  assert.match(adminController, /game-restrictions:write/);
});

test('the cabinet rules API is server-to-server and returns the corridor preview', () => {
  assert.match(internalController, /@Controller\('internal\/game-restrictions'\)/);
  assert.match(internalController, /@Get\('rules'\)/);
  assert.match(internalController, /x-cup-game-restrictions-token/);
  assert.match(internalController, /organizerLevel/);
  assert.match(service, /GAME_RESTRICTIONS_INTEGRATION_TOKEN/);
  assert.match(service, /effectiveRange/);
  assert.match(service, /GAME_RESTRICTIONS_UNAUTHORIZED/);
});

test('the page states the LEVEL-D04 network-wide corridor with one switch', () => {
  // The corridor is a mandatory network rule, not an organizer-controlled option.
  assert.ok(source.includes('на всю сеть PadlHub'));
  assert.ok(source.includes('не может расширить или отключить'));
  assert.ok(source.includes('тренировок и турниров независимы'));
  // One authoritative control: no second, independent corridor switch.
  assert.ok(!source.includes('data-game-corridor-enabled'));
  assert.ok(source.includes('Для режима ENFORCE задайте сетевой коридор'));
});

test('the existing GAME guard consumes the CUP setting without a second mechanism', () => {
  // LEVEL-D04: mode and network corridor come from one authoritative read.
  assert.match(gameEligibility, /gameRestrictions\.resolveGuardSettings\(\)/);
  assert.match(service, /authoritative GAME mode/);
  assert.match(service, /GAME_LEVEL_GUARD_MODE/);
  // LEVEL-D04: admission must never reuse a cached OFF after storage becomes unreadable.
  assert.doesNotMatch(service, /SETTINGS_CACHED/);
  assert.match(service, /GAME_RESTRICTIONS_MODE_UNAVAILABLE/);
  assert.doesNotMatch(service, /ENVIRONMENT_FALLBACK/);
  assert.match(permissions, /game-restrictions:read/);
  assert.match(permissions, /game-restrictions:write/);
});
