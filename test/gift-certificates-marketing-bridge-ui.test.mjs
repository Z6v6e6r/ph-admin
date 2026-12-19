import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const gift = readFileSync(new URL('../client-sdk/phab-gift-certificates-admin.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');

test('Marketing certificates use the deployed gift bridge with every permission-scoped view', () => {
  assert.ok(gift.includes('var giftBridge = previewBridge;'));
  assert.ok(gift.includes("giftBridge = previewBridge || Boolean(grouped && access && access.bridge === true);"));
  assert.ok(gift.includes('var adminRoot = giftBridge ? previewAdminRoot :'));
  assert.ok(gift.includes('var mediaBaseUrl = giftBridge ? previewMediaBase :'));
  assert.ok(gift.includes("if (giftBridge && access.analytics && access.localService) views.push(['analytics', 'Аналитика']);"));
  assert.ok(gift.includes("if (giftBridge && access.check) views.push(['lookup', 'Проверка сертификата']);"));
  assert.ok(gift.includes("if (giftBridge && access.salesRead) views.push(['registry', 'Реестр продаж']);"));
  assert.ok(gift.includes("if (giftBridge && access.salesRead && access.salesCopy && access.localService) views.push(['issued', 'Выпущенные сертификаты']);"));
  assert.ok(gift.includes("if (giftBridge && access.salesRead) views.push(['operator-history', 'Реестр обслуживания']);"));
  assert.match(gift, /if \(giftBridge\) \{\s*var session = await api\.getPreviewAccess\(\);/);
  assert.ok(gift.includes('read: (access && access.read === true) || sessionAccess.configure === true'));
  assert.ok(gift.includes('manage: (access && access.manage === true) || sessionAccess.configure === true'));
  assert.ok(gift.includes('publish: (access && access.publish === true) || sessionAccess.configure === true'));
  assert.ok(gift.includes("if (previewBridge && access.salesRead && !state.catalogRequested) {"));
});

test('the certificates marketing block is reachable with any granted certificate permission', () => {
  assert.match(panel, /return Boolean\(access && \(access\.read \|\| access\.check \|\| access\.activate \|\| access\.configure \|\|/);
  assert.ok(panel.includes('access.analytics || access.salesRead || access.salesCopy));'));
});
