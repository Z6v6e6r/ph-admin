import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');

test('top-level navigation follows the approved order and hides moved sections', () => {
  assert.ok(panel.includes('[tabMessages, tabSchedule, tabGames, tabTournaments, tabCommunities, tabPlayerRatings, tabMarketing, tabSettings].forEach'));
  assert.ok(panel.includes('[tabTraffic, tabLogs, tabLaboratory, tabAnalytics, tabSubscriptions].forEach'));
  const mobileOrder = panel.indexOf("{ value: 'messages', label: 'Диалоги'");
  const mobileSchedule = panel.indexOf("{ value: 'schedule', label: 'Расписание'");
  const mobileGames = panel.indexOf("{ value: 'games', label: 'Игры'");
  const mobileTournaments = panel.indexOf("{ value: 'tournaments', label: 'Турниры'");
  const mobileCommunities = panel.indexOf("{ value: 'communities', label: 'Сообщества'");
  const mobileRatings = panel.indexOf("{ value: 'playerRatings', label: 'Уровни'");
  const mobileMarketing = panel.indexOf("{ value: 'marketing', label: 'Маркетинг'");
  const mobileSettings = panel.indexOf("{ value: 'settings', label: 'Настройки'");
  assert.ok(mobileOrder >= 0 && mobileOrder < mobileSchedule && mobileSchedule < mobileGames && mobileGames < mobileTournaments && mobileTournaments < mobileCommunities && mobileCommunities < mobileRatings && mobileRatings < mobileMarketing && mobileMarketing < mobileSettings);
  assert.ok(!panel.includes("{ value: 'traffic', label"));
  assert.ok(!panel.includes("{ value: 'logs', label"));
  assert.ok(!panel.includes("{ value: 'laboratory', label"));
  assert.ok(!panel.includes("{ value: 'analytics', label"));
  assert.ok(!panel.includes("{ value: 'subscriptions', label"));
});

test('traffic, logs, laboratory, analytics and subscriptions move into Settings sub-tabs', () => {
  for (const key of ['traffic', 'logs', 'laboratory', 'analytics', 'subscriptions']) {
    assert.ok(panel.includes("createSettingsModuleTab('") || panel.includes("data-settings-tab"));
    assert.ok(panel.includes("settingsSubtab === '" ));
  }
  for (const marker of [
    'settingsTrafficTabBtn',
    'settingsLogsTabBtn',
    'settingsLaboratoryTabBtn',
    'settingsAnalyticsTabBtn',
    'settingsSubscriptionsTabBtn',
    "createSettingsModuleTab('Трафик и карантин', 'traffic')",
    "createSettingsModuleTab('Логи', 'logs')",
    "createSettingsModuleTab('Лаборатория', 'laboratory')",
    "createSettingsModuleTab('Аналитика', 'analytics')",
    "createSettingsModuleTab('Подписки', 'subscriptions')",
    'settingsSection.appendChild(trafficSection)',
    'settingsSection.appendChild(logsSection)',
    'settingsSection.appendChild(laboratorySection)',
    'settingsSection.appendChild(analyticsSection)',
    'settingsSection.appendChild(subscriptionsSection)',
    "var settingsAlias = { traffic: 'traffic', logs: 'logs', laboratory: 'laboratory', analytics: 'analytics', subscriptions: 'subscriptions' };",
    'function settingsAvailableSubtabs()',
    'function showSettingsSubtab(nextSubtab)',
    'function refreshSettingsCurrent()'
  ]) assert.ok(panel.includes(marker), marker);
});

test('admin panel script syntax remains valid', () => {
  execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../client-sdk/phab-admin-panel.js', import.meta.url))]);
});
