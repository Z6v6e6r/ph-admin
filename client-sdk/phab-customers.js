// CUP customer console. The station selects a route, never a grant.
// The server checks the current staff session and object scope for every operation.
(function () {
  'use strict';

  const states = { REVIEW: 'На проверке', LINKED: 'Связь подтверждена', GUEST: 'Гость', REVOKED: 'Связь отозвана' };
  const providers = { LUNDA: 'Лунда', VIVA: 'Viva' };
  const roles = {
    LOGIN_ACTOR: 'Владелец входа', PLAYER: 'Игрок', PAYER: 'Плательщик', BENEFICIARY: 'Получатель услуги'
  };
  const events = {
    STARTED: 'Начало операции', BOOKED: 'Запись подтверждена', CANCELLED: 'Запись отменена',
    ACTIVE_SERVICES_LIMIT_REACHED: 'Лимит активных записей', DISCOUNT_APPLIED: 'Скидка применена',
    INVALID_INPUT: 'Ошибка ввода', SLOT_TAKEN: 'Время занято', PAID: 'Оплачено',
    BANK_DECLINED: 'Отказ банка', TECHNICAL: 'Технический сбой', OUTCOME_UNKNOWN: 'Итог неизвестен'
  };
  const eventTypes = { ATTEMPT: 'Попытка', DECISION: 'Решение', FAILURE: 'Ошибка', SHOWN: 'Показано в ЛК' };

  const sourceId = value => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) ? value : null;
  const validStation = station => typeof station === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(station);
  const enabled = (station, actions) => validStation(station) && Array.isArray(actions) && actions.includes('search');
  const pilotExpired = pilot => pilot?.standing === true
    ? pilot.mode !== 'READ'
    : !['READ', 'SUPPORT'].includes(pilot?.mode) || !Number.isSafeInteger(pilot?.until) || Date.now() >= pilot.until;
  const known = (labels, key) => typeof key === 'string' && Object.hasOwn(labels, key);
  const version = value => Number.isSafeInteger(value) && value > 0;
  const denied = Symbol('denied');
  const unavailable = Symbol('unavailable');
  const conflict = Symbol('conflict');

  function check(valid) {
    if (!valid) throw new Error('CUSTOMER_RESPONSE_INVALID');
  }

  const statuses = {
    CONFIRMED: 'Подтверждено', UNCONFIRMED: 'Не подтверждено', CANCELLED: 'Отменено', WAITLIST: 'Лист ожидания',
    MOVED: 'Перенесено', ATTENDED: 'Посещение', NO_SHOW: 'Неявка', REVERSED: 'Сторнировано', COMPLETED: 'Завершено',
    OPEN: 'Открыто', IN_PROGRESS: 'В работе', WAITING_USER: 'Ждём ответ', RESOLVED: 'Решено', CLOSED: 'Закрыто',
    RECORDED: 'Зафиксировано', ACTIVE: 'Активно', EXPIRED: 'Истекло', FROZEN: 'Заморожено', PENDING: 'В ожидании',
    PAID: 'Оплачено', PAID_WITHOUT_SERVICE: 'Оплата без услуги', FAILED: 'Отказ', REFUNDED: 'Возврат',
    READY: 'Вход доступен', SUSPENDED: 'Вход приостановлен'
  };

  const channels = {
    LK1: 'ЛК1', WIDGET: 'Виджет', LK2_WEB: 'ЛК2 Web', IOS: 'iOS', ANDROID: 'Android', CUP: 'ЦУП', WORKER: 'Фоновая задача'
  };
  const categories = { TECHNICAL: 'Технический сбой', UNKNOWN: 'Неизвестный результат', BANK: 'Отказ банка',
    LIMIT: 'Ограничение тарифа', INPUT: 'Ошибка ввода', CONFLICT: 'Конфликт' };
  const owners = { ENGINEERING: 'Разработка', PAYMENTS: 'Платежи', OPERATIONS: 'Операции', SUPPORT: 'Поддержка' };
  const objects = { QUOTE: 'Расчёт', BOOKING: 'Запись', PAYMENT: 'Оплата' };
  const factTypes = { BOOKING: 'Запись', VISIT: 'Визит', PAYMENT: 'Оплата', REFUND: 'Возврат',
    TICKET: 'Обращение', LEVEL: 'Уровень', SUBSCRIPTION: 'Подписка', TOURNAMENT: 'Турнир', LOGIN: 'Вход' };
  const levels = { D: 'D', 'D+': 'D+', C: 'C', 'C+': 'C+', B: 'B', 'B+': 'B+', A: 'A' };
  const activities = { ACTIVE: 'Активны за 30 дней', INACTIVE: 'Неактивны 30 дней' };
  const directoryFields = { kind: states, provider: providers, level: levels, channel: channels, activity: activities };
  // Only validated categories survive a tab change. No query, contact, UUID or arbitrary filter name.
  const saved = new Map();

  function directoryFilters(input) {
    const values = {};
    for (const [field, labels] of Object.entries(directoryFields)) {
      if (known(labels, input[field])) values[field] = input[field];
    }
    const code = input.entitlement;
    if (typeof code === 'string' && /^(?!.*\d{10})[A-Z][A-Z0-9_-]{0,31}$/.test(code)) values.entitlement = code;
    return values;
  }

  function objectRef(value) {
    if (typeof value !== 'string') return null;
    return sourceId(value) || (/^[A-Za-z0-9][A-Za-z0-9_.\/:\-]{0,95}$/.test(value) ? value : null);
  }

  function parseFactLink(fragment) {
    if (typeof fragment !== 'string' || !fragment.startsWith('#cup-event=')) return null;
    const ids = fragment.slice('#cup-event='.length).split('.');
    return ids.length === 2 && ids.every(sourceId) ? { id: ids[0], eventId: ids[1] } : null;
  }

  function choice(title, labels) {
    const field = node('select');
    field.setAttribute('aria-label', title);
    field.add(new Option(title, ''));
    for (const [key, label] of Object.entries(labels)) field.add(new Option(label, key));
    return field;
  }

  function currency(minor) {
    if (!Number.isSafeInteger(minor)) return 'Неизвестно';
    return (minor / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽';
  }

  function number(value) {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : 'Неизвестно';
  }

  function groupEvents(items) {
    const groups = new Map();
    for (const row of items) {
      check(sourceId(row.id) && sourceId(row.objectId) && version(row.objectVersion) &&
        (row.operationId === null || sourceId(row.operationId)) && known(eventTypes, row.eventType) &&
        known(objects, row.objectType) && known(events, row.code));
      const key = row.operationId ? 'op:' + row.operationId : 'event:' + row.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [...groups.values()];
  }

  function record(data) {
    check(sourceId(data.id) && known(states, data.state) && known(providers, data.provider) &&
      version(data.version) && (data.state === 'LINKED' ? sourceId(data.userId) : data.userId === null));
    const digits = typeof data.contact === 'string' ? data.contact.replace(/\D/g, '') : '';
    return {
      id: data.id, state: data.state, provider: data.provider, version: data.version, userId: data.userId,
      name: typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 160) : 'Без имени',
      contact: digits.length >= 2 ? 'Телефон •• ' + digits.slice(-2) : 'Контакт не указан',
      updatedAt: data.updatedAt
    };
  }

  function candidates(rows) {
    check(Array.isArray(rows) && rows.length <= 100);
    const choices = new Map();
    for (const { candidate_id: id, participant } of rows) {
      check(sourceId(id) && known(roles, participant));
      if (!choices.has(id)) choices.set(id, new Set());
      choices.get(id).add(roles[participant]);
    }
    return choices;
  }

  function changeCommand(source, comparison, proof, candidate, commandKey) {
    check(sourceId(source.id) && version(source.version) && sourceId(commandKey) && sourceId(proof));
    check(comparison.version === source.version && comparison.state === source.state &&
      comparison.provider === source.provider && comparison.user_id === source.userId);
    const common = { id: source.id, version: source.version, proof, commandKey };
    if (source.state === 'REVIEW') {
      check(candidates(comparison.candidates).has(candidate));
      return Object.freeze({ ...common, action: 'confirm', candidate, reason: 'SOURCE_VERIFIED' });
    }
    check(source.state === 'LINKED' && sourceId(source.userId));
    return Object.freeze({ ...common, action: 'revoke', reason: 'WRONG_PERSON' });
  }

  async function send(fetcher, station, command, signal, restricted = false) {
    check(validStation(station));
    const headers = { 'Content-Type': 'application/json', 'X-Customer-Request': '1' };
    if (command.commandKey) headers['Idempotency-Key'] = command.commandKey;
    const response = await fetcher('/api/admin/customers/' + station + '/command', {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', referrerPolicy: 'strict-origin',
      cache: 'no-store', redirect: 'error', headers, body: JSON.stringify(command), signal
    });
    if (response.status === 401 || response.status === 403) throw denied;
    if (restricted && (response.status === 404 || response.status === 503)) throw unavailable;
    if (response.status === 409) throw conflict;
    check(response.ok);
    const result = await response.json();
    check(result?.ok === true && result.data != null);
    return result.data;
  }

  function time(value) {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return 'неизвестно';
    return new Date(value).toLocaleString('ru-RU', {
      day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
    }) + ' МСК';
  }

  function node(tag, text, cls) {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (text != null) element.textContent = text;
    return element;
  }

  function button(text, handler, cls) {
    const el = node('button', text, cls);
    el.type = 'button';
    el.addEventListener('click', handler);
    return el;
  }

  function notice(text, error = false) {
    const el = node('p', text, error ? 'warning' : 'hint');
    el.setAttribute('role', error ? 'alert' : 'status');
    return el;
  }

  function detail(label, value) {
    const el = node('div', null, 'detail');
    el.append(node('small', label), node('strong', value));
    return el;
  }

  const sections = { activities: 'Записи', sport: 'Спорт', rights: 'Абонементы', finance: 'Финансы' };
  const origins = { ...providers, CUP: 'ЦУП', LK2: 'ЛК2' };
  const serviceNames = { RENTAL: 'Аренда', PERSONAL: 'Персональное занятие', GROUP: 'Группа', GAME: 'Игра', TOURNAMENT: 'Турнир' };
  const placeStates = { CONFIRMED: 'Подтверждена', WAITLIST: 'Лист ожидания', CANCEL_PENDING: 'Ожидает отмены',
    CANCELLED: 'Отменена', MOVED: 'Перенесена' };
  const attendance = { ATTENDED: 'Был на занятии', NO_SHOW: 'Неявка', UNKNOWN: 'Нет отметки',
    RESTORED: 'Посещение восстановлено', REVERSED: 'Отметка отменена' };
  const outcomes = { WIN: 'Победа', LOSS: 'Поражение', DRAW: 'Ничья', VOID: 'Аннулировано', NOT_RECORDED: 'Результата нет' };
  const reasons = {
    ACTIVE_SERVICES_LIMIT_REACHED: 'Лимит будущих записей исчерпан',
    DISCOUNT_APPLIED: 'Льгота применена', FROZEN: 'Абонемент заморожен',
    OUTSIDE_CONTRACT: 'Дата вне срока договора', NO_FREE_VISITS: 'Нет свободных визитов',
    SOURCE_UNKNOWN: 'Сведения об остатке не подтверждены'
  };
  const discrepancies = {
    PAYMENT_UNKNOWN: 'Результат оплаты неизвестен', RECEIPT_MISSING: 'Нет чека',
    AMOUNT_MISMATCH: 'Расхождение суммы', PAID_WITHOUT_SERVICE: 'Оплата без услуги',
    ENTITLEMENT_PENDING: 'Ожидание выдачи права', REFUND_UNBOUND: 'Нет исходного платежа для возврата',
    EXCESS_REFUND: 'Сумма возврата превышает оплату', INCOMPLETE: 'Не все операции получены'
  };

  function label(map, key) {
    check(known(map, key));
    return map[key];
  }

  function reference(value) {
    check(typeof value === 'string' && /^(?:B|TRN|L|GAME|A|SUB|Z|ORDER|ORD|G|GROUP|S|RENT|C|Q|GC|I|P|R|TRY|RC|T|TICKET|PAY|REF|V)-[0-9]{1,9}$/.test(value));
    return value;
  }

  function sheet(...fields) {
    const grid = node('div', null, 'sheet');
    for (const [title, value] of fields) grid.append(detail(title, value));
    return grid;
  }

  function activityRow(entry, d) {
    check(version(d.capacity) && Number.isSafeInteger(d.occupied) && d.occupied >= 0 && d.occupied <= d.capacity);
    const held = label({ HELD: 'Занят', RELEASED: 'Освобождён' }, d.courtState);
    const service = label(serviceNames, d.service);
    entry.append(node('strong', service + ' · ' + reference(d.session)),
      node('small', time(d.start) + ' — ' + time(d.end)),
      sheet(['Запись участника', label(placeStates, d.state)], ['Явка', label(attendance, d.attendance)],
        ['Занято мест', d.occupied + ' из ' + d.capacity], ['Корт ' + reference(d.court), held]));
    if (d.movedFrom) entry.append(detail('До переноса', time(d.movedFrom)));
    if (d.state === 'CANCELLED' && d.courtState === 'HELD')
      entry.append(notice('Запись участника отменена. Корт остаётся за занятием.'));
  }

  function sportRow(entry, d) {
    const actor = label({ COACH: 'Тренер', PLAYER: 'Игрок', ADMIN: 'Администратор', SYSTEM: 'Система' }, d.actor);
    const basis = label({ GAME: 'Игра', ASSESSMENT: 'Оценка', CORRECTION: 'Корректировка', IMPORT: 'Импорт' }, d.basis);
    check(d.score === null || (typeof d.score === 'string' && /^\d{1,2}-\d{1,2}( \d{1,2}-\d{1,2}){0,4}$/.test(d.score)));
    const rating = v => Number.isFinite(v) ? v.toLocaleString('ru-RU', { maximumFractionDigits: 5 }) : 'Нет данных';
    entry.append(node('strong', label(outcomes, d.result) + (d.score ? ' · ' + d.score : '')),
      sheet(['Уровень', (d.before === null ? 'Нет данных' : label(levels, d.before)) + ' → ' + label(levels, d.after)],
        ['Рейтинг', rating(d.ratingBefore) + ' → ' + rating(d.ratingAfter)], ['Инициатор', actor],
        ['Основание', basis], ['Доставка в ЛК', d.deliveredAt ? time(d.deliveredAt) : 'Не подтверждена']));
  }

  function rightsRow(entry, d) {
    check(typeof d.product === 'string' && /^(?!.*\d{10})[A-Z][A-Z0-9_-]{0,31}$/.test(d.product) &&
      version(d.version) && typeof d.frozen === 'boolean' && Array.isArray(d.bookings) &&
      d.bookings.length <= 32 && Number.isSafeInteger(d.hidden) && d.hidden >= 0 &&
      d.used === d.bookings.length + d.hidden);
    const q = d.quote;
    if (q) {
      const result = node('div', null, q.code === 'DISCOUNT_APPLIED' ? 'compact' : 'warning');
      result.append(node('strong', reference(q.ref) + ' · ' + label(reasons, q.code)),
        node('small', 'Дата услуги · ' + time(q.start)),
        sheet(['Базовая цена', currency(q.baseMinor)], ['Цена по расчёту', currency(q.priceMinor)]));
      entry.append(result);
    }
    entry.append(node('strong', d.product + ' · Условия версии ' + d.version + (d.frozen ? ' · Заморожен' : '')),
      node('small', time(d.validFrom) + ' — ' + time(d.validUntil)),
      sheet(['Свободно визитов', number(d.free)], ['Будущие записи', number(d.used) + ' из ' + number(d.limit)],
        ['Предусмотрено', number(d.total)], ['Списано', number(d.spent)], ['Возвращено', number(d.restored)],
        ['В резерве', number(d.reserved)]));
    if (q || d.used) entry.append(node('strong', 'Записи, учтённые на этот момент'));
    if (q && d.used === 0) entry.append(notice('В расчёт не вошла ни одна запись.'));
    for (const booking of d.bookings) {
      check(version(booking.revision));
      entry.append(detail(reference(booking.ref) + ' · Редакция ' + booking.revision, time(booking.start)));
    }
    if (d.hidden) entry.append(notice('В лимите учтены записи вне доступной области · ' + d.hidden + '. Подробности скрыты.'));
  }

  function operationButton(entry, operationId, go, ref) {
    if (operationId === null || !go) return;
    check(sourceId(operationId));
    const link = button('Открыть операцию', () => go({ operationId }));
    link.setAttribute('aria-label', 'Открыть операцию · ' + ref);
    entry.append(link);
  }

  function financeRow(entry, d, go) {
    const owner = label({ FINANCE: 'Финансы', SUPPORT: 'Поддержка', LUNDA: 'Лунда' }, d.owner);
    const seller = label({ PADLHUB: 'PadlHub', LUNDA: 'Лунда' }, d.seller);
    const service = label({ ISSUED: 'Выдана', PENDING: 'В ожидании', MISSING: 'Не выдана', REVOKED: 'Отозвана' }, d.service);
    check(Array.isArray(d.flags) && Array.isArray(d.operations) && d.operations.length <= 32 &&
      Array.isArray(d.lines) && d.lines.length <= 24);
    const review = label({ OPEN: 'Требуется сверка', RESOLVED: 'Сверка завершена', CLEAR: 'Без расхождений' }, d.review);
    const state = node('div', null, d.review === 'OPEN' ? 'hot' : 'compact');
    state.append(node('strong', seller + ' · ' + review));
    for (const flag of d.flags) state.append(node('p', label(discrepancies, flag)));
    if (d.review === 'OPEN') state.append(node('p', 'Сначала проверьте расхождение. Не повторяйте списание или выдачу права.'));
    entry.append(state, sheet(['Поступления', currency(d.receivedMinor)], ['Возвраты', currency(d.refundedMinor)],
      ['Итог продавца', currency(d.netMinor)], ['Услуга', service], ['Ответственные', owner],
      ['Получатель', label({ SELF: 'Сам плательщик', OTHER: 'Другой участник' }, d.beneficiary)]));
    if (d.certificate !== null) entry.append(detail('Сертификат', reference(d.certificate)));
    for (const item of d.lines) entry.append(detail('Позиция ' + reference(item.ref),
      currency(item.priceMinor) + ' · Скидка ' + currency(item.discountMinor)));
    if (!d.operations.length) entry.append(notice('Денежных операций в доступных данных нет.'));
    for (const op of d.operations) {
      const kind = label({ CAPTURE: 'Оплата', REFUND: 'Возврат', DECLINED: 'Отказ', UNKNOWN: 'Итог неизвестен' }, op.type);
      const line = node('div', null, 'event');
      line.append(node('strong', kind + ' ' + reference(op.ref) + ' · ' + currency(op.amountMinor)),
        node('small', time(op.at) + ' · Попытка ' + reference(op.attempt)),
        node('small', op.receipt ? 'Чек ' + reference(op.receipt) : 'Чек не указан'));
      if (op.payment) line.append(node('small', 'Исходный платёж ' + reference(op.payment)));
      operationButton(line, op.operationId, go, seller + ' · ' + op.ref);
      entry.append(line);
    }
  }

  function journeyRow(action, row, go) {
    check(sourceId(row.id) && version(row.revision) && (row.operationId === null || sourceId(row.operationId)));
    const entry = node('section', null, 'group');
    const header = node('header', null, 'line');
    header.append(node('h3', reference(row.ref)), node('span', 'Редакция ' + row.revision, 'badge'));
    entry.append(header, node('small', 'Дата события · ' + time(row.occurredAt)));
    const render = { activities: activityRow, sport: sportRow, rights: rightsRow, finance: financeRow };
    label(render, action)(entry, row.data, go);
    if (action === 'rights' && go && row.data.traced === false)
      entry.append(notice('Решение по расчёту отсутствует в доступной ленте. Проверьте доставку и права на событие.', true));
    const source = node('details');
    source.append(node('summary', 'Источник · ' + label(origins, row.origin) + ' · ' + label(channels, row.channel)),
      detail('Сверка', time(row.checkedAt)), detail('ID объекта', row.id));
    entry.append(source);
    operationButton(entry, row.operationId, go, row.ref + ' · Редакция ' + row.revision);
    return entry;
  }

  function existingJourney(action, rows) {
    const kinds = { activities: ['BOOKING', 'VISIT', 'TOURNAMENT'], sport: ['LEVEL', 'TOURNAMENT'],
      rights: ['SUBSCRIPTION'], finance: ['PAYMENT', 'REFUND'] };
    const limits = {
      activities: 'Нет полной истории изменений мест и занятости корта. Запись сама по себе не подтверждает явку.',
      sport: 'Могут отсутствовать результат, причина изменения уровня и подтверждение доставки в ЛК.',
      rights: 'Остаток указан на дату сверки. Состав ограничений и расчёт цены могут отсутствовать.',
      finance: 'Полная цепочка операций и чеков недоступна. Эти суммы могут повторять сведения заказов.'
    };
    check(Array.isArray(rows) && rows.length <= 20);
    const block = node('details', null, 'compact');
    block.append(node('summary', 'Из сводки · без подробной сверки'), notice(label(limits, action), true));
    for (const row of rows) {
      check(sourceId(row.id) && label(kinds, action).includes(row.kind));
      const text = [label(statuses, row.status)];
      if (row.kind === 'LEVEL' && row.level !== null) text.push(label(levels, row.level));
      if (row.kind === 'SUBSCRIPTION') {
        if (typeof row.entitlement === 'string' && /^(?!.*\d{10})[A-Z][A-Z0-9_-]{0,31}$/.test(row.entitlement))
          text.push(row.entitlement);
        text.push('Остаток на дату сверки · ' + number(row.remaining));
      }
      if (action === 'finance')
        text.push(label({ PADLHUB: 'PadlHub', LUNDA: 'Лунда' }, row.seller), currency(row.amountMinor));
      const ref = row.ref === null ? row.id : reference(row.ref);
      const item = detail(label(factTypes, row.kind) + ' · ' + ref, text.join(' · '));
      item.append(node('small', time(row.occurredAt) + ' · ' + label(origins, row.origin) + ' · ' + label(channels, row.channel)),
        node('small', 'Сверка · ' + time(row.checkedAt)));
      block.append(item);
    }
    return block;
  }

  function journeyPage(action, response, go, seen) {
    check(known(sections, action) && Array.isArray(response.items) && response.items.length <= 6 &&
      typeof response.partial === 'boolean' &&
      (response.next === null || (typeof response.next === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(response.next) &&
        response.items.length && !seen.has(response.next))));
    return response.items.map(row => journeyRow(action, row, go));
  }

  // Static template only. Provider values and search terms never enter an HTML string.
  const layout = `<style>
    :host{display:block;container-type:inline-size;font:15px/1.45 system-ui,sans-serif;color:#14253b;
      --line:#dce4ef;--muted:#52647a;--blue:#174ec1;--tint:#edf3ff}
    *{box-sizing:border-box;min-width:0;overflow-wrap:anywhere}
    [hidden]{display:none!important}
    h2,h3,p{margin:0}h2{font-size:23px;letter-spacing:-.6px}h3{font-size:18px}
    small,.hint{display:block;color:var(--muted);font-size:13px;font-weight:400}
    .work label{display:grid;min-width:0;gap:6px;font-size:14px}
    .work input,.work select{min-width:0}.work form{padding:14px;border:1px solid var(--line);border-radius:11px}
    [hidden]{display:none!important}.analytics-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
    @container(max-width:980px){.analytics-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}
    .analytics-metrics .metric small:last-child{margin:6px 0 0;font-size:12px}
    .work .fields{align-items:end}.work p{overflow-wrap:anywhere}
    input,button,select{font:inherit;font-size:14px;color:inherit;min-height:42px;border-radius:8px;
      background:white;border:1px solid #c3d0e1;padding:9px 12px;max-width:100%}
    input,select{width:100%}input[type=checkbox],input[type=radio]{width:18px;min-height:auto;flex:none;height:18px}
    button,select,input[type=checkbox],input[type=radio]{cursor:pointer}
    button{font-weight:600}button:hover,button[aria-pressed=true]{color:var(--blue);background:var(--tint);border-color:#9bbaff}
    button:disabled{opacity:.62;cursor:default}button.primary{color:white;background:var(--blue);border-color:var(--blue)}
    button.danger{color:#fff;background:#a32718;border-color:#a32718}
    :focus-visible{outline:3px solid #3467c8;outline-offset:3px}
    .bar,.line,.tabs,.fields,.pager,.choice{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .bar{margin-bottom:14px;justify-content:space-between}.bar strong{font-size:18px}.bar small{display:inline}
    .grid{display:grid;grid-template-columns:minmax(300px,28%) minmax(0,1fr);gap:16px;align-items:start}
    aside,article,.locked{background:white;border:1px solid var(--line);border-radius:13px;padding:18px}
    .stack,article,.list,form{display:grid;gap:14px}.list{gap:6px;max-height:58vh;overflow:auto;padding:6px;margin:-6px}
    .fields>*{flex:1 1 105px}.tabs{gap:6px}.tabs button{flex:1 1 auto;padding:8px}
    .person,.choice{padding:12px;border:1px solid var(--line);border-radius:9px;text-align:left;width:100%}
    .person{display:grid;gap:4px;font-size:15px}.choice{flex-wrap:nowrap;cursor:pointer}
    .badge{font-size:13px;font-weight:650;color:#0b5c53;background:#e1f6ed;border-radius:6px;padding:5px 9px}
    .review,.warning{background:#fff7e6;color:#783c00}.warning{padding:12px;border-radius:8px}
    .detail{padding:10px 0;border-bottom:1px solid var(--line)}.detail strong{font-size:14px;font-weight:550}
    .pager{justify-content:space-between}
    fieldset{margin:0;padding:0;border:0}legend{font-weight:650;margin-bottom:8px}
    .back{display:none}.event{border-left:3px solid #c9dafa;padding:5px 12px;display:grid;gap:5px}
    .locked{display:grid;gap:14px;justify-items:start}
    details{min-width:0}summary{cursor:pointer;color:var(--blue);font-weight:600;padding:4px 0}
    summary:focus-visible,a:focus-visible{outline:3px solid #3467c8;outline-offset:3px}
    details[open]>summary{margin-bottom:10px}a{color:var(--blue);text-decoration:underline}
    .sheet{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:10px}
    .metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,140px),1fr));gap:10px}
    .metric{text-align:left;font-size:21px;padding:12px;border:1px solid var(--line);border-radius:9px}
    .metric small{margin-bottom:5px}.metric strong{letter-spacing:-.4px}
    .group{border:1px solid var(--line);border-radius:10px;padding:14px;display:grid;gap:12px}
    .group .event+.event{border-top:1px solid var(--line);padding-top:12px}
    .bar .badge{font-size:13px}.event .detail{padding:4px 0;border:none}
    .compact{background:#f6f9ff;border-radius:10px;padding:12px}
    .hot{background:#fff0eb;color:#802e19;border-radius:9px;padding:14px}
    .hot small{color:#813713}.line>.hint{flex:1}
    .filters{display:grid;gap:10px}.filters input,.filters select{font-size:14px}
    .facts{display:grid;gap:10px}.facts>.line{border-bottom:1px solid var(--line);padding:10px 0}
    .facts>.line>div{flex:1 1 168px}.facts>.line:last-child{border-bottom:none}
    @container(max-width:740px){
      .grid{display:block}.grid.show aside,.grid:not(.show) article{display:none}
      .back{display:inline-block;justify-self:start}aside,article{padding:13px}
      button,select,input{font-size:16px;min-height:44px}.list{max-height:none}.bar{gap:6px}
      h2{font-size:21px}.tabs button{font-size:14px}
    }
  </style>
  <div class="bar"><div><strong>Клиенты</strong>　<small data-station></small></div></div>
  <div class="grid">
    <aside class="stack">
      <nav class="tabs" aria-label="Режим списка"><button data-search>Реестр</button><button data-queue>На проверке</button></nav>
      <form autocomplete="off">
        <input aria-label="Поиск клиентов" placeholder="Имя, контакт, ID или номер" type="search" maxlength="120" spellcheck="false">
        <div class="fields"><select aria-label="Статус связи"><option value="">Все статусы</option></select>
        <select aria-label="Источник"><option value="">Все источники</option></select></div>
        <small>Бронь, заказ, обращение или операция</small>
        <details><summary>Другие фильтры</summary><div data-extra class="filters"></div></details>
        <div class="fields"><button class="primary">Найти</button><button type="reset">Сбросить</button></div>
      </form>
      <div class="stack" data-results></div>
    </aside>
    <article aria-label="Карточка клиента"></article>
  </div>`;

  function mount(host, options = {}) {
    const { station, onReturn, initialId } = options;
    if (!enabled(station, options.actions)) return null;
    const actions = new Set(options.actions);
    const restricted = actions.has('directoryOnly');
    const pilot = options.pilot;
    const expired = () => restricted && pilotExpired(pilot);
    if (initialId != null && (!sourceId(initialId) || !actions.has('card'))) return null;
    const fetcher = options.fetch || window.fetch.bind(window);
    const container = node('div');
    host.appendChild(container);
    const root = container.attachShadow({ mode: 'open' });
    root.innerHTML = layout;
    const get = selector => root.querySelector(selector);
    const grid = get('.grid');
    const form = get('form');
    const [kind, provider] = form.querySelectorAll('select');
    const query = get('input');
    const results = get('[data-results]');
    const article = get('article');
    const search = get('[data-search]');
    const queue = get('[data-queue]');
    queue.hidden = !actions.has('queue');
    get('[data-station]').textContent = 'Станция · ' + station;

    for (const [select, labels] of [[kind, states], [provider, providers]]) {
      for (const [value, label] of Object.entries(labels)) select.add(new Option(label, value));
    }
    const inputs = {
      kind, provider,
      level: choice('Все уровни', levels),
      channel: choice('Все каналы', channels),
      activity: choice('Любая активность', activities),
      entitlement: node('input')
    };
    const entitlement = inputs.entitlement;
    entitlement.placeholder = 'Код права, например START';
    entitlement.setAttribute('aria-label', 'Код права');
    entitlement.maxLength = 32;
    entitlement.pattern = '(?!.*\\d{10})[A-Za-z][A-Za-z0-9_\\-]{0,31}';
    entitlement.autocomplete = 'off';
    const extra = get('[data-extra]');
    const status = notice('');
    const readFilters = () => directoryFilters(Object.fromEntries(
      Object.entries(inputs).map(([field, input]) => [field, input.value.toUpperCase()])
    ));
    const restore = button('Применить', () => {
      const values = saved.get(station);
      if (!values) return;
      query.value = '';
      for (const [field, input] of Object.entries(inputs)) input.value = values[field] || '';
      status.textContent = 'Применён сохранённый фильтр';
      resetPage();
    });
    restore.disabled = !saved.has(station);
    const save = button('Запомнить', () => {
      if (!entitlement.reportValidity()) return;
      const values = readFilters();
      // Never retain an arbitrary numeric string that could be a phone number.
      if (values.entitlement && (!/[A-Z]/.test(values.entitlement) || /\d{7}/.test(values.entitlement))) {
        status.textContent = 'Для сохранения нужен буквенный код продукта без длинных номеров.';
        return;
      }
      saved.set(station, values);
      restore.disabled = false;
      status.textContent = 'Сохранено в этой вкладке без строки поиска';
    });
    const tools = node('div', null, 'fields');
    tools.append(save, restore);
    extra.append(inputs.level, inputs.channel, inputs.activity, entitlement, tools, status);
    if (actions.has('directoryOnly')) {
      get('form details').hidden = true;
      query.placeholder = 'Имя, контакт или ID клиента';
      get('form small').textContent = 'Пилот · поиск по клиенту или ID источника. Номера платежей и операций недоступны.';
    } else if (objectRef(options.initialReference)) query.value = options.initialReference;
    if (typeof onReturn === 'function') get('.bar').append(button('← ' + (options.returnLabel || 'В диалог'), onReturn));

    if (actions.has('taskQueue') && actions.has('tasks') && actions.has('card'))
      get('.bar').append(button('Очередь команды', () => teamQueue()));
    const canAutomate = ['automationList','search','card','events','finance','rights','tasks','taskQueue'].every(a => actions.has(a));
    if (canAutomate) get('.bar').append(button('Автоматизации', () => automations()));
    const canAnalyze = ['analytics','finance','activities','events','lunda','search','card'].every(a => actions.has(a));
    if (canAnalyze) get('.bar').append(button('Аналитика', () => analytics()));
    if (actions.has('diagnostics')) get('.bar').append(button('Диагностика станции', diagnostics));
    const requests = new Map();
    let destroyed = false;
    let blocked = false;
    let writing = false;
    let uncertain = false;
    let selected = null;
    let queueMode = false;
    let page = 0;
    let cursors = [null];
    let searchTimer;
    let expiryTimer;
    let sessionChannel;

    // Local cleanup only. Each command still needs the live server grant.
    function checkExpiry() {
      if (!restricted || destroyed || blocked) return;
      clearTimeout(expiryTimer);
      if (expired()) return lock();
      if (pilot?.standing === true) return;
      expiryTimer = setTimeout(checkExpiry, Math.min(2147483647, pilot.until - Date.now()));
    }

    function stopExpiry() {
      if (sessionChannel) {
        sessionChannel.close();
        sessionChannel = null;
      }
      clearTimeout(expiryTimer);
      window.removeEventListener('focus', checkExpiry);
      window.removeEventListener('blur', lock);
    }

    function clearPending() {
      clearTimeout(searchTimer);
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    }

    function lock(message) {
      stopExpiry();
      clearPending();
      blocked = true;
      selected = null;
      form.reset();
      cursors = [];
      results.replaceChildren();
      article.replaceChildren();
      if (restricted) get('.bar').replaceChildren(get('.bar > div'));
      grid.inert = false;
      grid.className = 'locked';
      grid.replaceChildren(notice(typeof message === 'string' ? message :
        'Нет доступа к разделу или объекту. Проверьте станцию и права сотрудника.', true));
    }

    // Only the active view may consume a result. Navigation never resubmits a write.
    async function run(command, success, failure, section) {
      if (destroyed || blocked || writing || uncertain) return;
      if (!section) clearPending();
      else requests.get(section)?.abort();
      if (expired() || !actions.has(command.action)) return lock();
      const controller = new AbortController();
      requests.set(section, controller);
      const timer = setTimeout(() => controller.abort(), 15000);
      writing = !!command.commandKey;
      grid.inert = writing;
      let result;
      let error;
      try {
        result = await send(fetcher, station, command, controller.signal, restricted);
      } catch (reason) {
        error = reason;
      } finally {
        clearTimeout(timer);
      }
      if (destroyed || blocked || requests.get(section) !== controller) return;
      requests.delete(section);
      writing = false;
      grid.inert = false;
      if (restricted && error === unavailable) return lock(command.commandKey
        ? 'Раздел недоступен. Результат действия неизвестен. Сверьте его перед повтором.'
        : 'Раздел недоступен. Данные скрыты. Проверьте доступ и обновите панель.');
      if (expired() || error === denied) return lock();
      try {
        if (error || controller.signal.aborted) throw new Error();
        success(result);
      } catch {
        failure(error);
      }
    }

    function failure(target, retry) {
      target.replaceChildren(notice('Не удалось получить данные. Попробуйте ещё раз.', true),
        button('Повторить', retry));
    }

    function emptyCard() {
      selected = null;
      grid.classList.remove('show');
      article.replaceChildren(node('h2', 'Выберите клиента'),
        notice('Сверьте источник и ID. Совпадение имени или телефона не подтверждает связь.'));
    }

    function back() {
      if (writing || uncertain || blocked || destroyed) return;
      clearPending();
      const active = get('.person[aria-pressed=true]');
      emptyCard();
      if (!get('.list')) return loadPage();
      if (active) active.setAttribute('aria-pressed', 'false');
      (active || search).focus();
    }

    function showResults(data) {
      const records = queueMode ? data : data.items;
      check(Array.isArray(records) && records.length <= (queueMode ? 50 : 30));
      const next = queueMode ? records.length === 50 ? records[49].source_id : null : data.next;
      check((next === null || sourceId(next)) && (queueMode || Number.isSafeInteger(data.total)));
      const list = node('div', null, 'list');
      for (const row of records) {
        const c = queueMode ? { id: row.source_id, version: row.version } : record(row);
        check(sourceId(c.id) && version(c.version));
        const canOpen = actions.has(queueMode ? 'compare' : 'card');
        const title = queueMode ? (canOpen ? 'Сверить связь' : 'На проверке') : c.name;
        const entry = canOpen ? button(title, () => open(c.id, queueMode), 'person') : node('div', title, 'person');
        entry.dataset.id = c.id;
        entry.setAttribute('aria-pressed', 'false');
        if (!queueMode) entry.append(node('small', providers[c.provider] + ' · ' + states[c.state] + ' · ' + c.contact));
        entry.append(node('small', c.id));
        list.append(entry);
      }
      const pager = node('div', null, 'pager');
      if (page) pager.append(button('← Назад', () => { page--; loadPage(); }));
      if (next) pager.append(button('Дальше →', () => { cursors[++page] = next; loadPage(); }));
      const summary = records.length
        ? (queueMode ? 'На этой странице ' + records.length : 'Найдено ' + data.total) + ' · Страница ' + (page + 1)
        : queueMode ? 'Спорных связей на странице нет' : 'Совпадений нет';
      results.replaceChildren(notice(summary), list, pager);
    }

    function loadPage() {
      if (blocked || destroyed || writing) return;
      emptyCard();
      form.hidden = queueMode;
      queue.setAttribute('aria-pressed', String(queueMode));
      search.setAttribute('aria-pressed', String(!queueMode));
      const command = queueMode ? { action: 'queue' } : { action: 'search', query: query.value.trim() };
      if (!queueMode) {
        if (!entitlement.checkValidity()) {
          clearPending();
          results.replaceChildren(notice('Начните код права с латинской буквы. Номера телефонов недопустимы.', true));
          return;
        }
        Object.assign(command, readFilters());
      }
      if (cursors[page]) command.after = cursors[page];
      results.replaceChildren(notice('Загружаем список…'));
      return run(command, showResults, () => failure(results, loadPage));
    }

    function resetPage(review = false) {
      page = 0;
      cursors = [null];
      queueMode = review;
      return loadPage();
    }

    function showChanges(target, source, comparison) {
      const confirm = source.state === 'REVIEW';
      const choices = candidates(comparison.candidates);
      if (!actions.has(confirm ? 'confirm' : 'revoke')) {
        target.append(notice('Только просмотр.'));
        if (confirm) {
          for (const [id, participants] of choices) target.append(detail([...participants].join(' · '), id));
        }
        return;
      }
      if (confirm && !choices.size) {
        target.append(notice('Подтверждённых кандидатов нет. Нужна проверка источника.'));
        return;
      }
      const editor = node('form');
      editor.autocomplete = 'off';
      const fieldset = node('fieldset', null, 'stack');
      if (confirm) {
        fieldset.append(node('legend', 'Выберите кандидата после проверки источника'));
        for (const [id, participants] of choices) {
          const label = node('label', null, 'choice');
          const radio = node('input');
          radio.type = 'radio';
          radio.required = true;
          radio.name = 'candidate';
          radio.value = id;
          label.append(radio, detail([...participants].join(' · '), id));
          fieldset.append(label);
        }
      } else {
        fieldset.append(notice('Отзыв разорвёт связь с профилем. История источника сохранится.', true));
      }
      const proof = node('input');
      proof.required = true;
      proof.spellcheck = false;
      proof.maxLength = 36;
      proof.placeholder = 'UUID подтверждающего документа';
      proof.setAttribute('aria-label', 'ID доказательства');
      const acknowledgement = node('label', null, 'choice');
      const accepted = node('input');
      accepted.type = 'checkbox';
      accepted.required = true;
      acknowledgement.append(accepted, document.createTextNode(confirm
        ? 'Проверил источник и личность выбранного клиента' : 'Проверил, что связь ведёт к другому человеку'));
      const submit = node('button', confirm ? 'Подтвердить связь' : 'Отозвать связь', confirm ? 'primary' : 'danger');
      submit.type = 'submit';
      const feedback = node('div');
      fieldset.append(detail('Основание', confirm ? 'Источник проверен' : 'Ошибка сопоставления'),
        node('strong', 'ID доказательства'), proof, acknowledgement, submit, feedback);
      fieldset.addEventListener('input', event => {
        if (event.target !== accepted) accepted.checked = false;
      });
      editor.append(fieldset);
      editor.addEventListener('submit', event => {
        event.preventDefault();
        if (writing || blocked || destroyed || !editor.isConnected || !accepted.checked) return;
        const value = proof.value.trim().toLowerCase();
        if (!sourceId(value)) {
          feedback.replaceChildren(notice('Укажите корректный UUID доказательства.', true));
          proof.focus();
          return;
        }
        let command;
        try {
          const candidate = editor.querySelector('input:checked[type=radio]')?.value;
          command = changeCommand(source, comparison, value, candidate, window.crypto.randomUUID());
        } catch {
          feedback.replaceChildren(notice('Команда не подготовлена. Сверьте данные повторно.', true));
          return;
        }
        proof.value = '';
        const write = () => {
          target.replaceChildren(notice('Ожидаем подтверждение сервера…'));
          run(command, data => {
            check(data.version === command.version + 1);
            // The receipt confirms this version only. Discard old ownership and reload the current state separately.
            selected = null;
            results.replaceChildren(button('Обновить список', () => resetPage(queueMode)));
            article.replaceChildren(notice((confirm ? 'Связь подтверждена' : 'Связь отозвана') +
              ' · Версия ' + data.version + '. Сверьте актуальное состояние связи.'));
            if (actions.has('card')) article.append(button('Открыть карточку', () => open(source.id)));
            article.append(button('К списку', () => resetPage(queueMode)));
            article.querySelector('button').focus();
          }, () => {
            target.replaceChildren(notice('Результат неизвестен. Повтор использует тот же ключ операции.', true),
              button('Повторить операцию', write), button('Сверить состояние', () => open(source.id, true)));
          });
        };
        write();
      });
      target.append(editor);
    }

    function renderComparison(target, id, result, card) {
      const source = record({
        id, state: result.state, provider: result.provider, version: result.version, userId: result.user_id
      });
      if (card && (source.version !== card.version || source.state !== card.state ||
          source.userId !== card.userId || source.provider !== card.provider)) {
        article.replaceChildren(notice('Связь изменилась. Откройте свежую карточку.', true),
          button('Обновить карточку', () => open(id)), button('К списку', back));
        return;
      }
      check(['PROFILE', 'GUEST'].includes(result.kind));
      target.replaceChildren(detail('Тип источника', result.kind === 'PROFILE' ? 'Профиль' : 'Гость'),
        detail('Источник и версия', providers[source.provider] + ' · ' + source.version),
        detail('Состояние', states[source.state]));
      if (source.userId) target.append(detail('Связанный профиль', source.userId));
      if (source.state === 'REVIEW' || source.state === 'LINKED') showChanges(target, source, result);
      else target.append(notice('Изменение связи сейчас недоступно.'));
    }

    function overview(section, c, receivedAt, level, goOperation) {
      const identity = node('div', null, 'sheet');
      identity.append(detail('ID клиента', c.userId || 'Связь не подтверждена'), detail('ID источника', c.id),
        detail('Изменение связи', time(c.updatedAt)), detail('Карточка получена', receivedAt));
      if (restricted && pilot?.mode === 'READ') {
        const access = pilot.standing === true ? 'Только чтение. Срок доступа не ограничен. '
          : 'Только чтение до ' + time(new Date(pilot.until).toISOString()) + '. ';
        section.replaceChildren(notice(access +
          'Доступны поиск и карточка. Записи, платежи и обращения в этом режиме не показаны.'), identity);
        return;
      }
      section.replaceChildren(identity);
      if (c.state === 'REVIEW' && actions.has('compare')) section.append(notice('Проверьте кандидатов во вкладке «Связь».', true));
      if (!c.userId || !(actions.has('overview') || actions.has('facts'))) return;

      const range = node('div', null, 'line');
      const summary = node('div', null, 'stack');
      const facts = node('div', null, 'stack');
      const days = node('select');
      days.setAttribute('aria-label', 'Период сводки');
      for (const n of [7, 30, 90]) days.add(new Option('За ' + n + ' дней', String(n)));
      days.value = '30';
      range.append(node('h3', 'Показатели на станции'), days);
      section.replaceChildren(range, summary, identity, facts);

      const selection = choice('Все факты', { ...factTypes, MONEY: 'Поступления PadlHub' });
      const entries = node('div', null, 'facts');
      let pageData;
      function displayFacts() {
        if (!pageData) return;
        const { items, truncated } = pageData;
        const rows = items.filter(row => selection.value === 'MONEY'
          ? row.seller === 'PADLHUB' && ['PAYMENT', 'REFUND'].includes(row.kind)
          : !selection.value || row.kind === selection.value);
        entries.replaceChildren();
        if (!rows.length) entries.append(notice('В доступной выборке фактов нет.'));
        for (const row of rows) {
          check(sourceId(row.id) && known(factTypes, row.kind));
          const entry = node('div', null, 'line');
          const body = node('div');
          body.append(node('strong', factTypes[row.kind] + (objectRef(row.ref) ? ' · ' + row.ref : '')),
            node('small', time(row.occurredAt) + (known(channels, row.channel) ? ' · ' + channels[row.channel] : '')));
          if (known(statuses, row.status)) body.append(node('span', statuses[row.status]));
          if (['LUNDA', 'PADLHUB'].includes(row.seller)) {
            const seller = row.seller === 'LUNDA' ? 'Лунда' : 'PadlHub';
            body.append(node('strong', ' · ' + seller + ' · ' + currency(row.amountMinor)));
          }
          if (row.kind === 'LEVEL' && known(levels, row.level)) body.append(node('strong', ' · ' + row.level));
          if (row.kind === 'SUBSCRIPTION') body.append(node('small', 'Остаток · ' + number(row.remaining)));
          const more = node('details');
          more.append(node('summary', 'Сведения об источнике'), node('small', 'ID · ' + row.id),
            node('small', 'Сверка · ' + time(row.checkedAt)));
          if (['CUP', 'LK2', 'VIVA', 'LUNDA'].includes(row.origin)) more.append(node('small', row.origin));
          body.append(more);
          entry.append(body);
          if (row.kind === 'TICKET' && actions.has('incidents')) {
            entry.append(button('Разобрать обращение', () => goOperation({ ticketId: row.id })));
          }
          entries.append(entry);
        }
        if (truncated) entries.append(notice('Показана часть фактов. Сократите период для сверки.', true));
      }

      function summaryView(data) {
        const metrics = node('div', null, 'metrics');
        const dates = node('div', null, 'sheet');
        const right = node('div', null, 'sheet compact');
        level.textContent = known(levels, data.level) ? 'Уровень ' + data.level : 'Текущий уровень не подтверждён';
        level.hidden = false;
        summary.replaceChildren();
        if (data.priority === 'PAID_WITHOUT_SERVICE' || data.priority === 'BOOKING_UNCONFIRMED') {
          const issue = node('div', null, 'hot line');
          const unpaid = data.priority === 'PAID_WITHOUT_SERVICE';
          issue.append(node('strong', unpaid ? 'Оплата без услуги' : 'Запись не подтверждена'));
          if (actions.has('facts')) issue.append(button('Проверить факты', () => jump(unpaid ? 'PAYMENT' : 'BOOKING')));
          summary.append(issue);
        }
        function jump(type) {
          selection.value = type;
          displayFacts();
          const focus = selection.isConnected ? selection : facts;
          focus.tabIndex = focus === facts ? -1 : 0;
          focus.focus();
        }
        for (const [label, value, type] of [
          ['Визиты', number(data.visits), 'VISIT'], ['Записи', number(data.bookings), 'BOOKING'],
          ['PadlHub за вычетом возвратов', currency(data.paidMinor), 'MONEY'],
          ['Открытые обращения', number(data.openTickets), 'TICKET']
        ]) {
          const metric = actions.has('facts') ? button('', () => jump(type), 'metric') : node('div', null, 'metric');
          metric.append(node('small', label), node('strong', value));
          metrics.append(metric);
        }
        dates.append(detail('Первый визит', time(data.firstVisit)), detail('Последний визит', time(data.lastVisit)),
          detail('Последний вход', time(data.lastLogin)), detail('Ближайшая запись', time(data.nextBooking)));
        const access = data.loginReady === true ? 'Доступен' : data.loginReady === false ? 'Недоступен' : 'Неизвестно';
        right.append(detail('Вход в ЛК', access), detail('Тип права', directoryFilters(data).entitlement || 'Неизвестно'),
          detail('Остаток визитов', number(data.remaining)));
        summary.append(metrics, dates, right);
        if (data.viva !== 'OK') summary.append(notice(data.viva === 'STALE'
          ? 'Сведения Viva устарели. Перед использованием проверьте остаток.'
          : 'Актуальные сведения Viva недоступны. Показаны местные данные.', true));
        summary.append(node('small', 'Последний факт · ' + time(data.asOf) + '　 Сверка · ' + time(data.checkedAt)));
      }
      function readSummary() {
        summary.replaceChildren(notice('Загружаем сводку…'));
        level.hidden = true;
        run({ action: 'overview', id: c.userId, days: Number(days.value) }, summaryView,
          () => failure(summary, readSummary), 'overview');
      }
      function readFacts() {
        pageData = null;
        facts.replaceChildren(notice('Загружаем факты…'));
        run({ action: 'facts', id: c.userId, days: Number(days.value) }, data => {
          check(Array.isArray(data.items) && data.items.length <= 100 && typeof data.truncated === 'boolean');
          pageData = data;
          const header = node('div', null, 'line');
          header.append(node('h3', 'Исходные факты'), selection);
          facts.replaceChildren(header, entries);
          displayFacts();
        }, () => failure(facts, readFacts), 'facts');
      }
      selection.addEventListener('change', displayFacts);
      function load() {
        if (actions.has('overview')) readSummary();
        if (actions.has('facts')) readFacts();
      }
      days.addEventListener('change', load);
      load();
    }

    function timeline(target, c, initial = {}) {
      const form = node('form', null, 'compact');
      form.autocomplete = 'off';
      const dates = node('div', null, 'fields');
      const from = node('input');
      const to = node('input');
      for (const [input, text] of [[from, 'С даты · МСК'], [to, 'По дату · МСК']]) {
        input.type = 'date';
        const label = node('label', text, 'hint');
        label.append(input);
        dates.append(label);
      }
      const fields = node('div', null, 'fields');
      const objectType = choice('Все категории', objects);
      const channel = choice('Все каналы', channels);
      const code = choice('Все результаты', events);
      fields.append(objectType, channel, code);
      const key = node('input');
      key.placeholder = 'UUID операции';
      key.maxLength = 36;
      key.setAttribute('aria-label', 'UUID операции');
      key.spellcheck = false;
      key.value = initial.operationId || '';
      const controls = node('div', null, 'fields');
      const apply = node('button', 'Обновить ленту', 'primary');
      apply.type = 'submit';
      controls.append(apply, button('Без фильтров', () => timeline(target, c)));
      form.append(dates, fields, key, controls);
      const body = node('div', null, 'stack');
      target.replaceChildren(form, body);

      function step(row) {
        const part = node('div', null, 'event');
        part.append(node('small', time(row.occurredAt) +
          (known(channels, row.channel) ? ' · ' + channels[row.channel] : '')),
          node('strong', eventTypes[row.eventType] + ' · ' + events[row.code]));
        const tags = [];
        if (row.retry === true) tags.push('Повтор');
        if (row.late === true) tags.push('Позднее поступление');
        if (row.correction === true) tags.push('Исправление');
        if (row.shown === true) tags.push('Показ подтверждён');
        if (row.shown === false) tags.push('Показ не подтверждён');
        if (tags.length) part.append(node('small', tags.join(' · ')));
        const more = node('details');
        more.append(node('summary', 'Сведения о факте'), detail('ID факта', row.id),
          detail(objects[row.objectType] + ' · версия ' + row.objectVersion, row.objectId));
        if (known(roles, row.participant)) more.append(detail('Роль', roles[row.participant]));
        if (sourceId(row.requestId)) more.append(detail('Попытка', row.requestId));
        if (row.receivedAt) more.append(detail('Получено', time(row.receivedAt)));
        if (['NODE_RED', 'LK2_API', 'CUP', 'WORKER', 'DISPLAY'].includes(row.source)) {
          more.append(detail('Источник', row.source));
        }
        if (typeof row.appVersion === 'string' && /^(UNKNOWN|\d{1,4}(\.\d{1,4}){2})$/.test(row.appVersion)) {
          more.append(detail('Версия ЛК', row.appVersion));
        }
        if (['ru-RU', 'en-US'].includes(row.locale)) more.append(detail('Язык', row.locale));
        if (sourceId(row.decisionId)) more.append(detail('Решение', row.decisionId));
        const link = node('a', 'Ссылка на факт');
        link.href = window.location.pathname + '#cup-event=' + c.id + '.' + row.id;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        part.append(more, link);
        return part;
      }

      function load(filters, after) {
        const command = { action: 'events', id: c.userId };
        if (Object.keys(filters).length) command.filters = filters;
        if (after) command.after = after;
        body.replaceChildren(notice('Загружаем ленту…'));
        run(command, data => {
          check(Array.isArray(data.items) && data.items.length <= 50 &&
            (data.next === null || (typeof data.next === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(data.next))));
          const groups = groupEvents(data.items);
          body.replaceChildren(notice(groups.length
            ? 'Событий на странице · ' + data.items.length + '. Группировка по доступным операциям.'
            : filters.operationId ? 'События этой операции не поступили или недоступны. Сверьте данные с источником.'
              : 'Доступных событий не найдено.'));
          for (const rows of groups) {
            const block = node('section', null, 'group');
            const operation = rows[0].operationId;
            if (operation) {
              const header = node('div', null, 'line');
              header.append(node('h3', objects[rows[0].objectType]));
              if (filters.operationId !== operation || Object.keys(filters).length > 1) {
                header.append(button('Вся операция', () => timeline(target, c, { operationId: operation })));
              }
              block.append(header, node('small', 'ID операции · ' + operation));
            }
            for (const row of rows) block.append(step(row));
            body.append(block);
          }
          if (after) body.append(button('К началу ленты', () => load(filters)));
          if (data.next) body.append(button('Ранее →', () => load(filters, data.next)));
        }, () => failure(body, () => load(filters, after)));
      }

      form.addEventListener('submit', event => {
        event.preventDefault();
        clearPending();
        const filters = {};
        if (channel.value) filters.channel = channel.value;
        if (objectType.value) filters.objectType = objectType.value;
        if (code.value) filters.code = code.value;
        if (key.value.trim()) {
          const id = sourceId(key.value.trim().toLowerCase());
          if (!id) return body.replaceChildren(notice('Проверьте UUID операции.', true));
          filters.operationId = id;
        }
        const start = value => Date.parse(value + 'T00:00:00+03:00');
        if ([from.value, to.value].some(value => value && !Number.isFinite(start(value)))) {
          return body.replaceChildren(notice('Проверьте даты периода.', true));
        }
        if (from.value) filters.from = new Date(start(from.value)).toISOString();
        if (to.value) filters.to = new Date(start(to.value) + 86400000).toISOString();
        if (filters.from && filters.to && filters.to <= filters.from) {
          return body.replaceChildren(notice('Начало периода не может быть позже его окончания.', true));
        }
        load(filters);
      });
      load(initial);
    }

    function coverageMetrics(data) {
      const metrics = node('div', null, 'sheet compact');
      for (const [key, label] of [['operations', 'Операции'], ['attempts', 'Попытки'], ['decisions', 'Решения'],
        ['shown', 'Показы'], ['missingDecision', 'Без решения'], ['missingAttempt', 'Без попытки'],
        ['missingDisplay', 'Без показа']]) metrics.append(detail(label, number(data[key])));
      return metrics;
    }

    function automations(flash) {
      if (!canAutomate || destroyed || writing || uncertain || blocked) return;
      selected = { automations:true };
      grid.classList.add('show');
      for (const item of results.querySelectorAll('.person')) item.setAttribute('aria-pressed','false');
      const heading = node('h2','Автоматизации');
      heading.tabIndex = -1;
      const body = node('div',null,'stack work');
      article.replaceChildren(button('← К списку',back),heading,body);
      heading.focus();
      const names = { FAILURE:'Сбой записи', UNFULFILLED:'Деньги без услуги', EXPIRY:'Право заканчивается' };
      const explanation = {
        FAILURE:'Разные технические ошибки одной операции → задача по записи. Подтверждённая запись останавливает сценарий.',
        UNFULFILLED:'Подтверждённая оплата PadlHub без выданной услуги → срочная задача после повторной сверки. Выдача или полный возврат останавливают сценарий.',
        EXPIRY:'Действующее право перед окончанием → включить в группу. Для включения нужна проверка продления. Продление, заморозка или истечение исключают участника.'
      };
      const state = { DRAFT:'Черновик', LIVE:'Активно', PAUSED:'На паузе', ARCHIVED:'В архиве' };
      const statuses = { PENDING:'В очереди', TASK:'Создана задача', MEMBER:'В группе', LEFT:'Вышел из группы', SKIPPED:'Пропуск', REVIEW:'Нужна сверка', CLOSED:'Задача закрыта' };
      const why = { ...names, THRESHOLD:'Порог не достигнут', MATCH:'Условия выполнены', INACTIVE:'Право не действует',
        EXPIRING:'Скоро истекает', EARLY:'До окончания больше дней', DECIDED:'Есть итоговое решение', EXPIRED:'Окончился срок',
        RESOLVED:'Услуга выдана или отозвана', REFUNDED:'Есть возврат', UNVERIFIED:'Расчёты требуют сверки', PENDING_SERVICE:'Выдача не подтверждена',
        STALE:'Требуется свежий ответ', DUPLICATE:'Задача уже создана', RENEWED:'Продлено', NO_RENEWAL_DATA:'Нет подтверждения о продлении', ASSIGNEE:'Ответственный недоступен', OTHER_SELLER:'Другой продавец',
        SUPERSEDED:'Условия изменились', LINK_CHANGED:'Изменилась связь с клиентом' };
      const edit = actions.has('automationSave') && actions.has('automationPreview');
      const manage = actions.has('automationState');
      const launch = manage && ['automationRun','taskAdd','taskMove'].every(k => actions.has(k));
      const reset = () => automations();
      const box = () => node('div',null,'line');
      function commit(input) {
        const cmd = Object.freeze({ ...input, commandKey:window.crypto.randomUUID() });
        const attempt = () => {
          if (!body.isConnected || writing) return;
          body.replaceChildren(notice('Сохраняем результат…'));
          run(cmd, result => {
            const message = cmd.action === 'automationRun'
              ? 'Новые задания · ' + result.queued + ' · задач создано ' + result.tasks + ' · в группу добавлено ' + result.grouped +
                ' · отложено ' + result.deferred + ' · остановлено ' + result.stopped + ' · требуют сверки ' + result.review
              : cmd.action === 'automationPauseAll' ? 'Поставлено на паузу · ' + result.paused :
                state[result.state] + ' · версия ' + result.version;
            automations(message);
          }, reason => {
            body.replaceChildren(notice(reason === conflict ? 'Версия или состояние изменились. Обновите список.' : 'Нет подтверждения. Повторите с тем же ключом или проверьте журнал.',true));
            if (reason !== conflict) body.append(button('Повторить запрос',attempt));
            body.append(button('Сверить',reset));
          });
        };
        attempt();
      }
      function confirm(title, description, cmd) {
        clearPending();
        const actions = box();
        actions.append(button('Подтвердить', () => commit(cmd),'primary'), button('Назад',reset));
        body.replaceChildren(node('h3',title), notice(description), actions);
        heading.focus();
      }
      function describe(s) {
        const condition = s.kind === 'FAILURE' ? s.threshold + ' сбоя за ' + s.minutes + ' мин.' :
          s.kind === 'EXPIRY' ? 'За ' + s.days + ' дн. до окончания' : 'Оплата без выдачи';
        return condition + ' · задержка ' + s.delay + ' мин. · до ' + s.daily + ' действий в день · ' + s.assignee;
      }
      function editor(data, existing, template = existing?.spec) {
        clearPending();
        const form = node('div',null,'stack');
        const inputs = node('div',null,'sheet'), options = node('div',null,'sheet');
        const result = node('div',null,'stack');
        const controls = box();
        const field = (title,el,where = inputs) => {
          const label = node('label',title);
          el.setAttribute('aria-label',title);
          label.append(el); where.append(label); return el;
        };
        const input = (title,type,value,min,max,where) => {
          const el = node('input');
          el.type = type; el.value = String(value); el.placeholder = title;
          if (min != null) el.min = String(min);
          if (max != null) el.max = String(max);
          return field(title,el,where);
        };
        const pick = (title,labels,value) => {
          const el = node('select');
          for (const [k,v] of Object.entries(labels)) el.add(new Option(v,k));
          el.value = value; return field(title,el);
        };
        const date = t => new Date(t+10800000).toISOString().slice(0,16);
        const kind = pick('Сценарий',names,template?.kind || 'FAILURE');
        const name = input('Название правила','text',template?.name || names[kind.value]);
        name.maxLength = 48;
        const assignee = pick('Ответственный',Object.fromEntries(data.members.map(m => [m,m])),template?.assignee || data.actor);
        const daily = input('Действий в сутки','number',template?.daily ?? 10,1,100);
        const from = input('Начало, МСК','datetime-local',date(template ? Date.parse(template.from) : Date.now()));
        const until = input('Окончание, МСК','datetime-local',date(template ? Date.parse(template.until) : Date.now()+30*86400000));
        const summary = notice('');
        let delay, minutes, threshold, days;
        function configure(saved) {
          options.replaceChildren();
          summary.textContent = explanation[kind.value];
          const min = kind.value === 'UNFULFILLED' ? 5 : 0;
          delay = input('Задержка, мин.','number',saved?.delay ?? min,min,1440,options);
          if (kind.value === 'FAILURE') {
            threshold = input('Количество ошибок','number',saved?.threshold ?? 3,2,10,options);
            minutes = input('Окно, мин.','number',saved?.minutes ?? 15,1,60,options);
          }
          if (kind.value === 'EXPIRY') days = input('Дней до окончания','number',saved?.days ?? 7,1,60,options);
        }
        configure(template);
        const invalidate = () => {
          requests.get(result)?.abort(); requests.delete(result); result.replaceChildren();
        };
        kind.addEventListener('change', () => {
          if (Object.values(names).includes(name.value)) name.value = names[kind.value];
          configure(); invalidate();
        });
        form.addEventListener('input',invalidate);
        form.addEventListener('change',invalidate);
        const history = node('details');
        history.append(node('summary','Проверить на прошлую дату'));
        const historical = input('Момент проверки, МСК','datetime-local','',null,date(Date.now()),history);
        const parse = el => new Date(el.value+':00+03:00').toISOString();
        function testRule() {
          invalidate();
          const fail = message => result.replaceChildren(notice(message,true));
          if (!/^[\p{L}][\p{L} _-]{2,47}$/u.test(name.value.trim())) return fail('Нужно служебное название от 3 до 48 знаков. Используйте буквы, пробелы, дефис или подчёркивание.');
          if (!assignee.value || !from.value || !until.value) return fail('Выберите ответственного и обе даты.');
          if ([daily,delay,...(kind.value === 'FAILURE' ? [threshold,minutes] : kind.value === 'EXPIRY' ? [days] : [])]
            .some(el => !el.value || !Number.isInteger(Number(el.value)) || Number(el.value) < Number(el.min) || Number(el.value) > Number(el.max)))
            return fail('Проверьте числовые поля. Нужны целые значения в допустимых пределах.');
          const spec = { name:name.value.trim(), kind:kind.value, assignee:assignee.value,
            from:parse(from), until:parse(until), daily:Number(daily.value), delay:Number(delay.value) };
          if (spec.until <= spec.from || Date.parse(spec.until)-Date.parse(spec.from) > 366*86400000)
            return fail('Укажите период до 366 дней с окончанием после начала.');
          if (spec.kind === 'FAILURE') Object.assign(spec,{threshold:Number(threshold.value),minutes:Number(minutes.value)});
          if (spec.kind === 'EXPIRY') spec.days = Number(days.value);
          const cmd = {action:'automationPreview', spec};
          if (historical.value) {
            cmd.at = parse(historical);
            if (Date.parse(cmd.at) > Date.now()) return fail('Для проверки выберите прошедший момент.');
          }
          result.append(notice('Проверяем условия без запуска…'));
          run(cmd, out => {
            result.replaceChildren(node('h3','Предпросмотр'),sheet(['Подходят',number(out.eligible)],['Исключены',number(out.excluded)],
              ['Доступно объектов',number(out.objects)],['До применения лимитов',number(out.actions)]),
              notice('Только подтверждённые связи. Оценка по доступным данным на ' + time(out.at) + '. Новые действия начнутся после публикации.'));
            if (!out.activeWindow) result.append(notice('Момент проверки вне срока действия. Показаны совпадения условий.',true));
            if (!out.objects) result.append(notice('Для этого сценария ещё нет данных.'));
            for (const [code,n] of Object.entries(out.reasons)) result.append(detail(why[code] || 'Нужна проверка',number(n)));
            if (out.sample.length) result.append(detail('Примеры ID клиентов',out.sample.join(' · ')));
            if (edit) result.append(button('Сохранить черновик', () => commit({action:'automationSave',rule:existing?.rule || window.crypto.randomUUID(),version:existing?.version || 0,spec}),'primary'));
          }, () => failure(result,testRule), result);
        }
        controls.append(button('Предпросмотр',testRule,'primary'),button('Отмена',reset));
        form.append(node('h3',existing ? 'Изменить правило · версия ' + existing.version : 'Новое правило'),
          notice('Станция ' + station + ' · автор ' + data.actor + '. Не указывайте имена и контакты.'),
          inputs, summary, options, notice('Гости и спорные привязки исключены. Сообщения клиентам отключены.'),history,controls,result);
        body.replaceChildren(form);heading.focus();
      }
      function show(data) {
        check(Array.isArray(data.items) && Array.isArray(data.log) && Array.isArray(data.members));
        body.replaceChildren();
        if (flash) body.append(notice(flash));
        const commands = box();
        if (actions.has('automationPreview')) commands.append(button(edit ? 'Новое правило' : 'Проверить условия', () => editor(data),'primary'));
        commands.append(button('Обновить',reset));
        if (manage && actions.has('automationPauseAll') && data.items.some(x => x.state === 'LIVE'))
          commands.append(button('Остановить все', () => confirm('Поставить все правила команды на паузу?', 'Новые действия прекратятся. История и созданные задачи сохранятся.',{action:'automationPauseAll'}),'danger'));
        body.append(notice('Станция ' + station + ' · только внутренние задачи и группы. Суммы, абонементы и доступ клиентов не изменяются.'),commands);
        if (!data.items.length) body.append(notice('У команды пока нет правил. Соберите первое и проверьте его на истории.'));
        for (const row of data.items) {
          const s = row.spec;
          check(sourceId(row.rule) && version(row.version) && Object.hasOwn(names,s.kind) && Object.hasOwn(state,row.state));
          const entry = node('section',null,'group');
          const line = box(), tools = box(), detailArea = node('div',null,'stack');
          line.append(node('span',state[row.state],row.state === 'LIVE' ? 'badge' : 'compact'),node('h3',s.name));
          const cmd = {rule:row.rule,version:row.version};
          const transition = (text,change) => button(text, () => confirm(text + ' · ' + s.name + ' · версия ' + row.version,
            describe(s) + '. ' + explanation[s.kind],{...cmd,action:'automationState',change}));
          if (manage) {
            if (row.state === 'DRAFT') tools.append(transition('Опубликовать','PUBLISH'));
            if (row.state === 'PAUSED') tools.append(transition('Возобновить','RESUME'));
            if (row.state === 'LIVE') tools.append(transition('Приостановить','PAUSE'));
          }
          if (launch && row.state === 'LIVE') tools.append(button('Выполнить проверку', () => confirm('Обработать новые события?', 'Могут появиться внутренние задачи или участники группы. ' + describe(s), {...cmd,action:'automationRun'})));
          if (edit && row.state !== 'LIVE') tools.append(button('Изменить', () => editor(data,row)));
          if (edit) tools.append(button('Копировать', () => editor(data,null,s)));
          tools.append(button('Версии и группа', () => {
            detailArea.replaceChildren(notice('Загружаем историю…'));
            run({action:'automationList',rule:row.rule}, out => {
              detailArea.replaceChildren(node('strong','История версий'));
              for (const v of out.versions) {
                const item = node('div',null,'compact');
                item.append(node('strong',state[v.state] + ' · ' + v.version + ' · ' + v.author),node('small',time(v.at) + ' · ' + describe(v.spec)));
                if (edit && row.state !== 'LIVE' && v.version < row.version) item.append(button('Взять за основу', () => editor(data,row,v.spec)));
                detailArea.append(item);
              }
              if (s.kind === 'EXPIRY') {
                detailArea.append(node('strong','Участники группы'),notice(out.members.length ? 'Показано ' + out.members.length + (out.more ? ' · есть ещё участники' : '') : 'Нет активных участников.'));
                for (const m of out.members) if (sourceId(m.source)) detailArea.append(button('Открыть карточку · ' + m.source, () => open(m.source)));
              }
            }, () => failure(detailArea,reset),detailArea);
          }));
          if (manage) tools.append(transition('В архив','ARCHIVE'));
          entry.append(line,node('small',names[s.kind] + ' · версия ' + row.version + ' · ' + row.author),
            node('span',describe(s)),notice(explanation[s.kind]),node('small',time(s.from)+' — '+time(s.until)),tools,detailArea);
          body.append(entry);
        }
        body.append(node('h3','Журнал действий'));
        if (!data.log.length) body.append(notice('Нет выполненных или ожидающих действий.'));
        for (const j of data.log) {
          const entry=node('div',null,'event');
          entry.append(node('strong',names[j.kind] + ' · ' + statuses[j.status]),node('span',why[j.reason] || 'Сверка'),
            node('small',time(j.at) + ' · версия ' + j.version));
          if (j.status === 'PENDING') entry.append(node('small','Срок · ' + time(j.due)));
          if (j.item) entry.append(node('small','Задача · ' + j.item));
          body.append(entry);
        }
      }
      body.append(notice('Загружаем правила…'));
      return run({action:'automationList'},show,() => failure(body,reset));
    }


    function analytics(target, client) {
      if (!canAnalyze || blocked || destroyed || writing || uncertain) return;
      if (!target) {
        selected = { analytics: true };
        grid.classList.add('show');
        for (const item of results.querySelectorAll('.person')) item.setAttribute('aria-pressed', 'false');
        target = node('div', null, 'stack');
        article.replaceChildren(button('← К списку', back), target);
      }
      const title = node('h2', client ? 'Аналитика клиента' : 'Аналитика');
      title.tabIndex = -1;
      const tabs = node('div', null, 'line');
      const period = choice('Период', { 7:'7 дней', 30:'30 дней', 90:'90 дней', 365:'365 дней', ALL:'Всё время', CUSTOM:'Свой период' });
      period.value = '30';
      const input = (name, type, value) => {
        const el = node('input');
        el.type = type;
        el.value = value || '';
        el.placeholder = name;
        el.setAttribute('aria-label', name);
        return el;
      };
      const from = input('Начало периода', 'date'), until = input('Последний день', 'date');
      const dates = node('div', null, 'fields');
      dates.append(from, until);
      dates.hidden = true;
      period.addEventListener('change', () => { dates.hidden = period.value !== 'CUSTOM'; });
      const more = node('details');
      const filters = {
        seller: choice('Все продавцы', { PADLHUB:'PadlHub', LUNDA:'Лунда' }),
        channel: choice('Все каналы', { LK1:'ЛК1', WIDGET:'Виджет', LK2_WEB:'ЛК2', IOS:'iOS', ANDROID:'Android', CUP:'ЦУП', WORKER:'Фоновые процессы', LUNDA:'Лунда' }),
        product: choice('Все услуги', serviceNames),
        platform: choice('Все платформы', { IOS:'iOS', ANDROID:'Android', WEB:'Браузер' }),
        appVersion: input('Версия ЛК, например 2.4.0', 'text'),
        group: choice('Все сегменты', {}),
      };
      const fields = node('div', null, 'sheet');
      fields.append(...Object.values(filters));
      more.append(node('summary', 'Фильтры'), fields, notice('Учитываются только факты с выбранными признаками. Версия ЛК известна для технических операций.'));
      const anchor = choice('Группировать по', { VISIT:'Первый визит', PURCHASE:'Первая покупка', REGISTER:'Регистрация' });
      anchor.value = 'VISIT';
      const content = node('div', null, 'stack');
      const controls = node('div', null, 'stack');
      const row = node('div', null, 'sheet');
      const status = node('div');
      row.append(period, anchor, button('Показать', () => load(), 'primary'));
      controls.append(row, dates, more, status);
      const local = button('Станция', () => switchView(false));
      const network = button('Вся сеть', () => switchView(true));
      const segments = button('Сегменты', () => {
        local.setAttribute('aria-pressed', 'false');
        network.setAttribute('aria-pressed', 'false');
        segments.setAttribute('aria-pressed', 'true');
        controls.hidden = true;
        read({ action:'analytics', period:30 }, data => editor(data.segments), () => segments.click());
      });
      tabs.append(local);
      if (actions.has('networkAnalytics')) tabs.append(network);
      if (!client && actions.has('segmentPreview')) tabs.append(segments);
      target.replaceChildren(title, tabs, controls, content);
      title.focus();
      let across = false;
      function switchView(all) {
        across = all;
        controls.hidden = false;
        local.setAttribute('aria-pressed', String(!all));
        network.setAttribute('aria-pressed', String(all));
        segments.setAttribute('aria-pressed', 'false');
        filters.group.hidden = all;
        if (all) filters.group.value = '';
        load();
      }
      function read(query, display, retry) {
        content.replaceChildren(notice('Рассчитываем показатели…'));
        run(query, display, () => failure(content, retry), content);
      }
      function load(offset = 0) {
        let span = period.value === 'ALL' ? 'ALL' : Number(period.value);
        status.replaceChildren();
        if (period.value === 'CUSTOM') {
          const last = Date.parse(until.value);
          if (!from.value || !Number.isFinite(last) || from.value > until.value || from.value < '2000-01-01' ||
            until.value >= new Date(Date.now() + 10800000).toISOString().slice(0,10))
            return status.append(notice('Выберите завершённые дни по Москве, от начала до конца периода.', true));
          span = { from:from.value, until:new Date(last + 86400000).toISOString().slice(0,10) };
        }
        if (!span || !anchor.value) return status.append(notice('Выберите период и основание когорты.', true));
        if (filters.appVersion.value && !/^\d{1,4}(\.\d{1,4}){2}$/.test(filters.appVersion.value))
          return status.append(notice('Укажите версию в формате 2.4.0.', true));
        const query = { action:across ? 'networkAnalytics' : 'analytics', period:span, by:anchor.value, offset };
        if (client) query.client = client;
        for (const [k,v] of Object.entries(filters)) if (v.value) query[k] = v.value;
        read(query, data => renderPanel(data, offset), () => load(offset));
      }
      const factNames = { VISIT:'Визиты', BOOKING:'Записи', PAYMENT:'Платежи', REFUND:'Возвраты', OPERATION:'Операции', TICKET:'Обращения' };
      const reasons = { UNKNOWN:'Недостаточно данных', IN:'Входит', OUT:'Не входит' };
      const causes = { RULE:'Новая версия', CORRECTION:'Исправление', TIME:'По времени', FACT:'Получены данные', ARCHIVE:'Архив' };
      function renderPanel(data, offset) {
        const c = data.current, prev = data.previous;
        check(c && Array.isArray(c.entries) && Array.isArray(data.segments));
        const picker = filters.group;
        const chosen = picker.value;
        picker.replaceChildren();
        picker.add(new Option('Все сегменты', ''));
        for (const item of data.segments) picker.add(new Option(item.name, item.segment));
        picker.value = chosen;
        const scope = data.sites > 1 ? 'Станций в сети · ' + data.sites : 'Станция · ' + station;
        content.replaceChildren(node('strong', scope), notice(c.from + ' — ' + new Date(Date.parse(c.until) - 86400000).toISOString().slice(0,10) +
          ' · завершённые дни по Москве' + (prev ? ' · ниже указан предыдущий период той же длины' : '')));
        const metrics = node('div', null, 'analytics-metrics');
        const format = (key,n) => n == null ? '—' : key === 'technicalRate' ? (100*n).toFixed(1) + '%' : n.toLocaleString('ru-RU',{ maximumFractionDigits:2 });
        for (const [key,label] of Object.entries({ visits:'Визиты', players:'Игроки', bookings:'Записи', cancelled:'Отмены', noShow:'Неявки', frequency:'Визитов на игрока', technicalRate:'Операции со сбоем' })) {
          const tile = node('div', null, 'metric');
          tile.append(node('small', label), node('strong', format(key,c[key])));
          if (prev) tile.append(node('small', 'Ранее · ' + format(key,prev[key])));
          metrics.append(tile);
        }
        const external = node('div', null, 'metric');
        external.append(node('small', 'Брони Лунды без связи'), node('strong', format('guests', c.lunda.guests)));
        if (prev) external.append(node('small', 'Ранее · ' + format('guests', prev.lunda.guests)));
        metrics.append(external);
        content.append(metrics);
        if (!c.bookings && !c.visits && !c.lunda.count && !c.money.some(m => m.count) && c.technicalRate == null)
          content.append(notice('За этот период подходящих записей и операций нет.'));
        if (c.incomplete.length) content.append(notice('Неполные данные · ' + c.incomplete.map(k => factNames[k]).join(', ') +
          '. Ноль означает отсутствие наблюдений. Внешняя запись учитывается по первому импорту.', true));
        content.append(node('h3', 'Движение денег'));
        const amounts = node('div', null, 'sheet');
        for (const m of c.money) {
          const box = node('section', null, 'group');
          const earlier = prev?.money.find(p => p.seller === m.seller);
          box.append(node('strong', m.seller === 'PADLHUB' ? 'PadlHub' : 'Лунда'),
            detail('Получено за вычетом возвратов', currency(m.net)), detail('Средний чек', currency(m.average)),
            node('small', 'Операций · ' + m.count + ' · без суммы ' + m.unknown));
          if (earlier) box.append(node('small', 'Ранее · ' + currency(earlier.net)));
          amounts.append(box);
        }
        content.append(amounts, notice('Лунда · обновлено броней ' + c.lunda.count + ', без связи с клиентом ' + c.lunda.guests +
          ', без суммы ' + c.lunda.missing + (c.lunda.count ? ' (' + Math.round(c.lunda.missing*100/c.lunda.count) + '%)' : '') +
          '. Суммы из снимков брони исключены из журнала платежей.'));
        if (c.entries.length || offset) {
          const ledger = node('details');
          ledger.open = !!offset;
          ledger.append(node('summary', 'Операции за период'));
          for (const e of c.entries) ledger.append(detail(e.day + ' · ' + e.seller + ' · ' +
            ({ PAYMENT:'Платёж', REFUND:'Возврат', UNKNOWN:'Требует сверки' })[e.kind], currency(e.amount) + ' · ' + e.key));
          if (offset) ledger.append(button('Назад', () => load(offset - 20)));
          if (c.more) ledger.append(button('Далее', () => load(offset + 20)));
          content.append(ledger);
        }
        const groups = node('section', null, 'group');
        groups.append(node('h3', 'Когорты за 30 дней наблюдения'), notice('Вход по первому доступному событию. Повторы учитывают второе событие в течение 30 дней. Показаны наблюдения, полнота истории не подтверждена.'));
        const months = (list, parent) => {
          if (!list.length) parent.append(notice('Нет когорт для выбранных условий.'));
          for (const m of list) parent.append(detail(m.month + ' · клиентов ' + m.size,
            'Полных окон по времени ' + m.mature + (m.mature ? ' · вернулись ' + m.returned + ' · купили повторно ' + m.repeated : '')));
        };
        months(data.cohorts, groups);
        for (const v of data.versions || []) {
          const item = node('details');
          item.append(node('summary', v.asOf + ' · ' + causes[v.cause] + ' · ' + v.snapshot.slice(0,8)));
          months(v.cohorts, item);
          groups.append(item);
        }
        content.append(groups);
        for (const h of data.history) {
          const line = node('section', null, 'group');
          line.append(node('strong', h.name + ' · версия ' + h.version), node('span', h.day + ' · ' + reasons[h.decision] + ' · ' + causes[h.cause]));
          h.counts.forEach((value,i) => {
            const cond = h.rule.conditions[i];
            line.append(node('small', (cond.group ? 'Группа ' + ['','А','Б','В'][cond.group] + ' · ' : '') + (cond.exclude ? 'Исключение · ' : '') + factNames[cond.type] + ' за ' + cond.days + ' дн. · ' +
              value.count + ' при пороге ' + cond.min + (value.match == null ? ' · неполные данные' : '')));
          });
          content.append(line);
        }
      }
      function editor(items, existing, copy = false) {
        requests.get(content)?.abort();
        requests.delete(content);
        const form = node('div', null, 'group');
        const name = input('Название сегмента', 'text', copy ? '' : existing?.name);
        name.maxLength = 48;
        const mode = choice('Совпадение условий', { all:'Все условия', any:'Любое условие' });
        mode.value = existing?.rule.mode || 'all';
        const rules = node('div', null, 'stack');
        const feedback = node('div', null, 'stack');
        const conditions = [];
        const add = (value = { type:'VISIT', days:30, min:1, exclude:false }) => {
          if (conditions.length >= 6) return;
          const row = node('div', null, 'fields');
          const type = choice('Событие', { VISIT:'Визиты', BOOKING:'Записи', PAYMENT:'Платежи', REFUND:'Возвраты' });
          type.value = value.type;
          const op = choice('Условие', { yes:'Включить', no:'Исключить' });
          op.value = value.exclude ? 'no' : 'yes';
          const days = input('Дней', 'number', value.days), min = input('Минимум', 'number', value.min);
          days.min = min.min = '1';
          days.max = '3650'; min.max = '10000';
          const field = (label, el) => { const box = node('label',label); box.append(el); return box; };
          const group = choice('Без группы', { 1:'Группа А', 2:'Группа Б', 3:'Группа В' });
          group.value = String(value.group || '');
          const condition = { row, value: () => ({ ...(group.value ? {group:Number(group.value)} : {}), type:type.value, days:Number(days.value), min:Number(min.value), exclude:op.value === 'no' }), op };
          conditions.push(condition);
          row.append(group, op, type, field('За дней', days), field('Минимум', min), button('Убрать', () => {
            invalidate(); row.remove(); conditions.splice(conditions.indexOf(condition),1); feedback.replaceChildren();
          }));
          rules.append(row);
          feedback.replaceChildren();
        };
        const preview = () => {
          const rule = { mode:mode.value, conditions:conditions.map(x => x.value()) };
          if (!rule.mode || !conditions.length || conditions.some(x => !x.op.value) || rule.conditions.some(c =>
            !c.type || !Number.isInteger(c.days) || c.days < 1 || c.days > 3650 || !Number.isInteger(c.min) || c.min < 1 || c.min > 10000))
            return feedback.replaceChildren(notice('Задайте от 1 до 6 условий, срок до 3650 дней и минимум от 1 до 10 000.', true));
          feedback.replaceChildren(notice('Проверяем состав…'));
          run({ action:'segmentPreview', rule }, data => {
            feedback.replaceChildren(node('strong', 'Подходят · ' + data.count + ' · недостаточно данных · ' + data.unknown));
            for (const m of data.sample) feedback.append(node('small', m.person + ' · по условиям ' + m.counts.map(c => c.count).join(' / ')));
            if (actions.has('segmentSave')) feedback.append(button('Сохранить сегмент', () => save(rule, false), 'primary'));
          }, () => failure(feedback, preview), content);
        };
        const save = (rule, archive) => {
          const title = archive ? existing.name : name.value.trim();
          if (!/^[\p{L}][\p{L}\p{N} _-]{0,47}$/u.test(title) || title.replace(/[^\p{N}]/gu,'').length >= 6)
            return feedback.replaceChildren(notice('Введите служебное название до 48 знаков без контактов. Начните с буквы.', true));
          const update = existing && !copy;
          const cmd = { action:'segmentSave', name:title, rule, archive, segment:update ? existing.segment : window.crypto.randomUUID(),
            version:update ? existing.version : 0, commandKey:window.crypto.randomUUID() };
          const commit = () => {
            content.replaceChildren(notice('Сохраняем версию…'));
            run(cmd, data => content.replaceChildren(notice((archive ? 'Сегмент архивирован' : 'Сегмент сохранён') + ' · версия ' + data.version),
              button('К сегментам', () => segments.click())), reason => {
              content.replaceChildren(notice(reason === conflict ? 'Версия изменилась. Откройте актуальную версию.' : 'Нет подтверждения записи. Повторите с прежним ключом.', true));
              if (reason !== conflict) content.append(button('Повторить запрос', commit));
              content.append(button('Сверить', () => segments.click()));
            });
          };
          commit();
        };
        form.append(node('h3', existing && !copy ? (actions.has('segmentSave') ? 'Изменить сегмент' : 'Проверить условия') + ' · версия ' + existing.version : 'Новый сегмент'),
          notice('Используйте служебное название без имён и контактов. Учитываются завершённые дни станции. Гости без связи исключены.'),
          name, mode, notice('Если выбраны «Все условия», внутри каждой группы достаточно одного совпадения. При выборе «Любое условие» внутри группы нужны все совпадения.'), rules, button('Добавить условие', () => { invalidate(); add(); }), button('Предпросмотр', preview), feedback);
        for (const condition of existing?.rule.conditions || [undefined]) add(condition);
        const invalidate = () => { requests.get(content)?.abort(); requests.delete(content); feedback.replaceChildren(); };
        rules.addEventListener('input', invalidate);
        mode.addEventListener('change', invalidate);
        content.replaceChildren(form);
        for (const item of items) {
          const box = node('div', null, 'line');
          box.append(node('strong', item.name + ' · версия ' + item.version));
          if (actions.has('segmentSave')) box.append(button('Изменить', () => editor(items,item)), button('Копировать', () => editor(items,item,true)));
          else box.append(button('Проверить условия', () => editor(items,item)));
          if (actions.has('segmentSave')) box.append(button('В архив', () => {
            invalidate();
            feedback.replaceChildren(button('Подтвердить архивирование · ' + item.name, () => editorArchive(item), 'danger'));
            feedback.querySelector('button').focus();
          }));
          content.append(box);
        }
        function editorArchive(item) { existing = item; copy = false; save(item.rule, true); }
      }
      switchView(false);
    }


    function diagnostics() {
      if (!actions.has('diagnostics') || blocked || destroyed || writing) return;
      selected = { diagnostics: true };
      grid.classList.add('show');
      for (const item of results.querySelectorAll('.person')) item.setAttribute('aria-pressed', 'false');
      const heading = node('h2', 'Диагностика станции · 24 часа');
      heading.tabIndex = -1;
      const body = node('div', null, 'stack');
      article.replaceChildren(button('← К списку', back), heading, body);
      heading.focus();
      body.append(notice('Загружаем данные станции…'));
      return run({ action: 'diagnostics' }, data => {
        check(Array.isArray(data.items) && data.items.length <= 100);
        const metrics = coverageMetrics(data);
        metrics.append(detail('Затронуто клиентов', number(data.affectedCustomers)),
          detail('Операции со сбоем', number(data.technicalOperations)), detail('Восстановлены', number(data.recovered)));
        body.replaceChildren(metrics, notice('Операции без единого события в счётчик не попадают. Сверяйте расчёты во вкладке «Абонементы».'),
          node('h3', 'Пропуски и ошибки по источникам'));
        const gaps = { UNBOUND: 'Без привязки', DROPPED: 'Потеряно', TECHNICAL: 'Сбой', OUTCOME_UNKNOWN: 'Неизвестный итог' };
        if (!data.items.length) body.append(notice('За сутки нет зарегистрированных пропусков.'));
        for (const row of data.items) {
          check(known(gaps, row.category) && known(channels, row.channel) &&
            ['NODE_RED', 'LK2_API', 'CUP', 'WORKER'].includes(row.source) &&
            typeof row.appVersion === 'string' && /^(UNKNOWN|\d{1,4}(\.\d{1,4}){2})$/.test(row.appVersion));
          body.append(detail(channels[row.channel] + ' · ' + row.appVersion + ' · ' + row.source,
            gaps[row.category] + ' · ' + number(row.count)));
        }
        body.append(notice('До 100 групп. Отсутствие событий не подтверждает полноту сбора.'));
      }, () => failure(body, diagnostics));
    }

    function incidents(target, id, ticketId, go) {
      target.replaceChildren(notice('Загружаем инциденты…'));
      run({ action: 'incidents', id }, data => {
        check(Array.isArray(data.items) && data.items.length <= 50 && Number.isSafeInteger(data.total));
        const metrics = coverageMetrics(data.coverage);
        target.replaceChildren(node('h3', 'Полнота данных клиента'), metrics,
          notice('Операций с инцидентами · ' + number(data.total) + '. Повторы учтены в одной операции.'));
        if (ticketId) {
          target.append(detail('Обращение', ticketId), button('Все инциденты', () => incidents(target, id, null, go)));
        }
        const rows = data.items.filter(item => !ticketId || item.ticketId === ticketId);
        if (!rows.length) target.append(notice('В доступной выборке нет инцидентов.'));
        for (const row of rows) {
          check(sourceId(row.operationId) && sourceId(row.eventId) && known(categories, row.category) &&
            known(owners, row.owner) && known(events, row.code));
          const entry = node('section', null, 'group');
          const line = node('div', null, 'line');
          line.append(node('h3', categories[row.category]), node('span',
            row.recovered ? 'Восстановлено' : 'Нет подтверждения восстановления', row.recovered ? 'badge' : 'badge review'));
          entry.append(line, node('small', time(row.occurredAt) + ' · ' + events[row.code]),
            detail('Ответственные', owners[row.owner]), detail('Попытки', number(row.attempts)));
          if (sourceId(row.ticketId)) entry.append(detail('Обращение', row.ticketId));
          if (actions.has('events')) {
            entry.append(button('Разобрать операцию', () => go({ operationId: row.operationId })));
          }
          target.append(entry);
        }
        if (data.total > data.items.length) target.append(notice('Показаны только последние 50 инцидентов.'));
      }, () => failure(target, () => incidents(target, id, ticketId, go)));
    }

    function journey(target, userId, action, go) {
      const list = node('div', null, 'stack');
      const status = node('div', null, 'stack');
      const controls = node('div', null, 'stack');
      const seen = new Set();
      const fallback = node('div');
      const intro = node('div', null, 'line');
      intro.append(node('strong', label(sections, action)), node('small', 'По времени события, сначала новые редакции'));
      if (action === 'sport' && typeof options.openLevels === 'function')
        intro.append(button('Перейти к уровням', () => options.openLevels()));
      target.replaceChildren(intro, status, list, controls, fallback,
        notice('Другие доступные факты и сводка за период находятся во вкладке «Обзор».'));
      const openOperation = actions.has('events') ? go : null;
      function load(after) {
        const command = { action, id: userId };
        if (action === 'rights' && actions.has('events')) command.checkEvents = true;
        if (after) command.after = after;
        controls.replaceChildren(notice('Загружаем историю…'));
        run(command, response => {
          const entries = journeyPage(action, response, openOperation, seen);
          if (!after && response.existing?.length) fallback.replaceChildren(existingJourney(action, response.existing));
          if (response.partial) status.replaceChildren(notice('История неполная. Часть источников недоступна или сведения ещё не получены.', true));
          if (!after && !entries.length) list.append(notice('Подробная история пока не поступила. Отсутствие данных не означает, что операций не было.'));
          list.append(...entries);
          controls.replaceChildren();
          if (response.next) {
            seen.add(response.next);
            controls.append(button('Показать ещё', () => load(response.next)));
          }
          if (after && entries.length) {
            entries[0].tabIndex = -1;
            entries[0].focus();
          }
        }, () => failure(controls, () => load(after)));
      }
      load();
    }

    function lunda(target, card, offset = 0) {
      const reload = () => lunda(target, card, offset);
      const cmd = { action: 'lunda', id: card.id, userId: card.userId, offset };
      if (actions.has('finance')) cmd.money = true;
      target.replaceChildren(notice('Загружаем заказы Лунды…'));
      return run(cmd, data => {
        check(Array.isArray(data.items) && data.items.length <= 20 && Number.isSafeInteger(data.total) &&
          (data.next === null || data.next === offset + 20));
        const header = node('header', null, 'line');
        header.append(node('h3', 'Брони Лунды'), node('span', number(data.total) + ' на станции', 'badge'),
          button('Обновить', () => lunda(target, card)));
        target.replaceChildren(header, notice('Продавец — Лунда. Поступления учитываются отдельно от PadlHub. Данные отражают последний импорт каждой брони.'));
        if (cmd.money && data.missing) target.append(notice('Без подтверждённой суммы · ' + number(data.missing) +
          ' из ' + number(data.total) + '. Общий итог неизвестен.', true));
        if (!data.items.length) target.append(notice('В доступных данных заказов нет.'));
        for (const row of data.items) {
          check(sourceId(row.id) && typeof row.cancelled === 'boolean' && typeof row.temporary === 'boolean' &&
            Array.isArray(row.slots) && row.slots.length <= 24);
          const entry = node('section', null, 'group');
          const line = node('header', null, 'line');
          line.append(node('h3', row.cancelled ? 'Бронь отменена' : 'Бронь Лунды'),
            node('span', row.temporary ? 'Гость по брони' : 'Постоянный ID гостя', 'badge'));
          entry.append(line, node('small', 'Изменение у продавца · ' + time(row.updated)));
          for (const slot of row.slots) {
            check(sourceId(slot.court) && Number.isSafeInteger(slot.minutes) && slot.minutes > 0);
            entry.append(sheet(['Начало', time(slot.start)], ['Длительность', slot.minutes + ' мин'], ['ID корта', slot.court]));
          }
          if (cmd.money && row.money) {
            const m = row.money;
            const state = label({ PAID: 'Оплачено', CANCELLED: 'Отменено', DEPOSIT: 'Депозит',
              OVERPAYMENT: 'Переплата', NOT_PAID: 'Не оплачено' }, m.status);
            entry.append(sheet(['Статус у продавца', state], ['Сумма по данным Лунды', currency(m.netMinor)],
              ['Внесено', currency(m.paidMinor)], ['Возвращено', currency(m.refundedMinor)]));
            if (row.cancelled && m.refundedMinor === null) entry.append(notice('Отмена не подтверждает возврат.'));
          }
          entry.append(detail('ID брони в ЦУП', row.id));
          target.append(entry);
        }
        const controls = node('div', null, 'line');
        if (offset > 0) controls.append(button('Назад', () => lunda(target, card, Math.max(0, offset - 20))));
        if (data.next !== null) controls.append(button('Далее', () => lunda(target, card, data.next)));
        target.append(controls);
      }, () => failure(target, reload));
    }

    const ownerActions = {
      CONTACT: ['Подтверждённый контакт', 'preferences', 'Профиль'],
      CANCEL: ['Отмена записи участника', 'activities', 'Расписание'],
      MOVE: ['Перенос записи', 'activities', 'Расписание'],
      RESTORE: ['Восстановление льготы', 'rights', 'Абонементы'],
      LEVEL: ['Изменение уровня', 'sport', 'Уровни']
    };
    function ownerPanel(target, card, kinds, kind = kinds[0]) {
      const refresh = () => ownerPanel(target, card, kinds, kind);
      const args = { id: card.userId, source: card.id, kind };
      const picker = choice('Вид действия', Object.fromEntries(kinds.map(k => [k, ownerActions[k][0]])));
      picker.value = kind;
      picker.addEventListener('change', () => {
        if (kinds.includes(picker.value)) ownerPanel(target, card, kinds, picker.value);
        else picker.value = kind;
      });
      const body = node('div', null, 'stack');
      target.replaceChildren(node('h3', 'Заявки ответственным модулям'), picker,
        notice('Показаны только предложения, подготовленные ответственным модулем. Операции с деньгами и смена входа недоступны.'),
        button('Обновить предложения', refresh), body);
      body.append(notice('Проверяем предложения…'));
      return run({ ...args, action: 'offers' }, data => {
        check(Array.isArray(data.items) && data.items.length <= 5);
        body.replaceChildren();
        const states = { QUEUED: 'В очереди', CLAIMED: 'Ожидает подтверждения модуля', APPLIED: 'Исполнена', REJECTED: 'Отклонена' };
        for (const receipt of data.history || []) {
          check(sourceId(receipt.request) && Object.hasOwn(states, receipt.state));
          body.append(detail(states[receipt.state] + ' · ' + time(receipt.created), receipt.request));
        }
        if (!data.items.length) body.append(notice('Действующих предложений нет. Подготовьте изменение в модуле «' + ownerActions[kind][2] + '».'));
        for (const row of data.items) {
          check(sourceId(row.plan) && sourceId(row.target) && version(row.version) && row.effects?.type === kind);
          const entry = node('section', null, 'group');
          const e = row.effects;
          entry.append(node('h3', ownerActions[kind][0]), sheet(['Ответственный модуль', ownerActions[kind][2]],
            ['Версия', number(row.version)], ['ID объекта', row.target]));
          if (kind === 'CONTACT') {
            check(e.verified === true);
            entry.append(detail('Владение подтверждено', label({ PHONE: 'Телефон', EMAIL: 'Электронная почта' }, e.channel)));
          }
          if (kind === 'LEVEL') entry.append(detail('Уровень', (e.before === null ? 'Не установлен' : label(levels, e.before)) + ' → ' + label(levels, e.after)));
          if (kind === 'RESTORE') entry.append(detail('Визитов к восстановлению', number(e.visits)));
          if (kind === 'CANCEL') entry.append(detail('Отмена записи на', time(e.start)));
          if (kind === 'MOVE') entry.append(sheet(['Новое начало', time(e.start)], ['Окончание', time(e.end)]));
          const receipt = id => {
            check(sourceId(id));
            body.replaceChildren(notice('Заявка поставлена в очередь. Исполнение ещё не подтверждено.'), detail('Номер заявки', id));
          };
          if (row.request) entry.append(detail('Заявка уже принята', row.request));
          else if (actions.has('requestOwner')) {
            const reason = choice('Основание заявки', { CUSTOMER_REQUEST: 'Просьба клиента', CORRECTION: 'Исправление' });
            const feedback = node('div');
            reason.addEventListener('change', () => feedback.replaceChildren());
            const submit = button('Подтвердить заявку', () => {
              if (writing || !entry.isConnected) return;
              if (!reason.value) return feedback.replaceChildren(notice('Укажите основание заявки.', true));
              if (!(Date.parse(row.expires) > Date.now())) return feedback.replaceChildren(notice('Срок предложения истёк. Обновите список.', true));
              const command = Object.freeze({ ...args, action: 'requestOwner', plan: row.plan,
                commandKey: window.crypto.randomUUID(), reason: reason.value });
              const sendRequest = () => {
                if (!target.isConnected || writing) return;
                target.replaceChildren(body);
                body.replaceChildren(notice('Сохраняем заявку…'));
                run(command, data => receipt(data.request), error => {
                  if (error === conflict) body.replaceChildren(notice('Конфликт версии или уже есть заявка на этот объект.', true), button('Сверить', refresh));
                  else body.replaceChildren(notice('Результат неизвестен. Сверьте состояние или повторите с тем же ключом.', true),
                    button('Повторить запрос', sendRequest), button('Сверить', refresh));
                });
              };
              sendRequest();
            }, 'primary');
            entry.append(detail('Действует до', time(row.expires)), reason, submit, feedback);
          }
          body.append(entry);
        }
      }, () => failure(body, refresh));
    }

    async function cases(section, c) {
      const area = node('div', null, 'stack');
      section.replaceChildren(area);
      const active = () => {
        if (!destroyed && !blocked && expired()) lock();
        return area.isConnected && !destroyed && !blocked && selected?.id === c.id;
      };
      if (!active()) return;
      const failed = error => {
        if (!active()) return;
        if (error?.status === 401 || error?.status === 403) lock();
        else failure(area, () => cases(section, c));
      };
      area.append(notice('Проверяем доступные диалоги…'));
      try {
        const rows = await options.dialogs(c.id, null, active);
        if (!active()) return;
        area.replaceChildren(node('h3', 'Обращения на станции'),
          notice('Сообщения и вложения доступны в исходной переписке.'));
        if (rows.partial) area.append(notice('Показана только часть диалогов станции. Продолжить поиск можно в разделе «Диалоги».', true));
        if (!rows.length) area.append(notice('Подтверждённых диалогов в этой выборке нет.'));
        for (const row of rows) {
          const entry = node('section', null, 'group');
          const openCase = button('Открыть переписку', async () => {
            if (!active() || area.inert) return;
            area.inert = true;
            try { await options.dialogs(c.id, row, active); }
            catch (error) { failed(error); }
            finally { area.inert = false; }
          });
          entry.append(node('h3', row.connector), sheet(['Статус', row.resolved ? 'Закрыто' : 'Открыто'],
            ['Последнее сообщение', row.last ? time(row.last) : 'Неизвестно'],
            ['Время ответа', Number.isFinite(row.response) ? Math.ceil(row.response / 60000) + ' мин' : 'Неизвестно']), openCase);
          if (row.resolvedBy === 'Вы') entry.append(detail('Закрыл обращение', 'Вы'));
          area.append(entry);
        }
      } catch (error) { failed(error); }
    }

    function teamQueue() {
      if (writing || blocked || destroyed) return;
      clearPending();
      selected = { teamQueue: true };
      grid.classList.add('show');
      const area = node('section', null, 'stack');
      article.replaceChildren(button('← К списку', back), area);
      team(area, null, 'taskQueue');
    }

    function team(area, c, mode, view = {}) {
      const notes = mode === 'notes', prefs = mode === 'preferences', all = mode === 'taskQueue';
      const card = c ? { id: c.userId, source: c.id } : {};
      const categories = { PRICE: 'Цена и льгота', FOLLOW_UP: 'Связаться с клиентом', BOOKING: 'Запись', LEVEL: 'Уровень', ACCESS: 'Доступ' };
      const states = { NEW: 'Новая', WORKING: 'В работе', WAITING: 'Ожидание', DONE: 'Решена', CANCELLED: 'Отменена' };
      const reasons = { START: 'Начать работу', RESUME: 'Продолжить', WAIT: 'Ждать ответа', RESOLVED: 'Вопрос решён',
        DUPLICATE: 'Дубликат', WITHDRAWN: 'Запрос отозван', REOPEN: 'Открыть заново', taskAdd: 'Создана', taskAssign: 'Переназначена',
        noteAdd: 'Создана', noteEdit: 'Исправлена', noteErase: 'Текст удалён', CUSTOMER_REQUEST: 'Просьба клиента', CORRECTION: 'Исправление' };
      const languages = { RU: 'Русский', EN: 'Английский' };
      const addresses = { FORMAL: 'На вы', INFORMAL: 'На ты' };
      const titles = { notes: 'Внутренние заметки', tasks: 'Задачи по клиенту', preferences: 'Обслуживание на станции', taskQueue: 'Открытые задачи команды' };
      const panel = node('div', null, 'work stack');
      area.replaceChildren(panel);
      const active = () => panel.isConnected && !blocked && !destroyed && !writing;
      const load = (next = {}) => { if (active()) team(area, c, mode, next); };
      const refresh = () => load(view);
      const command = { action: mode, ...card, ...view };
      if (!prefs && actions.has('rights')) command.includeQuotes = true;
      panel.append(notice('Загружаем данные…'));
      function save(input) {
        if (!active()) return;
        const change = Object.freeze({ ...card, ...input, commandKey: window.crypto.randomUUID() });
        const commit = () => {
          uncertain = false;
          if (!active()) return;
          panel.replaceChildren(notice('Сохраняем изменения…'));
          run(change, result => {
            check(sourceId(result.item) && version(result.version));
            load();
          }, error => {
            if (error === conflict) {
              panel.replaceChildren(notice('Версия изменилась. Обновите данные и проверьте правку.', true),
                button('Обновить', () => load()));
            } else {
              uncertain = true;
              const siblings = [...article.children, get('aside'), get('.bar')].filter(el => el && !el.contains(panel));
              for (const el of siblings) el.inert = true;
              const resume = fn => {
                if (!active()) return;
                for (const el of siblings) el.inert = false;
                uncertain = false;
                fn();
              };
              panel.replaceChildren(notice('Результат неизвестен. Повтор использует тот же ключ.', true),
                button('Повторить сохранение', () => resume(commit)), button('Сверить состояние', () => resume(() => load())));
              panel.querySelector('button').focus();
            }
          });
        };
        commit();
      }
      function editor(title, submitText, prepare) {
        const form = node('form');
        form.autocomplete = 'off';
        form.append(node('h3', title));
        const values = {};
        const line = node('div', null, 'fields');
        const input = (key, caption, type, value = '', required = true) => {
          const field = typeof type === 'string' ? node('input') : choice('Выберите', type);
          if (typeof type === 'string') field.type = type;
          field.required = required;
          field.value = value;
          field.setAttribute('aria-label', caption);
          const label = node('label', caption);
          label.append(field);
          (key === 'body' ? form : line).append(label);
          values[key] = field;
          return field;
        };
        prepare(input);
        form.append(line);
        const confirm = node('button', submitText, 'primary');
        confirm.type = 'submit';
        const feedback = node('div');
        form.append(confirm, feedback);
        form.addEventListener('submit', event => {
          event.preventDefault();
          if (!active() || !form.isConnected) return;
          const fields = {};
          for (const [k, field] of Object.entries(values)) {
            const v = field.value.trim();
            if (k === 'body' || k === 'query') {
              if ((k === 'body' && !v) || !safeText(v)) {
                feedback.replaceChildren(notice('Уберите контакты, ссылки, длинные номера и специальные символы.', true));
                return;
              }
            }
            if (k === 'pin' || k === 'due') {
              if (v && !(Date.parse(v) > Date.now())) {
                feedback.replaceChildren(notice('Укажите будущее время.', true));
                return;
              }
              fields[k] = v ? new Date(v).toISOString() : null;
            } else if (v) fields[k] = k === 'priority' ? Number(v) : v;
          }
          form.commit(fields);
        });
        return form;
      }
      const safeText = v => /^[\p{L}\d .,!?()«»—–:-]*$/u.test(v) && v.replace(/\D/g, '').length < 7 &&
        !/(?:https?|www|парол|токен|паспорт|секрет|password|token)/iu.test(v);
      function addRef(input) {
        if (!actions.has('rights')) return;
        const ref = input('ref', 'Расчёт (необязательно)', 'text', '', false);
        ref.placeholder = 'Q-17';
        ref.pattern = 'Q-[0-9]{1,9}';
      }
      function noteForm(row) {
        const form = editor(row ? 'Изменить заметку' : 'Новая заметка', 'Сохранить заметку', input => {
          input('body', 'Текст без контактов и секретов', 'text', row?.body || '').maxLength = 280;
          if (!row) {
            input('category', 'Тема', categories, 'PRICE');
            input('visibility', 'Видимость', { TEAM: 'Моя команда', STATION: 'Вся станция' }, 'TEAM');
            addRef(input);
          }
          let pin = '';
          if (row?.pin && Date.parse(row.pin) > Date.now()) {
            const date = new Date(row.pin);
            pin = new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
          }
          input('pin', 'Закрепить до (местное время)', 'datetime-local', pin, false);
        });
        form.commit = fields => save(row ? { action: 'noteEdit', item: row.item, version: row.version, ...fields } :
          { action: 'noteAdd', ...fields });
        return form;
      }
      run(command, data => {
        check(Array.isArray(data.items) && data.items.length <= 20 && Array.isArray(data.members));
        const members = Object.fromEntries(data.members.map(alias => [alias, alias]));
        const top = node('header', null, 'line');
        top.append(node('h3', view.item ? 'История изменений' : titles[mode]), button('Обновить', refresh));
        if (view.item || view.query) top.append(button('Все записи', () => load()));
        panel.replaceChildren(top);
        if (notes) panel.append(notice('Внутренняя запись. Клиент её не видит. Не указывайте персональные данные.'));
        if (!view.item && !view.offset) {
          if (notes) {
            const search = editor('Поиск по текущему тексту', 'Искать', input => {
              input('query', 'Поиск в заметках', 'search', view.query || '', false).maxLength = 120;
            });
            search.commit = load;
            panel.append(search);
            if (actions.has('noteAdd') && !view.query) panel.append(noteForm());
          } else if (mode === 'tasks' && actions.has('taskAdd')) {
            const form = editor('Новое поручение', 'Создать задачу', input => {
              input('category', 'Задача', categories, 'PRICE');
              input('assignee', 'Исполнитель', members);
              input('priority', 'Приоритет', { 1: 'Высокий', 2: 'Обычный', 3: 'Низкий' }, '2');
              input('due', 'Срок (местное время)', 'datetime-local');
              addRef(input);
            });
            form.commit = fields => save({ action: 'taskAdd', ...fields });
            panel.append(form);
          } else if (prefs) {
            panel.append(notice('Локальные предпочтения. Контакты и данные для входа здесь не меняются.'));
            if (actions.has('preferenceEdit')) {
              const last = data.items[0];
              const form = editor('Предпочтения клиента', 'Сохранить профиль', input => {
                input('language', 'Язык общения', languages, last?.language);
                input('address', 'Обращение', addresses, last?.address);
                input('reason', 'Основание', { CUSTOMER_REQUEST: reasons.CUSTOMER_REQUEST, CORRECTION: reasons.CORRECTION });
              });
              form.commit = fields => save({ action: 'preferenceEdit', version: last?.version || 0, ...fields });
              panel.append(form);
            }
          }
        }
        if (!data.items.length) panel.append(notice(view.query ? 'Совпадений нет.' : 'Записей пока нет.'));
        for (const row of data.items) {
          check(sourceId(row.item) && version(row.version));
          const entry = node('section', null, 'group');
          const head = node('header', null, 'line');
          head.append(node('h3', prefs ? languages[row.language] + ' · ' + addresses[row.address] : categories[row.category]),
            node('span', 'Версия ' + row.version, 'badge'));
          if (row.ref) head.append(node('strong', reference(row.ref)));
          if (row.pin && Date.parse(row.pin) > Date.now()) head.append(node('small', 'Закреплено до ' + time(row.pin)));
          entry.append(head, node('small', time(row.at) + ' · ' + row.actor + ' · ' + reasons[row.reason]));
          const tools = node('div', null, 'line');
          const edit = { item: row.item, version: row.version };
          if (notes) {
            entry.append(node('p', row.body || 'Текст удалён'), node('small', 'Автор ' + row.author +
              (row.visibility === 'TEAM' ? ' · Команда' : ' · Станция')));
            if (row.body && !view.item) {
              if (actions.has('noteEdit')) tools.append(button('Изменить', () => entry.replaceChildren(noteForm(row), button('Отмена', refresh))));
              if (actions.has('noteErase')) tools.append(button('Удалить текст', () => tools.replaceChildren(
                notice('Текст будет удалён из всех версий заметки.', true),
                button('Удалить во всех версиях', () => save({ action: 'noteErase', ...edit }), 'danger'), button('Отмена', refresh))));
            }
          } else if (!prefs) {
            entry.append(sheet(['Состояние', states[row.state]], ['Исполнитель', row.assignee],
              ['Приоритет', ['','Высокий','Обычный','Низкий'][row.priority]], ['Срок', time(row.due)]));
            if (row.overdue) entry.append(notice('Срок истёк', true));
            if (all) tools.append(button('Открыть карточку', () => open(row.source)));
            else if (!view.item) {
              if (actions.has('taskAssign') && !['DONE','CANCELLED'].includes(row.state)) {
                const form = editor('Передать задачу', 'Переназначить', input => {
                  input('assignee', 'Новый исполнитель', Object.fromEntries(data.members.filter(a => a !== row.assignee).map(a => [a,a])));
                });
                form.commit = fields => save({ action: 'taskAssign', ...edit, ...fields });
                if (data.members.some(a => a !== row.assignee)) entry.append(form);
              }
              if (actions.has('taskMove')) {
                const choices = { NEW: ['START'], WORKING: ['WAIT','RESOLVED'], WAITING: ['RESUME','RESOLVED'],
                  DONE: ['REOPEN'], CANCELLED: ['REOPEN'] }[row.state];
                if (!choices.includes('REOPEN')) choices.push('DUPLICATE','WITHDRAWN');
                const statesByReason = { START: 'WORKING', RESUME: 'WORKING', WAIT: 'WAITING', RESOLVED: 'DONE',
                  DUPLICATE: 'CANCELLED', WITHDRAWN: 'CANCELLED', REOPEN: 'NEW' };
                const form = editor('Изменить состояние', 'Подтвердить переход', input => {
                  input('reason', 'Действие и основание', Object.fromEntries(choices.map(k => [k, reasons[k] + ' → ' + states[statesByReason[k]]])));
                });
                form.commit = fields => save({ action: 'taskMove', ...edit, ...fields, state: statesByReason[fields.reason] });
                entry.append(form);
              }
            }
          }
          if (!all && !prefs && !view.item) tools.append(button('История изменений', () => load({ item: row.item })));
          entry.append(tools);
          panel.append(entry);
        }
        const pager = node('div', null, 'line');
        if (view.offset) pager.append(button('Назад', () => load({ ...view, offset: view.offset - 20 })));
        if (data.next != null) pager.append(button('Далее', () => load({ ...view, offset: data.next })));
        panel.append(pager);
      }, () => failure(panel, refresh));
    }

    function showCard(c, eventId) {
      const receivedAt = time(new Date().toISOString());
      const intro = node('header', null, 'stack');
      const heading = node('h2', c.name);
      heading.tabIndex = -1;
      const badges = node('div', null, 'line');
      badges.append(node('span', providers[c.provider], 'badge'),
        node('span', states[c.state], c.state === 'REVIEW' ? 'badge review' : 'badge'));
      const level = node('span', null, 'badge');
      level.hidden = true;
      badges.append(level);
      intro.append(heading, badges, node('small', station + ' · ' + c.contact + ' · Версия ' + c.version));
      const section = node('section', null, 'stack');
      const nav = node('nav', null, 'tabs');
      nav.setAttribute('aria-label', 'Разделы карточки');
      function tab(title, render) {
        const entry = button(title, () => {
          if (writing || destroyed || blocked) return;
          clearPending();
          for (const item of nav.children) item.setAttribute('aria-pressed', String(entry === item));
          render();
        });
        entry.setAttribute('aria-pressed', 'false');
        nav.append(entry);
        return entry;
      }
      let eventTab, incidentTab, jump;
      const go = target => {
        jump = target;
        const entry = target.ticketId ? incidentTab : eventTab;
        entry?.click();
        entry?.focus();
      };
      const main = tab('Обзор', () => overview(section, c, receivedAt, level, go));
      if (actions.has('lunda') && (c.userId || (c.state === 'GUEST' && c.provider === 'LUNDA')))
        tab('Лунда', () => lunda(section, c));
      if (c.userId) {
        if (canAnalyze) tab('Аналитика клиента', () => analytics(section, c.userId));
        const kinds = Object.keys(ownerActions).filter(k => actions.has('owner.' + k) && actions.has(ownerActions[k][1]) &&
          (k !== 'RESTORE' || actions.has('finance')));
        if (actions.has('offers') && kinds.length) tab('Действия', () => ownerPanel(section, c, kinds));
        for (const [action, title] of Object.entries(sections)) {
          if (actions.has(action)) tab(title, () => journey(section, c.userId, action, go));
        }
        if (typeof options.dialogs === 'function' && (!restricted || pilot.mode === 'SUPPORT'))
          tab('Обращения', () => cases(section, c));
        for (const [action, title] of Object.entries({ notes: 'Заметки', tasks: 'Задачи', preferences: 'Профиль' })) {
          if (actions.has(action)) tab(title, () => team(section, c, action));
        }
        if (actions.has('events')) eventTab = tab('Лента', () => {
          timeline(section, c, jump || {});
          jump = null;
        });
        if (actions.has('incidents')) incidentTab = tab('Инциденты', () => {
          incidents(section, c.userId, jump?.ticketId, go);
          jump = null;
        });
        const history = () => {
          section.replaceChildren(notice('Загружаем участия…'));
          run({ action: 'history', id: c.userId }, rows => {
            check(Array.isArray(rows) && rows.length <= 100);
            section.replaceChildren(notice(rows.length ? 'Подтверждённые участия на станции · до 100' : 'Участий нет.'));
            for (const { object_id: id, participant } of rows) {
              check(sourceId(id) && known(roles, participant));
              section.append(detail(roles[participant], id));
            }
          }, () => failure(section, history));
        };
        if (actions.has('history')) tab('Участия', history);
      }
      const compare = () => {
        section.replaceChildren(notice('Сверяем связь…'));
        run({ action: 'compare', id: c.id }, result => renderComparison(section, c.id, result, c),
          () => failure(section, compare));
      };
      if (actions.has('compare')) tab('Связь', compare);
      article.replaceChildren(button('← К списку', back, 'back'), intro, nav, section);
      if (eventId && eventTab) go({ eventId });
      else main.click();
      heading.focus();
    }

    function open(id, compare = false, eventId = null) {
      if (uncertain || !actions.has(compare ? 'compare' : 'card') || !sourceId(id) || writing || blocked || destroyed) return;
      selected = { id, compare, eventId: sourceId(eventId) };
      grid.classList.add('show');
      for (const item of results.querySelectorAll('.person')) {
        item.setAttribute('aria-pressed', String(item.dataset.id === id));
      }
      const body = node('section', null, 'stack');
      body.append(notice('Загружаем сведения…'));
      article.replaceChildren(button('← К списку', back, 'back'), body);
      return run({ action: compare ? 'compare' : 'card', id }, result => {
        if (compare) {
          const heading = node('h2', 'Проверка связи');
          heading.tabIndex = -1;
          const controls = node('div', null, 'stack');
          renderComparison(controls, id, result);
          body.replaceChildren(heading, detail('ID источника', id), controls);
          heading.focus();
        } else {
          const c = record(result);
          check(c.id === id);
          showCard(c, selected.eventId);
        }
      }, () => failure(body, () => open(id, compare, eventId)));
    }

    function reload() {
      if (uncertain || writing) return;
      if (selected?.teamQueue) return teamQueue();
      if (selected?.automations) return automations();
      if (selected?.analytics) return analytics();
      if (selected?.diagnostics) return diagnostics();
      if (selected) return open(selected.id, selected.compare, selected.eventId);
      return loadPage();
    }

    function destroy() {
      destroyed = true;
      stopExpiry();
      clearPending();
      window.removeEventListener('pagehide', lock);
      container.remove();
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      resetPage();
    });
    form.addEventListener('reset', () => {
      clearPending();
      searchTimer = setTimeout(() => resetPage(), 0);
    });
    form.addEventListener('input', event => {
      if (blocked || destroyed || writing) return;
      clearPending();
      emptyCard();
      results.replaceChildren(notice('Обновляем список…'));
      searchTimer = setTimeout(() => resetPage(), event.target === query ? 400 : 0);
    });
    search.addEventListener('click', () => resetPage());
    queue.addEventListener('click', () => resetPage(true));
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && selected) {
        event.preventDefault();
        event.stopPropagation();
        back();
      }
    });
    window.addEventListener('pagehide', lock, { once: true });
    if (restricted) {
      try {
        sessionChannel = new window.BroadcastChannel('phab-admin-session');
        sessionChannel.onmessage = event => {
          if (event.data === 'changed' && !destroyed && !blocked) lock();
        };
      } catch {
        // If cross-tab notifications are unavailable, never leave an unattended card visible.
        window.addEventListener('blur', lock, { once: true });
      }
      window.addEventListener('focus', checkExpiry);
      checkExpiry();
    }
    if (initialId) open(initialId, false, options.initialEvent);
    else loadPage();
    return { reload, open: id => open(id), busy: () => (writing || uncertain) && !blocked, destroy };
  }

  window.PHABCustomers = Object.freeze({ enabled, sourceId, mount, objectRef, parseFactLink });
})();
