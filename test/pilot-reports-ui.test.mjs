import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../client-sdk/phab-pilot-reports.js', import.meta.url), 'utf8');
const scope = { stationId: 'station-1', sellerId: 'seller-1', day: '2030-01-15', stationName: 'Станция', sellerName: 'Продавец' };
const totals = { salesMinor: 800000, cancelledMinor: 0, capturedMinor: 800000, advanceMinor: 800000,
  providedMinor: 0, refundedMinor: 0, payoutMinor: 784000, feeMinor: 16000, debtMinor: 0 };
const row = { orderId: 'order-12345678', serviceDay: '2030-01-16', reasons: [], status: 'matched',
  attendanceStatus: 'not_marked', totals, expectedPayoutDay: '2030-01-15' };
const now = Date.now(), review = 'a'.repeat(64);
function report(patch = {}) {
  return { ...scope, status: 'matched', rows: [row], totals, missingSources: [], asOf: new Date(now).toISOString(),
    expiresAt: new Date(now + 600000).toISOString(), canExport: true, canOpen: true, review, ...patch };
}
function mount(patch) {
  const saved = [], revoked = [];
  let expire;
  const document = { createElement: tag => ({
    tag, children: [], style: {}, textContent: '', setAttribute(key, value) { this[key] = value; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, fn) { this[name] = fn; },
    click() { if (tag === 'a') saved.push(this.download); }
  }) };
  const window = {
    setTimeout(fn) { expire = fn; return 1; }, clearTimeout() { expire = undefined; },
    URL: { createObjectURL() { return 'blob:local'; }, revokeObjectURL(url) { revoked.push(url); } }
  };
  const root = document.createElement('main');
  const all = node => [node, ...node.children.flatMap(all)];
  runInNewContext(script, { document, window, Blob });
  const api = { read: report, exportRegister: async () => {}, ...patch };
  const control = window.PHABPilotReports.create(root, api, scope);
  return { ...control, api, saved, revoked, expire: () => expire(), text: () => all(root).map(n => n.textContent).join(' '),
    button: prefix => all(root).find(n => n.tag === 'button' && n.textContent.startsWith(prefix)) };
}

test('only a verified matching report can offer a register and the URL is released', async () => {
  const ui = mount({ async exportRegister(token) {
    assert.equal(token, review);
    return { digest: 'c'.repeat(64), register: { ...scope, schema: 'game-sales-day-v1', batchId: 'b'.repeat(64) } };
  } });
  await ui.load();
  assert.match(ui.text(), /Сверено по всем источникам/);
  assert.match(ui.text(), /Авансы входят в поступления/);
  await ui.button('Скачать').click();
  assert.deepEqual(ui.saved, ['game-sales-2030-01-15-bbbbbbbbbbbb.json']);
  assert.deepEqual(ui.revoked, ['blob:local']);
  ui.expire();
  assert.equal(ui.button('Скачать'), undefined);
  assert.doesNotMatch(ui.text(), /Сверено|12345678/);
});

test('incomplete, late, empty or disputed data cannot display success or allow export', async () => {
  for (const patch of [{ missingSources: ['bank'] }, { rows: [] }, { status: 'open' },
    { totals: { ...totals, payoutMinor: null } }, { expiresAt: new Date(now - 1000).toISOString() },
    { rows: [{ ...row, reasons: ['PAYOUT_MISMATCH'] }] }]) {
    const ui = mount({ read: () => report(patch) });
    await ui.load();
    assert.doesNotMatch(ui.text(), /Сверено по всем/);
    assert.equal(ui.button('Скачать'), undefined);
    if (patch.missingSources) assert.match(ui.text(), /выписка банка/);
    if (patch.totals) assert.match(ui.text(), /Нет данных/);
  }
});

test('order navigation verifies original station, seller, identifier and day of service', async () => {
  for (const delta of [{}, { stationId: 'other' }, { sellerId: 'other' }, { orderId: 'other' }, { serviceDay: scope.day }]) {
    let opened = 0;
    const ui = mount({ order: id => ({ ...scope, orderId: id, serviceDay: row.serviceDay, ...delta }),
      openOrder() { opened++; } });
    await ui.load();
    await ui.button('Открыть заказ').click();
    assert.equal(opened, Object.keys(delta).length ? 0 : 1);
    if (!opened) assert.doesNotMatch(ui.text(), /12345678|Сверено/);
  }
});

test('access failure or another station clears the previous report without displaying exceptions', async () => {
  const ui = mount({ read: () => report({ canOpen: false, canExport: false }) });
  await ui.load();
  assert.equal(ui.button('Открыть'), undefined);
  assert.equal(ui.button('Скачать'), undefined);
  for (const read of [() => report({ sellerId: 'other' }), () => report({ stationId: 'other' }),
    () => { throw Error('private'); }]) {
    ui.api.read = read;
    await ui.load();
    assert.doesNotMatch(ui.text(), /12345678|private|Сверено/);
  }
});

test('destroy invalidates pending reads and downloads', async () => {
  for (const pending of ['read', 'exportRegister']) {
    let resolve;
    const ui = mount({ [pending]: () => new Promise(done => { resolve = done; }) });
    const load = ui.load();
    if (pending === 'exportRegister') await load;
    const action = pending === 'read' ? load : ui.button('Скачать').click();
    ui.destroy();
    resolve(pending === 'read' ? report() : {
      digest: 'c'.repeat(64), register: { ...scope, schema: 'game-sales-day-v1', batchId: 'b'.repeat(64) }
    });
    await action;
    assert.equal(ui.text(), '');
    assert.deepEqual(ui.saved, []);
  }
});
