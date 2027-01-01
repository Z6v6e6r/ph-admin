(function (global) {
  'use strict';
  // This script is loaded directly by the offline test harness. It is not a
  // public SDK module and does not discover endpoints or accept session data.
  const sections = ['profiles', 'sales'];
  const reasons = {
    ambiguous_profile: 'У одного контакта несколько активных профилей',
    CAPTURE_WITHOUT_CONFIRMED_SLOT: 'Оплата прошла без подтверждённой брони',
    UNKNOWN_ATTEMPT: 'Статус платежа уточняется',
    RECEIPT_OVERDUE: 'Истёк срок выдачи чека',
    REFUND_UNVERIFIED: 'Возврат не подтверждён',
    PAYOUT_MISMATCH: 'Выплата не совпала с выпиской',
    PROTECTION_LOST: 'Время на корте больше не защищено',
    PAYOUT_PENDING: 'Ожидается выплата',
    SOURCE_MISSING: 'Недостаточно данных для сверки',
    SERVICE_UNKNOWN: 'Оказание услуги уточняется',
    DEBT_OPEN: 'Остался долг',
    PAYMENT_ABANDONED: 'Оплата не завершена',
    open: 'Требуется ручная сверка'
  };
  const notices = {
    loading: ['Проверяем данные…', ''],
    empty: ['Нет задач по профилям', 'Проверены открытые задачи всей станции.'],
    matched: ['Расхождений нет', 'Продажи за выбранный день сверены.'],
    incomplete: ['Сверка не завершена', 'Нет полных данных по продажам или защите кортов. Заказы скрыты.'],
    stale: ['Данные устарели', 'Обновите список для повторной сверки.'],
    forbidden: ['Нет доступа', 'Проверьте права на эту станцию и действительность сессии.'],
    unavailable: ['Источник недоступен', 'Обновите список позже.'],
    recheck: ['Задача изменилась', 'Обновите список перед передачей.'],
    invalid: ['Не удалось проверить данные', 'Данные скрыты. Повторите проверку.']
  };
  const css = `
    .phr {color:#132e37;background:#f2f6f7;border-radius:20px;padding:clamp(14px,3vw,32px);max-width:1060px;
      margin:0 auto;font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
    .phr * {box-sizing:border-box}
    .phr h2,.phr h3,.phr p,.phr ul {margin:0}
    .phr h2 {font-size:clamp(25px,3vw,34px);line-height:1.28;letter-spacing:-.03em}
    .phr h3 {font-size:19px;letter-spacing:-.02em}
    .phr .phr-head {display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
    .phr .phr-over {color:#136152;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
    .phr button {font:inherit;font-weight:600;cursor:pointer;min-height:44px;background:#07574c;color:white;
      border:0;border-radius:10px;padding:10px 17px}
    .phr button:hover {background:#11433d}
    .phr button:focus-visible {outline:3px solid #006cb1;outline-offset:3px}
    .phr .phr-grid {margin:20px 0 14px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(345px,100%),1fr));gap:16px}
    .phr .phr-card {border-radius:16px;border:1px solid #d5e0e1;background:white;padding:clamp(14px,2.1vw,22px)}
    .phr .phr-sub {color:#506772;font-size:14px}
    .phr .phr-note {margin:16px 0 6px;padding:10px 12px;border-radius:9px;color:#664000;background:#fff2d6;font-weight:600}
    .phr .phr-ok {color:#105f4c;background:#e2f5ee}
    .phr .phr-neutral {color:#405966;background:#edf3f6}
    .phr ul {list-style:none;padding:0}
    .phr li {padding:14px 0;border-bottom:1px solid #dfe7ea}
    .phr li:last-child {border-bottom:0}
    .phr .phr-ref {font:600 13px/1.7 ui-monospace,monospace;color:#49626b}
    .phr .phr-more {background:white;color:#07574c;border:1px solid #8aaba8;width:100%}
    .phr .phr-more:hover {background:#f0f8f6}
    .phr .phr-actions {display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
    .phr .phr-actions button {font-size:14px;padding:8px 11px}
    .phr .phr-actions .phr-more {width:auto}
    .phr .phr-actions button:disabled {background:#e2ebec;color:#405966;cursor:default}
    .phr .phr-result {margin-top:8px;font-size:14px;color:#24534c}
  `;

  function node(tag, label, cls) {
    const element = document.createElement(tag);
    if (label) element.textContent = label;
    if (cls) element.className = cls;
    return element;
  }

  function verified(data, section, day) {
    const failed = { status: 'invalid' };
    if (!data || data.section !== section || !Array.isArray(data.items)) return failed;
    const { items, status, context, ttlMs } = data;
    if (['forbidden', 'session_revoked', 'unavailable', 'invalid'].includes(status)) return items.length ? failed : { status };
    const profiles = section === 'profiles';
    if (data.day !== day || typeof context !== 'string' || !/^[a-f0-9]{64}$/.test(context) ||
        !(profiles ? ['open', 'empty'] : ['open', 'matched', 'stale', 'incomplete']).includes(status) ||
        items.length > (profiles ? 100 : 5000) || (status === 'open') !== (items.length > 0)) return failed;
    if (!profiles && ['open', 'matched'].includes(status) &&
        (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 900001)) return failed;
    const refs = new Set();
    for (const item of items) {
      if (!item || refs.has(item.ref) || !Array.isArray(item.reasons) || !item.reasons.length ||
          item.reasons.length > Object.keys(reasons).length) return failed;
      if (item.proof !== undefined && (!item.ref || typeof item.proof !== 'string' ||
          !/^[a-f0-9]{64}$/.test(item.proof))) return failed;
      refs.add(item.ref);
      if (item.ref === null ? profiles || items.length !== 1 || item.reasons[0] !== 'open' :
          typeof item.ref !== 'string' || !/^[a-f0-9]{12}$/.test(item.ref)) return failed;
      if (profiles && item.reasons.length !== 1) return failed;
      for (const code of item.reasons) {
        if (typeof code !== 'string' || !Object.hasOwn(reasons, code) ||
            profiles !== (code === 'ambiguous_profile')) return failed;
      }
    }
    return { status, items, context, ttlMs };
  }

  function create(root, api, scope) {
    const { protocol, hostname, href } = global.location;
    const local = href === 'about:blank' || protocol === 'file:' ||
      (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
    if (!local || global !== global.top || scope?.environment !== 'test' || typeof api?.read !== 'function' ||
        typeof scope.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(scope.day) ||
        !Number.isFinite(Date.parse(scope.day)) || new Date(scope.day).toISOString().slice(0, 10) !== scope.day) {
      throw Error('PILOT_PREVIEW_FORBIDDEN');
    }
    const day = scope.day;
    const review = typeof api.handoff === 'function' && typeof api.receipt === 'function';
    const decisions = review && typeof api.requestReview === 'function' && typeof api.decision === 'function';
    const revisions = [0, 0];
    let active = true;
    let generation = 0;
    let expiry;
    const pending = new Set();
    const panel = node('section', '', 'phr');
    panel.setAttribute('aria-label', 'Задачи смены');
    const head = node('div', '', 'phr-head');
    const label = node('div');
    label.append(node('p', review ? 'Тестовый стенд · Разбор задач' : 'Тестовый стенд · Только чтение', 'phr-over'), node('h2', 'Задачи смены'));
    const refresh = node('button', 'Обновить задачи');
    refresh.type = 'button';
    refresh.addEventListener('click', load);
    head.append(label, refresh);
    const grid = node('div', '', 'phr-grid');
    const bodies = sections.map((section, index) => {
      const card = node('section', '', 'phr-card');
      const name = index ? 'Сверка продаж' : 'Конфликты профилей';
      card.setAttribute('aria-label', name);
      const body = node('div');
      body.setAttribute('aria-live', 'polite');
      card.append(node('h3', name), node('p', index ? day.split('-').reverse().join('.') + ' · Москва' :
        'Открытые задачи всей станции', 'phr-sub'), body);
      grid.append(card);
      return body;
    });
    panel.append(head, grid, node('p', decisions ?
      'Проверяющий принимает решение отдельно. Запись в журнале не меняет профили, заказы или платежи.' : review ?
      'Подтверждённая передача оставляет задачу открытой. Изменения профилей и платежей недоступны.' :
      'Для разбора передайте номер задачи ответственному сотруднику.', 'phr-sub'));
    const style = node('style', css);

    // Only the explicit decision host exposes these methods. Restore visible
    // rows from the journal, never by repeating a handoff or an owner request.
    function decisionActions(index, task, row, hideOne) {
      const request = generation, revision = revisions[index];
      let hidden = false;
      const current = () => !hidden && active && !document.hidden && request === generation && revision === revisions[index];
      const note = node('p', '', 'phr-result');
      note.setAttribute('role', 'status');
      const group = node('div', '', 'phr-actions');
      const send = node('button', 'Передать на разбор');
      const ask = node('button', 'Запросить проверку');
      const read = node('button', 'Прочитать решение', 'phr-more');
      for (const button of [send, ask, read]) {
        button.type = 'button';
        button.hidden = true;
        group.append(button);
      }
      row.append(note, group);
      let busy = false, attempted = false;
      async function run(method, button) {
        if (!current() || busy || (button && (button.hidden || button.disabled))) return;
        busy = true;
        if (method === 'handoff') attempted = true;
        send.disabled = ask.disabled = read.disabled = true;
        note.textContent = method === 'handoff' ? 'Передаём задачу…' :
          method === 'requestReview' ? 'Запрашиваем заключение…' : 'Читаем журнал…';
        const call = name => bounded(() => current() && api[name](sections[index], task.ref, task.proof));
        let result = await call(method);
        if (!current()) return;
        const hasReceipt = value => typeof value?.receipt === 'string' && /^[a-f0-9]{12}$/.test(value.receipt);
        if ((method === 'handoff' && result?.status === 'accepted' && hasReceipt(result)) ||
            (method === 'requestReview' && ['pending', 'request_forbidden'].includes(result?.status))) {
          method = 'decision';
          result = await call(method);
          if (!current()) return;
        }
        if (result?.status === 'session_revoked') {
          revokeSession();
          return;
        }
        if (result?.status === 'row_forbidden') {
          hidden = true;
          hideOne();
          row.replaceChildren(node('p', 'Задача недоступна', 'phr-sub'));
          if (button) refresh.focus?.();
          return;
        }
        if (result?.status === 'forbidden' || result?.status === 'recheck') {
          if (index === 1) global.clearTimeout(expiry);
          show(index, result);
          return;
        }
        send.hidden = ask.hidden = true;
        read.hidden = false;
        if (method === 'decision' && result?.status === 'missing' && !attempted) {
          note.textContent = 'Ещё не передано';
          send.hidden = false;
          read.hidden = true;
        } else if (method === 'decision' && result?.status === 'pending' && hasReceipt(result)) {
          attempted = true;
          note.textContent = 'Передача подтверждена · Квитанция ' + result.receipt.toUpperCase() +
            '. Решения в журнале пока нет.';
          ask.hidden = result.canRequest !== true;
        } else if (method !== 'handoff' && ['resolved', 'rejected'].includes(result?.status) && hasReceipt(result)) {
          attempted = true;
          note.textContent = (result.status === 'resolved' ? 'Проверяющий отметил «Решено»' :
            'Проверяющий отклонил обращение') + ' · Решение ' + result.receipt.toUpperCase();
        } else {
          note.textContent = 'Результат не подтверждён. Прочитайте решение из журнала.';
        }
        busy = false;
        send.disabled = ask.disabled = read.disabled = false;
        if (button && button.hidden) (ask.hidden ? read : ask).focus?.();
      }
      send.addEventListener('click', () => run('handoff', send));
      ask.addEventListener('click', () => run('requestReview', ask));
      read.addEventListener('click', () => run('decision', read));
      void run('decision');
    }

    function actions(index, task, row, hideOne) {
      if (!review || !task.proof) return;
      if (decisions) return decisionActions(index, task, row, hideOne);
      const request = generation;
      const group = node('div', '', 'phr-actions');
      const send = node('button', 'Передать на разбор');
      const lookup = node('button', 'Проверить журнал', 'phr-more');
      const note = node('p', '', 'phr-result');
      note.setAttribute('role', 'status');
      send.type = lookup.type = 'button';
      group.append(send, lookup);
      row.append(group, note);
      let attempted = false;
      async function run(method) {
        if (!active || request !== generation || lookup.disabled || (method === 'handoff' && attempted)) return;
        if (method === 'handoff') attempted = true;
        send.disabled = lookup.disabled = true;
        note.textContent = 'Проверяем передачу…';
        const result = await bounded(() => api[method](sections[index], task.ref, task.proof));
        if (!active || request !== generation) return;
        if (result?.status === 'forbidden' || result?.status === 'recheck') {
          if (index === 1) global.clearTimeout(expiry);
          show(index, result);
          return;
        }
        if (result?.status === 'accepted' && typeof result.receipt === 'string' && /^[a-f0-9]{12}$/.test(result.receipt)) {
          attempted = true;
          note.textContent = 'Передача подтверждена · Квитанция ' + result.receipt.toUpperCase();
        } else if (method === 'receipt' && result?.status === 'missing') {
          note.textContent = 'Квитанции пока нет. Задача остаётся открытой.';
        } else {
          note.textContent = 'Передача не подтверждена. Проверьте журнал.';
        }
        send.disabled = attempted;
        lookup.disabled = false;
      }
      send.addEventListener('click', () => run('handoff'));
      lookup.addEventListener('click', () => run('receipt'));
    }

    function show(index, data) {
      revisions[index]++;
      const body = bodies[index];
      const { status, items } = data;
      if (status !== 'open') {
        const [title, detail] = notices[status];
        const tone = ['empty', 'matched'].includes(status) ? ' phr-ok' :
          ['loading', 'forbidden'].includes(status) ? ' phr-neutral' : '';
        body.replaceChildren(node('p', title, 'phr-note' + tone), node('p', detail, 'phr-sub'));
        return;
      }
      const list = node('ul');
      const more = node('button', 'Показать ещё', 'phr-more');
      more.type = 'button';
      let available = items.length;
      const count = node('p', 'Требуют проверки · ' + available, 'phr-note');
      const hideOne = () => {
        available--;
        count.textContent = available ? 'Требуют проверки · ' + available : 'Нет доступных задач';
      };
      let shown = 0;
      function batch() {
        for (const task of items.slice(shown, shown + 8)) {
          const row = node('li');
          row.append(node('p', task.ref ? '№ ' + task.ref.toUpperCase() : 'Весь день', 'phr-ref'));
          for (const code of task.reasons) row.append(node('p', reasons[code]));
          actions(index, task, row, hideOne);
          list.append(row);
          shown++;
        }
        more.hidden = shown === items.length;
      }
      more.addEventListener('click', batch);
      batch();
      body.replaceChildren(count, list, more);
    }

    function clear() {
      generation++;
      global.clearTimeout(expiry);
      for (const stop of pending) stop();
      for (const body of bodies) body.replaceChildren();
    }
    function revokeSession() {
      clear();
      sections.forEach((_, i) => show(i, { status: 'forbidden' }));
      refresh.focus?.();
    }
    function bounded(operation) {
      return new Promise(resolve => {
        let timer;
        const stop = () => finish({ status: 'unavailable' });
        function finish(value) {
          global.clearTimeout(timer);
          pending.delete(stop);
          resolve(value);
        }
        pending.add(stop);
        timer = global.setTimeout(stop, 10000);
        Promise.resolve().then(() => pending.has(stop) && operation()).then(finish).catch(stop);
      });
    }
    async function load() {
      if (!active || document.hidden) return;
      clear();
      const request = generation;
      root.replaceChildren(style, panel);
      sections.forEach((_, i) => show(i, { status: 'loading' }));
      const start = Date.now();
      const results = await Promise.all(sections.map(section =>
        bounded(async () => verified(await api.read(section), section, day))));
      if (!active || request !== generation) return;
      if (results.some(data => data.status === 'session_revoked')) {
        revokeSession();
        return;
      }
      if (results[0].context && results[1].context && results[0].context !== results[1].context) {
        sections.forEach((_, i) => show(i, { status: 'invalid' }));
        return;
      }
      const sales = results[1];
      if (sales.status === 'matched' || sales.status === 'open') {
        const left = sales.ttlMs - (Date.now() - start);
        const expire = () => {
          if (active && request === generation) show(1, { status: 'stale' });
        };
        if (left < 1 || left > sales.ttlMs) sales.status = 'stale';
        else expiry = global.setTimeout(expire, left);
      }
      results.forEach((data, i) => show(i, data));
    }
    function visibility() {
      if (document.hidden) clear();
      else load();
    }
    function destroy() {
      active = false;
      clear();
      root.replaceChildren();
      document.removeEventListener('visibilitychange', visibility);
      global.removeEventListener('pagehide', destroy);
    }
    document.addEventListener('visibilitychange', visibility);
    global.addEventListener('pagehide', destroy);
    return { load, destroy };
  }
  global.PHABPilotReview = Object.freeze({ create });
})(window);
