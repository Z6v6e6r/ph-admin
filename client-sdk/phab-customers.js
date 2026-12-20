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
  const known = (labels, key) => typeof key === 'string' && Object.hasOwn(labels, key);
  const version = value => Number.isSafeInteger(value) && value > 0;
  const denied = Symbol('denied');

  function check(valid) {
    if (!valid) throw new Error('CUSTOMER_RESPONSE_INVALID');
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

  async function send(fetcher, station, command, signal) {
    check(validStation(station));
    const headers = { 'Content-Type': 'application/json', 'X-Customer-Request': '1' };
    if (command.commandKey) headers['Idempotency-Key'] = command.commandKey;
    const response = await fetcher('/api/admin/customers/' + station + '/command', {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', referrerPolicy: 'strict-origin',
      cache: 'no-store', redirect: 'error', headers, body: JSON.stringify(command), signal
    });
    if (response.status === 401 || response.status === 403) throw denied;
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

  // Static template only. Provider values and search terms never enter an HTML string.
  const layout = `<style>
    :host{display:block;container-type:inline-size;font:15px/1.45 system-ui,sans-serif;color:#14253b;
      --line:#dce4ef;--muted:#52647a;--blue:#174ec1;--tint:#edf3ff}
    *{box-sizing:border-box;min-width:0;overflow-wrap:anywhere}
    [hidden]{display:none!important}
    h2,h3,p{margin:0}h2{font-size:23px;letter-spacing:-.6px}h3{font-size:18px}
    small,.hint{display:block;color:var(--muted);font-size:13px;font-weight:400}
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
        <input aria-label="Поиск клиентов" placeholder="Имя, контакт или ID" type="search" maxlength="120" spellcheck="false">
        <div class="fields"><select aria-label="Статус связи"><option value="">Все статусы</option></select>
        <select aria-label="Источник"><option value="">Все источники</option></select></div>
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
    if (typeof onReturn === 'function') get('.bar').append(button('← В диалог', onReturn));

    let request = null;
    let destroyed = false;
    let blocked = false;
    let writing = false;
    let selected = null;
    let queueMode = false;
    let page = 0;
    let cursors = [null];
    let searchTimer;

    function clearPending() {
      clearTimeout(searchTimer);
      request?.abort();
      request = null;
    }

    function lock() {
      clearPending();
      blocked = true;
      selected = null;
      form.reset();
      cursors = [];
      results.replaceChildren();
      article.replaceChildren();
      grid.className = 'locked';
      grid.replaceChildren(notice('Нет доступа к разделу или объекту. Проверьте станцию и права сотрудника.', true));
    }

    // Only the active view may consume a result. Navigation never resubmits a write.
    async function run(command, success, failure) {
      if (destroyed || blocked || writing) return;
      clearPending();
      if (!actions.has(command.action)) return lock();
      const controller = new AbortController();
      request = controller;
      const timer = setTimeout(() => controller.abort(), 15000);
      writing = !!command.commandKey;
      grid.inert = writing;
      let result;
      let error;
      try {
        result = await send(fetcher, station, command, controller.signal);
      } catch (reason) {
        error = reason;
      } finally {
        clearTimeout(timer);
      }
      if (destroyed || request !== controller) return;
      request = null;
      writing = false;
      grid.inert = false;
      if (error === denied) return lock();
      try {
        if (error || controller.signal.aborted) throw new Error();
        success(result);
      } catch {
        failure();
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
      if (writing || blocked || destroyed) return;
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
      if (!queueMode && kind.value) command.kind = kind.value;
      if (!queueMode && provider.value) command.provider = provider.value;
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

    function timeline(target, id, after) {
      target.replaceChildren(notice('Загружаем ленту…'));
      const command = { action: 'events', id };
      if (after) command.after = after;
      run(command, data => {
        check(Array.isArray(data.items) && data.items.length <= 100 &&
          (data.next === null || (typeof data.next === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(data.next))));
        const list = node('div', null, 'stack');
        for (const row of data.items) {
          check(sourceId(row.id) && sourceId(row.objectId) && version(row.objectVersion));
          const entry = node('div', null, 'event');
          const code = known(events, row.code) ? events[row.code] : 'Другое событие';
          const type = known(eventTypes, row.eventType) ? eventTypes[row.eventType] : 'Событие';
          entry.append(node('small', time(row.occurredAt)), node('strong', type + ' · ' + code));
          const participant = row.participant === 'REQUESTER' ? 'Инициатор' : roles[row.participant];
          if (typeof participant === 'string') entry.append(node('small', participant));
          if (['LK1', 'LK2_WEB', 'IOS', 'ANDROID', 'WIDGET', 'CUP', 'WORKER'].includes(row.channel)) {
            entry.append(node('small', row.channel));
          }
          entry.append(detail('Объект · версия ' + row.objectVersion, row.objectId));
          if (sourceId(row.operationId)) entry.append(detail('Операция', row.operationId));
          list.append(entry);
        }
        if (!data.items.length) list.append(notice('На этой странице событий нет.'));
        if (after) list.append(button('К началу ленты', () => timeline(target, id)));
        if (data.next) list.append(button('Ранее →', () => timeline(target, id, data.next)));
        target.replaceChildren(list);
      }, () => failure(target, () => timeline(target, id, after)));
    }

    function showCard(c) {
      const receivedAt = time(new Date().toISOString());
      const intro = node('header', null, 'stack');
      const heading = node('h2', c.name);
      heading.tabIndex = -1;
      const badges = node('div', null, 'line');
      badges.append(node('span', providers[c.provider], 'badge'),
        node('span', states[c.state], c.state === 'REVIEW' ? 'badge review' : 'badge'));
      intro.append(heading, badges, node('small', c.contact + ' · Версия ' + c.version));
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
      const overview = tab('Обзор', () => {
        section.replaceChildren(detail('ID источника', c.id),
          detail('ID клиента', c.userId || 'Связь не подтверждена'),
          detail('Изменение связи', time(c.updatedAt)),
          detail('Карточка получена', receivedAt),
          notice('Состояние связи не подтверждает доступ к входу. Остатки визитов и данные об оплате здесь не запрашиваются.'));
        if (c.state === 'REVIEW' && actions.has('compare')) section.append(notice('Проверьте кандидатов во вкладке «Связь».', true));
      });
      if (c.userId) {
        if (actions.has('events')) tab('Лента', () => timeline(section, c.userId));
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
      overview.click();
      heading.focus();
    }

    function open(id, compare = false) {
      if (!actions.has(compare ? 'compare' : 'card') || !sourceId(id) || writing || blocked || destroyed) return;
      selected = { id, compare };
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
          showCard(c);
        }
      }, () => failure(body, () => open(id, compare)));
    }

    function reload() {
      if (selected) return open(selected.id, selected.compare);
      return loadPage();
    }

    function destroy() {
      destroyed = true;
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
    if (initialId) open(initialId);
    else loadPage();
    return { reload, open: id => open(id), destroy };
  }

  window.PHABCustomers = Object.freeze({ enabled, sourceId, mount });
})();
