import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');
const gift = readFileSync(new URL('../client-sdk/phab-gift-certificates-admin.js', import.meta.url), 'utf8');
const qr = readFileSync(new URL('../client-sdk/phab-qr-links-admin.js', import.meta.url), 'utf8');

test('CUP has a single Marketing tab with certificates, advertising, QR and notifications sub-tabs', () => {
  assert.ok(panel.includes("tabMarketing.textContent = 'Маркетинг'"));
  assert.ok(panel.includes('data-marketing-tab="gift-certificates"'));
  assert.ok(panel.includes('data-marketing-tab="advertising"'));
  assert.ok(panel.includes('data-marketing-tab="qr-links"'));
  assert.ok(panel.includes('data-marketing-tab="notifications"'));
  assert.ok(panel.includes('data-marketing-panel="gift-certificates"'));
  assert.ok(panel.includes('data-marketing-panel="advertising"'));
  assert.ok(panel.includes('data-marketing-panel="qr-links"'));
  assert.ok(panel.includes('data-marketing-panel="notifications"'));
  assert.ok(panel.includes("marketingSection.querySelector('[data-marketing-panel=\"notifications\"]').appendChild(notificationsSection)"));
  assert.match(panel, /function canAccessMarketing\(cfg\)/);
  assert.match(panel, /function canAccessNotifications\(cfg\)/);
  assert.ok(panel.includes("available.push('notifications')"));
  assert.doesNotMatch(panel, /tabNotifications/);
  assert.doesNotMatch(panel, /tabs\.appendChild\(tabNotifications\)/);
  assert.ok(panel.includes("new CustomEvent('phab:marketing-tab'"));
  assert.doesNotMatch(panel, /tabAdvertising/);
  assert.doesNotMatch(panel, /textContent = 'Реклама';\s*\n\s*tabs\.appendChild/);
});

test('gift certificates mount inside Marketing with a legacy fallback', () => {
  assert.ok(gift.includes('[data-marketing-panel="gift-certificates"]'));
  assert.ok(gift.includes('[data-marketing-tab="gift-certificates"]'));
  assert.ok(gift.includes("'phab:marketing-tab'"));
  assert.ok(gift.includes("detail.tab === 'gift-certificates'"));
  assert.match(gift, /if \(grouped\) \{\s*marketingPanel\.appendChild\(section\);/);
  assert.ok(gift.includes("tab.textContent = 'Сертификаты'"));
});

test('QR links mount inside Marketing and keep deep-link activation', () => {
  assert.ok(qr.includes('[data-marketing-panel="qr-links"]'));
  assert.ok(qr.includes('[data-marketing-tab="qr-links"]'));
  assert.ok(qr.includes("'phab:marketing-tab'"));
  assert.ok(qr.includes("detail.tab === 'qr-links'"));
  assert.match(qr, /if \(grouped\) \{\s*marketingPanel\.appendChild\(section\);/);
  assert.ok(qr.includes("option.value = 'qr-links'"));
  assert.ok(panel.includes("initialSection === 'qr-links'"));
  assert.ok(panel.includes("state.activeTab = 'marketing'"));
});

test('all Marketing client scripts remain valid JavaScript', () => {
  for (const name of ['phab-admin-panel.js', 'phab-gift-certificates-admin.js', 'phab-qr-links-admin.js']) {
    execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../client-sdk/' + name, import.meta.url))]);
  }
});
