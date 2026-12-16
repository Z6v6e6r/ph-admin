import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const OPTIONS = '    if ($request_method = OPTIONS) { return 204; }';
const ORIGIN = '    add_header Access-Control-Allow-Origin "https://padlhub.ru" always;';
const HEADERS = '    add_header Access-Control-Allow-Headers $phab_api_cors_headers always;';
const rule = [
  '    set $phab_invoice_origin "https://padlhub.ru";',
  '    set $phab_invoice_request "$http_origin:$request_uri";',
  '    if ($phab_invoice_request ~ "^https://www[.]padlhub[.]ru:/api/subscriptions/checkout-(invoice|status)$") {',
  '        set $phab_invoice_origin "https://www.padlhub.ru";',
  '    }',
  '    if ($request_uri = /api/subscriptions/checkout-invoice) {',
  '        set $phab_api_cors_headers "$phab_api_cors_headers, Idempotency-Key";',
  '    }',
].join('\n');

export function buildStorefrontInvoiceNginx(bytes, expected) {
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw Error('nginx preimage SHA-256 mismatch');
  const src = bytes.toString('utf8');
  const matches = [...src.matchAll(/^location \^~ \/api\/ \{\n[\s\S]*?^\}/gm)];
  if (
    matches.length !== 1 ||
    src.includes('$phab_invoice_') ||
    src.includes('/api/subscriptions/checkout-invoice')
  )
    throw Error('ambiguous API location');
  const [{ 0: block, index }] = matches;
  const lines = block.split('\n');
  if (
    ![OPTIONS, ORIGIN, HEADERS, '    proxy_pass http://127.0.0.1:3000;'].every(
      (line) => lines.filter((l) => l === line).length === 1
    ) ||
    !lines[1].startsWith('    set $phab_api_cors_headers "Origin, Content-Type, Accept, Authorization,') ||
    !lines[2].startsWith('    if ($request_uri ~ "^/api/tournaments/') ||
    lines[3] !== '        set $phab_api_cors_headers "$phab_api_cors_headers, Idempotency-Key";' ||
    lines[4] !== '    }' ||
    lines[5] !== OPTIONS
  )
    throw Error('unexpected API preimage');
  const candidate = block
    .replace(OPTIONS, () => rule + '\n' + OPTIONS)
    .replace(
      ORIGIN,
      '    add_header Access-Control-Allow-Origin $phab_invoice_origin always;\n    add_header Vary Origin always;'
    );
  return src.slice(0, index) + candidate + src.slice(index + block.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4) throw Error('usage: <vhost> <audited SHA-256>');
  process.stdout.write(buildStorefrontInvoiceNginx(readFileSync(process.argv[2]), process.argv[3]));
}
