// CL-02. Local, read-only sample. This file is not part of the served SDK.
(function () {
  'use strict';

  function enabled(optIn) {
    const { protocol, hostname } = window.location;
    return optIn === true && (protocol === 'file:' ||
      (['http:', 'https:'].includes(protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(hostname)));
  }

  const clients = [
    {
      id: 'PH-1042', name: 'Арина Соколова', contact: '41', tier: 'C+', source: 'PadlHub',
      stations: ['Люберцы', 'Терехово'], first: '04 сен', last: '18 дек', login: '20 дек, 11:41',
      right: 'Старт', balance: '4 из 10', issue: 'Достигнут лимит записей', area: 'limits',
      detail: 'Осталось 4 визита. Оба места для будущих записей заняты.',
      bookings: [['21 дек · 18:00', 'Вечерняя игра', 'Люберцы · корт 2 · B-401'],
        ['23 дек · 10:30', 'Групповая тренировка', 'Терехово · корт 3 · B-405']],
      visits: ['18 дек', '15 дек', '12 дек', '09 дек', '03 дек', '27 ноя'],
      payments: [['18 дек', 3800, 'Z-601 · P-02'], ['07 дек', -2000, 'Z-590 · R-01 · возврат по P-01'],
        ['02 дек', 9000, 'Z-590 · P-01']],
      events: [['11:42', 'Вопрос о цене тренировки', 'Обращение T-71 · открыто', 'dialogs'],
        ['11:39', 'Льгота не применена', 'Две активные записи при лимите 2 · Q-17', 'limits'],
        ['10:21', 'Подтверждена тренировка', '23 декабря · Терехово · B-405', 'bookings'],
        ['09:45', 'Подтверждена игра', '21 декабря · Люберцы · B-401', 'bookings'],
        ['18 дек', 'Оплачена аренда', 'PadlHub · 3 800 ₽ · Z-601', 'finance'],
        ['10 дек', 'Уровень повышен до C+', 'Предыдущий уровень C · L-42', 'level']]
    },
    {
      id: 'PH-2086', name: 'Мария Соколова', contact: '41', tier: 'B', source: 'PadlHub',
      stations: ['Люберцы'], first: '12 окт', last: '16 дек', login: '20 дек, 11:15',
      right: 'Viva', balance: null, issue: 'Оплата без услуги', area: 'finance', conflict: true,
      detail: 'Заказ Z-602 оплачен. Подтверждение записи B-406 не получено. Нужна сверка.',
      bookings: [], visits: ['16 дек'], payments: [['20 дек', 4200, 'Z-602 · P-03']],
      events: [['11:21', 'Запись не подтверждена', 'B-406 · истекло время ожидания · Q-18', 'errors'],
        ['11:20', 'Платёж получен', 'PadlHub · Z-602 · P-03', 'finance']]
    },
    {
      id: 'GU-3061', name: 'Ева Волкова', source: 'Лунда', guest: true, stations: ['Люберцы'],
      issue: 'Гость Лунды', area: 'bookings', detail: 'Есть внешняя бронь. Участие игрока не подтверждено.',
      bookings: [['21 дек · 19:30', 'Аренда корта', 'Люберцы · корт 2 · EXT-1']],
      payments: [['20 дек', 3200, 'EXT-1 · снимок оплаты']],
      events: [['11:10', 'Лунда перенесла бронь', 'EXT-1 · с 18:00 на 19:30', 'bookings']]
    },
    {
      id: 'PH-4098', name: 'Даниил Ветров', contact: '72', tier: 'D+', source: 'PadlHub',
      stations: ['Терехово'], first: '01 авг', last: '01 ноя', login: '03 ноя, 15:20',
      bookings: [], visits: [], payments: [], events: [], issue: 'Нет визитов за 30 дней'
    }
  ];

  const filters = {
    station: ['Все станции', 'Люберцы', 'Терехово'],
    tier: ['Все уровни', 'B', 'C+', 'D+', 'Не указан'],
    type: ['Все клиенты', 'Гости', 'С конфликтом', 'Без визитов за 30 дней'],
    source: ['Все каналы', 'PadlHub', 'Лунда'],
    right: ['Все права', 'Старт', 'Viva', 'Без данных']
  };
  const sections = {
    overview: 'Обзор', timeline: 'Лента', bookings: 'Записи', limits: 'Лимиты',
    finance: 'Финансы', dialogs: 'Диалоги', level: 'Уровень', errors: 'Ошибки', profile: 'Профиль'
  };

  function normalize(value) {
    return value.toLowerCase().replace(/ё/g, 'е').replace(/[\s()№+•–—-]/g, '');
  }

  function search(query, { station, tier, type, source, right }) {
    const key = normalize(query);
    return clients.filter(c => {
      if (station && !c.stations.includes(station)) return false;
      if (tier && (c.tier || 'Не указан') !== tier) return false;
      if (source && c.source !== source) return false;
      if (right && (c.right || 'Без данных') !== right) return false;
      if (type === 'Гости' && !c.guest) return false;
      if (type === 'С конфликтом' && !c.conflict) return false;
      if (type === 'Без визитов за 30 дней' && c.visits?.length !== 0) return false;
      return [c.id, c.name, c.contact || '', ...c.events, ...c.bookings, ...c.payments]
        .some(item => normalize(Array.isArray(item) ? item[2] : item).includes(key));
    });
  }

  const styles = `
    :host{display:block;container-type:inline-size;color:#16263b;font:15px/1.45 system-ui,sans-serif;
      --line:#dce4ef;--muted:#50647d;--blue:#174ec1;--tint:#edf3ff}
    *{box-sizing:border-box;min-width:0}button,input,select{font:inherit;color:inherit;background:white;
      border:1px solid #c6d2e3;border-radius:8px;min-height:40px;padding:8px 11px;font-size:14px}
    button,select{cursor:pointer}button{font-weight:600}button:hover,button[aria-pressed=true]{background:var(--tint);color:var(--blue)}
    :focus-visible{outline:3px solid #376fd8;outline-offset:2px}small,.hint{display:block;color:var(--muted);font-size:13px}
    h2,h3,p{margin:0}h2{font-size:25px;line-height:1.2;letter-spacing:-.7px}h3{font-size:18px}
    .bar,.line,.intro,.stats,.tabs,.flag,.row,.tools{display:flex;align-items:center;gap:12px}
    .bar,.line,.flag{justify-content:space-between;flex-wrap:wrap}.bar{margin-bottom:14px;color:var(--muted);font-size:13px}
    .bar strong{color:var(--blue);margin-right:12px}.link{border:0;background:transparent;color:var(--blue);padding:4px;min-height:32px}
    .grid,.columns{display:grid;grid-template-columns:284px minmax(0,1fr);gap:18px;align-items:start}
    aside,article{background:white;border:1px solid var(--line);border-radius:13px}
    aside{padding:14px}form{display:grid;gap:8px;margin:12px 0}input,select{width:100%}
    .pair{display:grid;grid-template-columns:1fr 1fr;gap:6px}.pair select{padding-inline:6px}
    details{font-size:14px}summary{color:var(--blue);cursor:pointer;padding:6px 0;font-weight:600}
    details select{margin-top:7px}.tools{gap:4px;flex-wrap:wrap}.tools button{font-size:13px}
    .person{display:grid;gap:4px;width:100%;text-align:left;border-color:transparent;padding:12px;margin-top:6px;font-size:15px}
    .person small{font-weight:400}.person[aria-pressed=true]{border-color:#9cb9ff}
    header,.body{padding:24px}.intro{margin-bottom:22px}.avatar{display:grid;place-items:center;flex:none;width:56px;height:56px;
      background:#e2ebff;color:#174da0;font-size:21px;border-radius:50%;font-weight:700}
    .intro .line{justify-content:start;gap:8px;margin-bottom:6px}.badge{background:#e2f5ee;color:#00604f;
      padding:4px 8px;border-radius:5px;font-weight:650;font-size:12px}.tier{background:#edf1f8;color:#354966}
    .stats{align-items:stretch}.stats button{flex:1;text-align:left;border:0;border-left:2px solid #cfdff9;
      border-radius:0;padding:4px 10px;font-size:23px}.stats small{font-weight:400}
    .tabs{gap:8px;flex-wrap:wrap;border-bottom:1px solid var(--line);padding:0 20px}
    .tabs button{border:0;border-bottom:3px solid transparent;border-radius:0;color:var(--muted);padding:10px 5px}
    .tabs button[aria-pressed=true]{border-color:var(--blue);background:white;color:var(--blue)}
    .flag{background:#fff9ec;border:1px solid #ffd391;color:#7a4000;border-radius:9px;padding:14px 16px;margin-bottom:22px}
    .flag p{font-size:14px;margin-top:4px}.flag div{flex:1 1 260px}.columns{grid-template-columns:2fr 1fr;gap:24px}
    .columns section+section{padding-left:22px;border-left:1px solid var(--line)}
    .row{align-items:start;border-bottom:1px solid var(--line);padding:14px 0;gap:16px}
    .row small:first-child{width:90px;flex:none}.row:last-child{border-bottom:none}.row small{margin-top:3px}
    .columns h3{margin-bottom:8px}.columns p{margin:8px 0}.columns hr{border:0;border-top:1px solid var(--line);margin:18px 0}
    footer{border-top:1px solid var(--line);padding:12px 24px;background:#f8faff;border-radius:0 0 13px 13px}
    .empty{padding:28px 18px}.empty p{color:var(--muted);margin:10px 0}.back{display:none}
    @container(max-width:1020px){.columns{grid-template-columns:1fr}.columns section+section{padding:0;border:0}
      .stats{display:grid;grid-template-columns:1fr 1fr}.tabs{gap:4px}}
    @container(max-width:760px){.grid{display:block}.grid.open aside,.grid:not(.open) article{display:none}
      .back{display:block;margin:10px}.bar{gap:4px}.bar strong{display:block}button,select,input{font-size:16px;min-height:44px}
      .tabs button{font-size:14px;padding:7px 4px}.tabs{padding:0 8px}header,.body,footer{padding:14px}
      h2{font-size:20px}.avatar{width:42px;height:42px;font-size:16px}.row{gap:6px}.row small:first-child{width:70px}
      .intro{align-items:start;gap:8px}.stats button{font-size:20px;padding:4px 7px}.flag{padding:12px}}
  `;

  // HTML is composed solely from the closed fixture above. Search text stays in the input.
  function rows(list) {
    if (!list.length) return '<p class="empty">Событий за период нет</p>';
    return list.map(([time, title, info]) => `<div class="row"><small>${time}</small>
      <div><b>${title}</b><small>${info}</small></div></div>`).join('');
  }

  const rub = amount => amount.toLocaleString('ru-RU') + ' ₽';
  const link = (area, title) => `<button class="link" data-area="${area}" type="button">${title} →</button>`;
  const balance = c => c.right ? c.right + ' · ' + (c.balance || 'остаток неизвестен') : 'Нет сведений';
  const contact = c => c.contact ? 'Телефон •• ' + c.contact : 'Контакт неизвестен';
  const access = c => c.guest ? 'Вход не активирован · связь не подтверждена' : 'Вход доступен · связь подтверждена';

  function pane(c, area) {
    const next = c.bookings[0];
    const records = c.events.filter(row => row[3] === area);
    if (area === 'overview') {
      return `${c.detail ? `<div class="flag"><div><b>${c.issue}</b><p>${c.detail}</p></div>
        ${link(c.area, 'Подробнее')}</div>` : ''}
        <div class="columns"><section>
          <div class="line"><h3>Последние события</h3>${link('timeline', 'Вся лента')}</div>
          ${rows(c.events.slice(0, 5))}
        </section><section>
          <h3>Ближайшая запись</h3>
          ${next ? `<b>${next[0]}</b><p>${next[1]}</p><small>${next[2]}</small>` : '<p>Нет подтверждённых записей</p>'}
          ${link('bookings', 'Все записи')}<hr>
          <h3>Абонемент</h3><p>${balance(c)}</p>${link('limits', 'Лимиты')}<hr>
          <h3>Последний вход</h3><p>${c.login || 'Нет данных'}</p><small>${access(c)}</small>
        </section></div>`;
    }
    if (area === 'profile') return rows([
      ['Карточка', c.id, c.source + ' · ' + contact(c)], ['Доступ', access(c), c.stations.join(', ')],
      ['Визиты', 'Первый · ' + (c.first || 'неизвестно'), 'Последний · ' + (c.last || 'неизвестно')],
      ['Вход', c.login || 'Нет данных', 'Сверка ЦУП · 20 дек, 12:00']
    ]);
    if (area === 'timeline') return rows(c.events);
    if (area === 'limits') return `<p>${balance(c)}</p>${rows(records)}`;
    if (area === 'finance') return `<p>${c.guest ? 'Внешняя оплата Лунды. Учитывается отдельно от PadlHub.' :
      'Поступления PadlHub за вычетом возвратов'}</p>${rows(c.payments.map(([t, sum, id]) => [t, rub(sum), id]))}`;
    if (area === 'bookings') return `<h3>Подтверждённые записи</h3>${rows(c.bookings)}
      <h3>Визиты за 30 дней</h3>${c.visits ? rows(c.visits.map(t => [t, 'Посещение', 'PadlHub'])) : 'Неизвестно'}`;
    return rows(records);
  }

  function card(c, area, restored) {
    const metrics = [
      ['Визиты за 30 дней', c.visits?.length ?? 'Неизвестно', 'bookings'],
      ['Будущие записи', c.bookings.length, 'bookings'],
      [c.source + ' за 30 дней', rub(c.payments.reduce((total, item) => total + item[1], 0)), 'finance'],
      ['Открытые обращения', c.events.filter(row => row[3] === 'dialogs').length, 'dialogs']
    ];
    return `<button class="link back" data-back>← К списку</button>
      <header><div class="intro">
        <div class="avatar" aria-hidden="true">${c.name.split(' ').map(part => part[0]).join('')}</div>
        <div><div class="line"><h2 tabindex="-1">${c.name}</h2><span class="badge tier">${c.tier || 'Без уровня'}</span>
          <span class="badge">${c.source}${c.guest ? ' · гость' : ''}</span></div>
          <small>${c.id}　·　${c.stations.join(', ')}　·　${contact(c)}　·　Последний визит　${c.last || 'неизвестно'}</small>
        </div></div>
        <div class="stats">${metrics.map(([label, count, key]) =>
          `<button data-area="${key}"><small>${label}</small>${count}</button>`).join('')}</div>
      </header>
      <nav class="tabs" aria-label="Разделы карточки">${Object.entries(sections).map(([key, title]) =>
        `<button data-area="${key}" aria-pressed="${key === area}">${title}</button>`).join('')}</nav>
      <div class="body">
        ${c.conflict && !restored ? `<div class="flag" role="status"><div><b>Viva недоступна</b>
          <p>Данные устарели. Последняя сверка 18 дек, 14:30. Остаток неизвестен.</p></div>
          <button data-retry>Повторить</button></div>` : ''}
        ${c.conflict && restored ? '<p role="status">Связь восстановлена в демо. Данных об остатке нет.</p>' : ''}
        ${pane(c, area)}
      </div>
      <footer><small>Сверка ЦУП · 20.12.2026, 12:00 МСК　·　Только просмотр　·　Все данные вымышлены</small></footer>`;
  }

  function mount(host, optIn) {
    if (!enabled(optIn)) return null;
    const container = document.createElement('div');
    host.appendChild(container);
    const root = container.attachShadow({ mode: 'open' });
    const get = selector => root.querySelector(selector);
    function select(key) {
      return `<select name="${key}" aria-label="${filters[key][0]}">${filters[key].map((value, i) =>
        `<option value="${i ? value : ''}">${value}</option>`).join('')}</select>`;
    }
    root.innerHTML = `<style>${styles}</style><div class="bar">
      <span><strong>Демо · вымышленные данные</strong>Только просмотр. Используйте тестовые значения.</span>
      <button class="link" data-deny>Проверить отказ в доступе</button></div>
      <div class="grid"><aside><div class="line"><h3>Клиенты</h3><button class="link" data-reset>Сбросить</button></div>
      <form autocomplete="off">
        <input type="search" name="query" aria-label="Поиск клиентов" placeholder="Имя, ID, бронь, заказ" maxlength="96">
        <small>Попробуйте «Соколова», Z-602 или последние две цифры телефона</small>
        ${select('type')}<div class="pair">${select('station')}${select('tier')}</div>
        <details><summary>Другие фильтры</summary>${select('source')}${select('right')}
          <div class="tools"><button type="button" class="link" data-save>Запомнить</button>
            <button type="button" class="link" data-restore disabled>Применить</button></div>
          <small data-saved role="status">До закрытия демо</small>
        </details>
      </form><small role="status" data-count></small><div data-list></div></aside>
      <article aria-label="Карточка клиента"></article></div>`;

    const grid = get('.grid');
    const form = get('form');
    const article = get('article');
    let current = null;
    let last = null;
    let timer;
    let saved;
    let denied = false;
    let restored = false;
    let area = 'overview';

    function list() {
      if (denied) return;
      clearTimeout(timer);
      current = null;
      grid.classList.remove('open');
      const fields = Object.fromEntries(new FormData(form));
      const matches = search(fields.query, fields);
      get('[data-count]').textContent = 'Найдено ' + matches.length + ' из ' + clients.length;
      get('[data-list]').innerHTML = matches.map(c => `<button class="person" data-id="${c.id}" aria-pressed="false">
        ${c.name}<small>${c.id}　·　${c.tier || 'Гость'}　·　${contact(c)}</small><small>${c.issue}</small></button>`).join('') ||
        '<p>Нет совпадений</p>';
      article.innerHTML = `<div class="empty"><h3>${matches.length ? 'Выберите клиента' : 'Клиенты не найдены'}</h3>
        <p>${matches.length ? 'Проверьте ID и источник перед открытием карточки.' : 'Измените запрос или сбросьте фильтры.'}</p></div>`;
    }

    function show(tab) {
      area = tab;
      article.innerHTML = card(current, area, restored);
      get('.tabs [aria-pressed=true]').focus({ preventScroll: true });
    }

    function load(c, retry = false, focus = true) {
      clearTimeout(timer);
      current = c;
      last = c.id;
      if (!retry) area = 'overview';
      grid.classList.add('open');
      for (const button of root.querySelectorAll('[data-id]')) {
        button.setAttribute('aria-pressed', String(button.dataset.id === c.id));
      }
      if (retry) {
        get('[data-retry]').disabled = true;
        get('[data-retry]').textContent = 'Сверяем…';
      } else {
        article.innerHTML = '<div role="status" class="empty">Загружаем карточку…</div>';
      }
      timer = setTimeout(() => {
        if (current !== c || denied) return;
        if (retry) restored = true;
        article.innerHTML = card(c, area, restored);
        if (focus) get('h2').focus();
      }, 120);
    }

    function back() {
      list();
      (get('[data-id="' + last + '"]') || get('input')).focus();
    }

    form.addEventListener('submit', event => event.preventDefault());
    form.addEventListener('input', list);
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && current) {
        event.preventDefault();
        event.stopPropagation();
        back();
      }
    });
    root.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      const d = button.dataset;
      if ('deny' in d) {
        denied = !denied;
        clearTimeout(timer);
        current = null;
        last = null;
        saved = null;
        restored = false;
        form.reset();
        get('[data-restore]').disabled = true;
        get('[data-saved]').textContent = 'До закрытия демо';
        get('[data-list]').replaceChildren();
        get('[data-count]').textContent = '';
        get('aside').hidden = denied;
        grid.classList.toggle('open', denied);
        button.textContent = denied ? 'Вернуться в демо' : 'Проверить отказ в доступе';
        if (denied) article.innerHTML = '<p class="empty" role="alert">Нет доступа к разделу «Клиенты»</p>';
        else list();
      } else if (!denied) {
        if (d.id) load(clients.find(c => c.id === d.id));
        else if (d.area && current) show(d.area);
        else if ('retry' in d && current) load(current, true);
        else if ('back' in d) back();
        else if ('reset' in d) {
          form.reset();
          list();
          get('input').focus();
        } else if ('save' in d) {
          saved = Object.fromEntries(new FormData(form));
          get('[data-restore]').disabled = false;
          get('[data-saved]').textContent = 'Фильтр сохранён до закрытия демо';
        } else if ('restore' in d && saved) {
          for (const [key, value] of Object.entries(saved)) form.elements.namedItem(key).value = value;
          list();
        }
      }
    });

    list();
    if (container.clientWidth > 760) load(clients[0], false, false);
    return {
      reload() { if (current) load(current); else list(); },
      destroy() { clearTimeout(timer); container.remove(); }
    };
  }

  window.PHABCustomersPreview = Object.freeze({ enabled, mount });
})();
