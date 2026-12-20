import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleMessage, teamFixture } from '../scripts/lib/customer-team.mjs';
import { exampleJourney, quoteHistory } from '../scripts/lib/customer-journey.mjs';

const ticket = 'SUPPORT/D-8';
const note = { ticket, kind: 'PRICE', visibility: 'TEAM', text: 'Уточнить полную цену.',
  pinUntil: '2026-12-20T09:00:00.000Z' };
const task = { ticket, team: 'SUPPORT', assignee: 'OP', due: '2026-12-20T09:10:00.000Z', priority: 1 };
const edit = { field: 'language', value: 'EN', version: 1, reason: 'CLIENT_REQUEST' };
const contact = { contactRef: 'CONTACT-B', proof: 'PROOF-1', reason: 'CLIENT_REQUEST', version: 1 };
const confirm = plan => ({ preview: plan.id, reason: 'CLIENT_REQUEST' });
const status = (n, fn) => assert.throws(fn, error => error.status === n);

test('CL-05.1. Две доставки из поддержки дают один тикет и ссылку на исходный канал. ID разных источников независимы', () => {
  const x = sampleMessage();
  const { run } = teamFixture([x, { ...x, delivery: 'RETRY' }, { ...x, message: 'M-2' },
    { ...x, source: 'LEGACY', answered: null }]);
  const rows = run('OP', 'cases');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].messages, [{ id: 'M-1' }, { id: 'M-2' }]);
  assert.equal(rows[0].responseMs, 120000);
  assert.equal(rows[0].staff, 'OP');
  assert.equal(rows[0].state, 'OPEN');
  assert.equal(rows[1].responseMs, null);
  assert.deepEqual(run('OP', 'open', { ticket }), { source: 'SUPPORT', thread: 'D-8', channel: 'MAX_BOT' });
  assert.deepEqual(run('LEAD', 'cases')[0].messages[0].attachments, ['FILE-1']);
  assert.ok(!JSON.stringify(run('LEAD', 'cases')).includes('FILE-2'));
  status(409, () => teamFixture([x, { ...x, thread: 'D-9' }]));
  status(422, () => teamFixture([{ ...x, message: '' }]));
});

test('До выдачи списка и перехода проверяются организация, станция, объект, канал и сессия', () => {
  const x = sampleMessage();
  const { run, owner } = teamFixture([x, { ...x, thread: 'D-2', message: 'M-3', customer: 'OTHER' }]);
  assert.equal(run('OP', 'cases').length, 1);
  status(404, () => run('OP', 'open', { ticket: 'SUPPORT/D-2' }));
  for (const actor of ['OTHER', 'EXTERNAL']) {
    assert.deepEqual(run(actor, 'cases'), []);
    status(404, () => run(actor, 'open', { ticket }));
  }
  owner.changeChannel('OP');
  status(404, () => run('OP', 'open', { ticket }));
  status(403, () => run('COACH', 'cases'));
  status(401, () => run('UNKNOWN', 'cases'));
});

test('T08. Конфликт двух правок профиля. Заметка не меняет ни один внешний ответ', () => {
  const { run, owner } = teamFixture();
  const before = run('SECOND', 'profile');
  assert.equal(run('LEAD', 'editProfile', edit, 'PROFILE-1').version, before.version + 1);
  status(409, () => run('SECOND', 'editProfile', { ...edit, value: 'RU' }, 'PROFILE-1'));
  assert.equal(run('SECOND', 'profile').language, 'EN');
  const publicBefore = owner.projections();
  const created = run('OP', 'addNote', note, 'NOTE-1');
  assert.deepEqual(owner.projections(), publicBefore);
  assert.deepEqual(Object.keys(publicBefore), ['cabinet', 'reply', 'marketing', 'trainer']);
  assert.equal(created.state, 'INTERNAL');
  const audit = run('LEAD', 'audit');
  assert.ok(audit.some(e => e.field === 'language' && e.before === 1 && e.after === 2));
  assert.ok(audit.some(e => e.actor === 'SECOND' && e.status === 409));
  assert.ok(!JSON.stringify(audit).includes(note.text));
});

test('CL-05.2. Поиск ограничен видимостью, закрепление истекает, очистка охватывает все редакции', () => {
  const { run, owner } = teamFixture();
  const id = run('OP', 'addNote', note, 'N1').id;
  const query = { query: 'цену' };
  const lookup = actor => run(actor, 'notes', query);
  assert.equal(lookup('BACKUP')[0].pinned, true);
  for (const id of ['SECOND', 'OTHER', 'EXTERNAL']) assert.deepEqual(lookup(id), []);
  status(403, () => lookup('COACH'));
  status(404, () => run('SECOND', 'editNote', { id, version: 1, text: 'Правка' }, 'N2'));
  owner.advance(note.pinUntil);
  assert.equal(lookup('OP')[0].pinned, false);
  run('LEAD', 'editNote', { id, version: 1, text: 'Проверили цену.' }, 'N2');
  assert.deepEqual(lookup('OP')[0].revisions.map(v => v.actor), ['OP', 'LEAD']);
  status(403, () => run('OP', 'eraseNote', { id, version: 2 }, 'N3'));
  run('LEAD', 'eraseNote', { id, version: 2 }, 'N3');
  assert.deepEqual(lookup('OP'), []);
  assert.ok(run('OP', 'notes', { query: '' })[0].revisions.every(r => r.text === null));
  status(409, () => run('OP', 'editNote', { id, version: 3, text: 'Восстановить' }, 'N4'));
  run('OP', 'addNote', { ...note, visibility: 'STATION', pinUntil: null }, 'N5');
  assert.equal(lookup('SECOND').length, 1);
});

test('Запрещены переданный автор, контакт, произвольный канал и публикация заметки', () => {
  const { run } = teamFixture();
  for (const invalid of [{ text: 'пароль' }, { text: 'user@example.invalid' }, { text: '123' },
    { text: 'а'.repeat(281) }, { text: '' }, { author: 'LEAD' }, { station: 'OTHER' },
    { visibility: 'PUBLIC' }, { kind: 'REPLY' }]) {
    status(422, () => run('OP', 'addNote', { ...note, ...invalid }, 'N'));
  }
  assert.deepEqual(run('OP', 'notes', { query: '' }), []);
});

test('CL-05.3. Руководитель видит просроченную задачу после переназначения и ухода автора', () => {
  const { run, owner } = teamFixture();
  const { contract, observations } = exampleJourney();
  const [quote] = quoteHistory(contract, observations);
  const added = run('OP', 'addTask', task, 'WORK');
  assert.deepEqual(run('OP', 'addTask', task, 'WORK'), added);
  const queue = actor => run(actor, 'queue', { team: 'SUPPORT' });
  assert.equal(queue('OP').length, 1);
  assert.equal(queue('OP')[0].object, quote.id);
  assert.equal(queue('OP')[0].customer, contract.customer);
  const assign = { id: added.id, version: 1, assignee: 'BACKUP' };
  status(403, () => run('LEAD', 'assign', { ...assign, assignee: 'OTHER' }, 'ASSIGN'));
  run('LEAD', 'assign', assign, 'ASSIGN');
  status(409, () => run('OP', 'assign', assign, 'ASSIGN'));
  owner.signOut('OP');
  owner.advance(task.due);
  const [row] = queue('LEAD');
  assert.equal(row.overdue, true);
  assert.deepEqual(row.history.map(h => h.assignee), ['OP', 'BACKUP']);
  assert.equal(row.author, 'OP');
  assert.equal(row.assignee, 'BACKUP');
  assert.deepEqual(queue('OTHER'), []);
  status(403, () => run('BACKUP', 'queue', { team: 'STATION' }));
});

test('Задача проходит ожидание и повторное открытие, закрытие требует основания', () => {
  const { run } = teamFixture();
  const { id } = run('OP', 'addTask', task, 'CREATE');
  const move = (version, state, reason = null) =>
    run('OP', 'transition', { id, version, state, reason }, 'STEP-' + version);
  status(409, () => move(1, 'RESOLVED', 'VERIFIED'));
  move(1, 'IN_PROGRESS');
  move(2, 'WAITING');
  status(422, () => move(3, 'RESOLVED'));
  move(3, 'RESOLVED', 'VERIFIED');
  move(4, 'NEW', 'REOPENED');
  move(5, 'CANCELLED', 'DUPLICATE');
  const [last] = run('OP', 'queue', { team: 'SUPPORT' });
  assert.equal(last.state, 'CANCELLED');
  assert.equal(last.history.length, 6);
  assert.equal(last.history.at(-1).reason, 'DUPLICATE');
});

test('CL-05.4. Локальная правка защищена от импорта, контакт требует отдельного доказательства и не меняет вход', () => {
  const { run, owner } = teamFixture();
  const before = owner.projections().cabinet.login;
  for (const field of ['login', 'contactRef', 'balance', 'level', 'consent', 'limit', 'externalId']) {
    status(422, () => run('LEAD', 'editProfile', { ...edit, field }, 'E'));
  }
  status(422, () => run('LEAD', 'editProfile', { ...edit, reason: '' }, 'E'));
  status(403, () => run('SECOND', 'contact', contact, 'C'));
  status(403, () => run('LEAD', 'contact', { ...contact, contactRef: 'CONTACT-X' }, 'C'));
  run('LEAD', 'contact', contact, 'C');
  assert.equal(run('LEAD', 'profile').contactRef, 'CONTACT-B');
  assert.equal(run('SECOND', 'profile').contactRef, undefined);
  assert.equal(owner.projections().cabinet.login, before);
  status(403, () => run('LEAD', 'contact', { ...contact, version: 2 }, 'C2'));
  run('LEAD', 'editProfile', { ...edit, version: 2 }, 'E');
  assert.equal(owner.importProfile(1, 'RU'), 'STALE');
  assert.equal(owner.importProfile(2, 'RU'), 'LOCAL_OVERRIDE');
  assert.equal(run('LEAD', 'profile').language, 'EN');
  assert.ok(!JSON.stringify(run('LEAD', 'audit')).includes('PROOF-1'));
});

test('CL-05.5. Команда направляется владельцу, повтор сохраняет результат, вторая попытка с другим ключом блокируется', () => {
  for (const [action, target, ownerName] of [
    ['MOVE', 'B-402', 'SCHEDULING'], ['CANCEL', 'B-401', 'SCHEDULING'],
    ['RESTORE', 'A-7', 'ENTITLEMENTS'], ['LEVEL', 'L-42', 'PLAYER_RATINGS'],
    ['REVIEW_PAYMENT', 'PAY-1', 'CHECKOUT']
  ]) {
    const { run, owner } = teamFixture();
    const plan = run('LEAD', 'preview', { action, target });
    assert.equal(plan.chargeAllowed, false);
    assert.ok(plan.consequence && plan.before !== plan.after);
    assert.equal(owner.deliveries().length, 0);
    const ack = run('LEAD', 'confirm', confirm(plan), 'ACTION');
    assert.equal(ack.status, 202);
    assert.equal(ack.owner, ownerName);
    assert.deepEqual(run('LEAD', 'confirm', confirm(plan), 'ACTION'), ack);
    status(409, () => run('LEAD', 'confirm', confirm(plan), 'ANOTHER'));
    status(409, () => run('LEAD', 'confirm', { ...confirm(plan), reason: 'CORRECTION' }, 'ACTION'));
    assert.equal(owner.jobs().length, 1);
    assert.equal(owner.deliveries().length, 0);
    assert.equal(owner.dispatch(ack.id), owner.dispatch(ack.id));
    owner.reconcile(ack.id);
    status(409, () => run('LEAD', 'preview', { action, target }));
    assert.equal(owner.deliveries().length, 1);
  }
});

test('Отзыв, устаревший план, смена версии и чужое подтверждение блокируют отправку', () => {
  for (const change of ['permission', 'financial', 'expiry', 'version', 'actor', 'audit']) {
    const { run, owner } = teamFixture();
    const plan = run('LEAD', 'preview', { action: 'CANCEL', target: 'B-401' });
    if (change === 'permission') owner.revoke('LEAD', 'booking.cancel');
    if (change === 'financial') owner.revoke('LEAD', 'finance.approve');
    if (change === 'expiry') owner.advance(plan.until);
    if (change === 'version') owner.revise(plan.target);
    if (change === 'audit') owner.disableAudit();
    status({ permission: 403, financial: 403, expiry: 409, version: 409, actor: 404, audit: 503 }[change],
      () => run(change === 'actor' ? 'SECOND' : 'LEAD', 'confirm', confirm(plan), 'SEND'));
    assert.equal(owner.jobs().length, 0);
  }
});

test('Отложенная отправка повторно проверяет инициатора и версию перед первым вызовом владельца', () => {
  for (const change of ['permission', 'financial', 'expiry', 'version', 'logout', 'audit']) {
    const { run, owner } = teamFixture();
    const plan = run('LEAD', 'preview', { action: 'RESTORE', target: 'A-7' });
    const ack = run('LEAD', 'confirm', confirm(plan), 'DISPATCH');
    if (change === 'permission') owner.revoke('LEAD', 'benefit.restore');
    if (change === 'financial') owner.revoke('LEAD', 'finance.approve');
    if (change === 'expiry') owner.advance(plan.until);
    if (change === 'version') owner.revise(plan.target);
    if (change === 'logout') owner.signOut('LEAD');
    if (change === 'audit') owner.disableAudit();
    status({ permission: 403, financial: 403, expiry: 409, version: 409, logout: 403, audit: 503 }[change],
      () => owner.dispatch(ack.id));
    assert.equal(owner.deliveries().length, 0);
    status(409, () => owner.reconcile(ack.id));
  }
});

test('Сверка оплаты не разрешает списание, операцию Лунды или повторную выдачу права', () => {
  const { run, owner } = teamFixture();
  const preview = (action, target, actor = 'LEAD') => run(actor, 'preview', { action, target });
  status(403, () => preview('CANCEL', 'LUNDA-1'));
  status(403, () => preview('RESTORE', 'A-7', 'ACCOUNTING'));
  status(403, () => preview('MOVE', 'B-401', 'SECOND'));
  status(422, () => preview('CHARGE', 'PAY-1'));
  status(422, () => preview('ISSUE', 'PAY-1'));
  const check = preview('REVIEW_PAYMENT', 'PAY-1', 'ACCOUNTING');
  const ack = run('ACCOUNTING', 'confirm', confirm(check), 'PAY');
  owner.dispatch(ack.id);
  owner.revoke('ACCOUNTING', 'finance.review');
  status(403, () => run('ACCOUNTING', 'confirm', confirm(check), 'PAY'));
  assert.deepEqual(owner.deliveries().map(row => row.action), ['REVIEW_PAYMENT']);
});
