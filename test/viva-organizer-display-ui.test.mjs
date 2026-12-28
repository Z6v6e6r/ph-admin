import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('  function createVivaOrganizerDisplay('), source.indexOf('  function createApi(cfg)'));
const settle = () => new Promise(resolve => setImmediate(resolve));
function fixture(data = new Map(), requestOverride, revokeOnly = false) {
  const calls = [], nodes = [];
  const document = { createElement(tag) {
    const node = { tag, style:{}, appendChild(){}, setAttribute(){},
      addEventListener(event, fn) { this[event] = fn; } };
    nodes.push(node);
    return node;
  } };
  const ctx = vm.createContext({ document, window: { confirm: () => true, crypto: { randomUUID } } });
  vm.runInContext(code, ctx);
  const state = { displayName:'Тест', revision:1, target:'a'.repeat(64), canSet:true };
  const panel = ctx.createVivaOrganizerDisplay({ revokeOnly, key:'test', startsAt:'2027-01-02T21:15:00.000Z',
    storage: { getItem:k => data.get(k) ?? null, setItem:(k,v) => data.set(k,v), removeItem:k => data.delete(k) },
    isCurrent: () => true, request: async (method, body) => {
      calls.push({method,body});
      if (requestOverride) return requestOverride(method, body, state);
      if (method === 'read') return state;
      state.displayName = body.displayName;
      return { status:'CONFIRMED', operationId:body.operationId, action:body.action, revision:++state.revision };
    }
  });
  const [set, revoke, reload] = nodes.filter(n => n.tag === 'button');
  return { calls, set, revoke, reload, input:nodes.find(n => n.tag === 'input'), panel };
}

test('published name is normalized and confirmed separately, no account, independent revoke', async () => {
  const f = fixture();
  await settle();
  f.input.value = 'Имя @contact'; f.set.click(); await settle();
  assert.equal(f.calls.length, 1);
  f.input.value = ' Анна-Мария  Тестовая '; f.set.click(); f.set.click(); await settle();
  assert.equal(f.calls[1].body.displayName, 'Анна-Мария Тестовая');
  assert.equal(f.calls[1].body.confirmed, true);
  assert.equal('selectedUserId' in f.calls[1].body, false);
  f.revoke.click(); await settle();
  assert.equal(f.calls[3].body.action, 'REVOKE');
  assert.equal(f.calls[3].body.displayName, null);
  assert.equal(f.calls[3].body.expectedRevision, 2);
  assert.deepEqual(f.calls.map(c=>c.method), ['read','command','read','command','read']);
  f.panel.destroy(); f.set.click();
  assert.equal(f.calls.length, 5);
});

test('unknown outcome survives reopening without storing text or submitting a second command', async () => {
  const data = new Map();
  const first = fixture(data, async (method, body, state) => {
    if (method === 'command') throw new Error('lost');
    return state;
  });
  await settle(); first.set.click(); await settle(); first.panel.destroy();
  assert.ok(!data.get('test').includes('Тест'));
  const original = first.calls[1].body;
  const reopened = fixture(data, async (method, key, state) =>
    method === 'status' ? { operationId:key, status:'CONFIRMED', revision:2, action:'SET' } : state);
  await settle();
  assert.equal(reopened.calls[0].body, original.operationId);
  assert.deepEqual(reopened.calls.map(c => c.method), ['status','read']);
  assert.equal(data.size, 0);
});

test('lost source restricts linked custom to revoke, old access revocation remains available', async () => {
  const f = fixture(new Map(), undefined, true);
  await settle(); f.set.click(); await settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.set.disabled, true);
  assert.equal(f.revoke.disabled, false);
  assert.match(source, /state.vivaDisplayPanel && customTournament.organizerEditorMode === 'manage'\s+\? 'hidden' : customTournament.organizerEditorMode/);
  assert.match(source, /if \(state.vivaDisplayPanel\) state.vivaDisplayPanel.destroy\(\)/);
});

test('expired preview is not an uncertain write and failure to save request id blocks submit', async () => {
  const data = new Map();
  const f = fixture(data, async (method, body, state) => {
    if (method === 'command') throw Object.assign(new Error(), { status:409 });
    return state;
  });
  await settle(); f.set.click(); await settle();
  assert.equal(data.size, 0);
  assert.equal(f.input.value, '');
  f.reload.click(); await settle();
  data.set = () => { throw Error('full'); };
  f.set.click(); await settle();
  assert.deepEqual(f.calls.map(c => c.method), ['read','command','read']);
});
