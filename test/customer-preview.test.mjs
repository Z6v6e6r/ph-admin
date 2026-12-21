import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../client-sdk/phab-customers-admin.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');

function fixture(url = 'file:///demo.html') {
  const window = { location: new URL(url) };
  // Exercise private rendering and filtering without exposing fixtures through the public SDK.
  runInNewContext(source.replace('Object.freeze({ enabled, mount })',
    'Object.freeze({ enabled, mount, search, card, sections })'), { window });
  return window.PHABCustomersPreview;
}

test('requires a separate local module, explicit boolean opt-in and a loopback or file URL', () => {
  for (const url of ['https://localhost.example/', 'https://example.org/', 'ftp://localhost/']) {
    assert.equal(fixture(url).mount(null, true), null);
  }
  for (const url of ['http://localhost:3000/', 'http://127.0.0.1/', 'http://[::1]/', 'file:///demo.html']) {
    assert.equal(fixture(url).enabled(true), true);
    for (const flag of [false, undefined, 'true', 1]) assert.equal(fixture(url).mount(null, flag), null);
  }
  assert.doesNotMatch(source, /fetch\(|XMLHttpRequest|sendBeacon|localStorage|sessionStorage|document\.cookie|WebSocket/);
});

test('panel has explicit opt-in, desktop and mobile integration, refresh and cleanup', () => {
  assert.match(panel, /customerPreview: false/);
  assert.match(panel, /cfg.customerPreview === true && window.PHABCustomersPreview/);
  assert.match(panel, /tabs.insertBefore\(tabCustomers, tabSchedule\)/);
  assert.match(panel, /value: 'customers', label: 'Клиенты', hidden: !dom.tabCustomers/);
  assert.match(panel, /if \(nextTab === 'schedule' \|\| nextTab === 'customers'\)/);
  assert.match(panel, /customersPreview.reload\(\)/);
  assert.match(panel, /customersPreview.destroy\(\)/);
});

test('finds both namesakes and resolves individual booking, order, ticket, operation and customer IDs', () => {
  const { search } = fixture();
  const ids = (q, filters = {}) => Array.from(search(q, filters), c => c.id);
  for (const q of ['СоКоЛоВа', '•• 41']) assert.deepEqual(ids(q), ['PH-1042', 'PH-2086']);
  for (const q of ['PH 1042', 'B-401', '№ Z–601', 'T-71', 'Q-17']) assert.deepEqual(ids(q), ['PH-1042']);
  for (const q of ['Z602', 'B-406', 'P-03']) assert.deepEqual(ids(q), ['PH-2086']);
  assert.deepEqual(ids('', { station: 'Терехово', tier: 'C+' }), ['PH-1042']);
  assert.deepEqual(ids('', { type: 'Гости', source: 'Лунда' }), ['GU-3061']);
  assert.deepEqual(ids('', { type: 'С конфликтом', right: 'Viva' }), ['PH-2086']);
  assert.deepEqual(ids('Z602', { station: 'Терехово' }), []);
  assert.deepEqual(ids('<img src=x>'), []);
});

test('read-only sections distinguish stale, missing, empty, local and external facts', () => {
  const { card, search, sections } = fixture();
  const [a, b, guest, inactive] = search('', {});
  for (const person of [a, b, guest, inactive]) {
    for (const key of Object.keys(sections)) {
      const html = card(person, key, false);
      assert.match(html, /Все данные вымышлены/);
      assert.doesNotMatch(html, /undefined|<input|<textarea|contenteditable/);
    }
  }
  assert.match(card(a, 'finance'), /10\s800 ₽/);
  assert.match(card(b, 'overview'), /Viva недоступна/);
  assert.match(card(b, 'overview', true), /Данных об остатке нет/);
  assert.match(card(guest, 'finance'), /Внешняя оплата Лунды/);
  assert.match(card(guest, 'profile'), /связь не подтверждена/);
  assert.match(card(inactive, 'timeline'), /Событий за период нет/);
});
