import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildTournamentCheckoutNginx } from '../scripts/build-tournament-checkout-nginx.mjs';
import { buildStorefrontInvoiceNginx } from '../scripts/build-storefront-invoice-nginx.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const base = [
  'location ^~ /api/ {',
  '     if ($request_method = OPTIONS) { return 204; }',
  '    proxy_pass http://127.0.0.1:3000;',
  '    add_header Access-Control-Allow-Origin "https://padlhub.ru" always;',
  '    add_header Access-Control-Allow-Headers "Origin, Content-Type, Accept, Authorization, Range, X-PadlHub-Auth-Source, X-PadlHub-Tenant-Key" always;',
  '}',
].join('\n');
const source = buildTournamentCheckoutNginx(Buffer.from(base), sha(base));
const build = (s) => buildStorefrontInvoiceNginx(Buffer.from(s), sha(s));
test('only the exact invoice gets Idempotency-Key, both checkout reads accept the www storefront', () => {
  const candidate = build(source);
  assert.ok(candidate.includes('if ($request_uri = /api/subscriptions/checkout-invoice) {'));
  assert.ok(candidate.lastIndexOf('Idempotency-Key') < candidate.indexOf('$request_method = OPTIONS'));
  assert.equal(candidate.split('Idempotency-Key').length, 3);
  assert.ok(candidate.includes(source.split('\n').slice(1, 5).join('\n')));
  const re = new RegExp(candidate.match(/if \(\$phab_invoice_request ~ "([^"]+)"\)/)[1]);
  for (const name of ['invoice', 'status']) {
    const key = 'https://www.padlhub.ru:/api/subscriptions/checkout-' + name;
    assert.ok(re.test(key));
    for (const other of [
      key + '-other',
      key + '/x',
      key + '?x',
      key.replace('.ru', '.ru.evil'),
      key.replace('www.', ''),
    ])
      assert.ok(!re.test(other));
  }
  assert.throws(() => build(candidate), /ambiguous/);
  assert.throws(() => build(source + '\n' + source), /ambiguous/);
  assert.throws(() => build(source.replace('204', '200')), /preimage/);
  assert.throws(() => buildStorefrontInvoiceNginx(Buffer.from(source), sha(base)), /SHA-256/);
});
