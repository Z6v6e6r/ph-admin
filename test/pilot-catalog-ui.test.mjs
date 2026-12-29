import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

const script = readFileSync(new URL('../client-sdk/phab-pilot-catalog.js', import.meta.url), 'utf8');
const view = {
  revision: 'r1', stationId: 'st', courtId: 'r1', station: 'Пилот', court: 'Корт А',
  timeZone: 'Europe/Moscow', expectedVersion: 0,
  slots: [{ startsAt: '2030-01-16T18:00:00+03:00', endsAt: '2030-01-16T19:30:00+03:00',
    amountMinor: 800000, priceVersion: 2 }]
};
const tick = () => new Promise(resolve => setImmediate(resolve));

async function open(adapter) {
  const elements = [];
  function createElement(tag) {
    const listeners = {};
    const el = { tag, style: {}, append() {}, replaceChildren() {}, setAttribute() {},
      addEventListener(name, fn) { listeners[name] = fn; },
      async click() {
        if (el.disabled) return;
        if (tag === 'input') { el.checked = !el.checked; listeners.change(); }
        else await listeners.click();
      } };
    elements.push(el);
    return el;
  }
  const window = {};
  runInNewContext(script, { window, document: { createElement }, crypto: { randomUUID } });
  window.PhabPilotCatalog.mount(createElement('main'), adapter);
  await tick();
  const [save, edit, publish, reload] = elements.filter(el => el.tag === 'button');
  return { save, edit, publish, reload, inputs: elements.filter(el => el.tag === 'input'),
    status: elements.find(el => el.tag === 'p') };
}

test('missing backing catalog, revoked access and absent publisher cannot sell', async () => {
  for (const read of [() => null, () => { throw Error('internal'); }, () => ({ ...view, slots: [] })]) {
    const ui = await open({ read });
    assert.ok(ui.save.disabled && ui.publish.disabled);
    assert.doesNotMatch(ui.status.textContent, /internal/);
  }
  const ui = await open({ read: () => view });
  await ui.inputs[0].click();
  await ui.save.click();
  assert.ok(ui.publish.disabled);
  await ui.edit.click();
  assert.ok(!ui.inputs[0].disabled && !ui.save.disabled);
});

test('rejects overlapping selections before the publish action', async () => {
  const ui = await open({ read: () => ({ ...view, slots: [...view.slots, ...view.slots] }), publish: assert.fail });
  for (const input of ui.inputs) await input.click();
  await ui.save.click();
  assert.match(ui.status.textContent, /пересекаются/);
  assert.ok(ui.publish.disabled);
});

test('a saved draft stays pinned on timeout, manual replay carries only the same indices and key', async () => {
  const calls = [];
  let reads = 0;
  const ui = await open({
    read: () => { reads++; return view; },
    publish: async (draft, key) => {
      calls.push({ draft, key });
      if (calls.length === 1) throw Error('timeout');
      return { stationId: 'st', courtId: 'r1', version: 1, publishedAt: '2030-01-15T10:00:00Z' };
    }
  });
  await ui.inputs[0].click();
  await ui.save.click();
  assert.equal(calls.length, 0);
  await ui.publish.click();
  assert.equal(calls.length, 1);
  assert.ok(ui.reload.disabled && ui.edit.disabled && ui.inputs[0].disabled);
  await ui.publish.click();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].draft)), { revision: 'r1', selected: [0] });
  assert.match(ui.status.textContent, /квитанция версии 1/);
  assert.ok(ui.publish.disabled && !ui.reload.disabled);
  await ui.reload.click();
  assert.equal(reads, 2);
});

test('stale version requires re-read before a replacement draft', async () => {
  const ui = await open({ read: () => view, publish: async () => { throw { code: 'CATALOG_STALE' }; } });
  await ui.inputs[0].click();
  await ui.save.click();
  await ui.publish.click();
  assert.ok(ui.save.disabled && ui.edit.disabled && ui.publish.disabled && !ui.reload.disabled);
  assert.match(ui.status.textContent, /обновите каталог/);
});
