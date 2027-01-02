(function (global) {
  'use strict';
  var stages = {
    draft: 'Ждём организатора', recruiting: 'Идёт набор', reconciling: 'Сверка оплаты',
    topup: 'Ожидается доплата', confirmed: 'Игра подтверждена',
    converted: 'Аренда целого корта', cancelled: 'Игра отменена'
  };
  var states = {
    paid: ['Оплачено', '#176245', '#e7f6ec'],
    covered: ['Покрыто доплатой', '#365179', '#eaf2fe'],
    available: ['Без участника', '#4b5b54', '#f1f4f3'],
    invited: ['Приглашение', '#83540b', '#fff4d9'],
    held: ['Резерв до оплаты', '#83540b', '#fff4d9'],
    pending: ['Сверка оплаты', '#8e361f', '#fff0e8']
  };
  var clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
  var day = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long' });
  function el(tag, label, style) {
    var item = document.createElement(tag);
    if (label !== null) item.textContent = label;
    if (style) item.style.cssText = style;
    return item;
  }
  function button(label, fn, primary) {
    var b = el('button', label, 'display:block;border:1px solid #126549;border-radius:10px;min-height:44px;' +
      'padding:10px 15px;cursor:pointer;font:inherit;font-weight:600;white-space:normal;' +
      (primary ? 'color:white;background:#126549' : 'background:white;color:#126549'));
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }
  function court(row) {
    if (row.courtName === undefined) return 'Корт ' + row.courtId.slice(-6);
    if (typeof row.courtName !== 'string' || row.courtName !== row.courtName.trim() ||
        !/^[\p{L}\p{M}\d №#.,()\/«»–—-]{1,64}$/u.test(row.courtName) ||
        !/[\p{L}\d]/u.test(row.courtName)) throw Error();
    return row.courtName;
  }
  function minutes(left) {
    if (left <= 0) return 'Срок истёк';
    var seconds = Math.ceil(left / 1000);
    return Math.floor(seconds / 60) + ' мин ' + String(seconds % 60).padStart(2, '0') + ' с';
  }

  // One mount per authorized session, tenant and station. No local calendar or payment authority.
  function create(root, adapter, recovery) {
    var closed = false, busy = false, timer, pending, selected, epoch = 0, minimum = 0;
    var box = el('section', null, 'box-sizing:border-box;max-width:780px;margin:auto;padding:16px;' +
      'border:1px solid #d5e0dc;border-radius:16px;background:white;color:#18362e;' +
      'display:grid;grid-template-columns:minmax(0,1fr);gap:14px;font:15px/1.45 system-ui;overflow-wrap:anywhere');
    box.setAttribute('aria-label', 'Открытая игра');
    var note = el('div', '', 'font-size:14px;color:#405b53');
    note.setAttribute('role', 'status');
    var body = el('div', null, 'display:grid;grid-template-columns:minmax(0,1fr);gap:14px');
    var refresh = button('Обновить состав', function () { return load(selected); });
    box.append(note, body, refresh);
    root.replaceChildren(box);

    function start(message) {
      epoch++;
      clearInterval(timer);
      busy = true;
      // Keep the keyboard target during refresh. load() ignores repeat clicks while busy.
      refresh.disabled = !!pending || document.activeElement !== refresh;
      refresh.setAttribute('aria-disabled', 'true');
      note.textContent = message;
      body.replaceChildren();
    }
    function finish(message) {
      busy = false;
      refresh.disabled = !!pending;
      refresh.setAttribute('aria-disabled', String(!!pending));
      note.textContent = message;
    }
    async function load(gameId) {
      if (closed || busy || pending || !gameId) return;
      if (selected !== gameId) minimum = recovery ? recovery.latest.get(gameId) || 0 : 0;
      selected = gameId;
      start('Получаем состав…');
      var sentAt = Date.now();
      try {
        var row = await adapter.card(gameId);
        if (closed) return;
        if (!row) return finish('Игра не найдена или недоступна на этой станции.');
        if (row.gameId !== gameId || !Number.isInteger(row.rosterVersion) || row.rosterVersion < minimum ||
            !Array.isArray(row.seats) || row.seats.length !== 4 || !Object.hasOwn(stages, row.status)) throw Error();
        minimum = row.rosterVersion;
        if (recovery) recovery.latest.set(gameId, minimum);
        render(row, sentAt);
        var stage = row.status === 'cancelled' ? stages.cancelled + ' · ' : '';
        finish(stage + 'Состав №' + row.rosterVersion + ' · Данные на ' + clock.format(new Date(row.asOf)) + ' МСК');
      } catch {
        if (closed) return;
        clearInterval(timer);
        body.replaceChildren();
        finish('Не удалось проверить доступ и получить актуальную версию. Обновите состав.');
      }
    }

    function remember(value) {
      pending = value;
      if (recovery) recovery.remember(value);
    }
    function unresolved(command) {
      finish('Ответ не подтверждён. Проверьте прежнее приглашение тем же ключом.');
      body.replaceChildren(button('Повторить с тем же ключом', function () { return send(command); }, true));
    }
    if (recovery && recovery.pending) {
      selected = recovery.pending.gameId;
      remember(recovery.pending);
      unresolved(pending);
    }

    async function send(command) {
      if (busy || closed || pending !== command) return;
      start('Проверяем очередь и резерв места…');
      try {
        var result = await adapter.invite(command.gameId, command.body, command.key);
        if (closed) return;
        if (!result || result.rosterVersion !== command.body.expectedVersion + 1) throw Error();
        minimum = result.rosterVersion;
        if (recovery) recovery.latest.set(command.gameId, minimum);
        remember(null);
        finish('Приглашение подтверждено.');
        return load(selected);
      } catch (error) {
        if (closed) return;
        var code = error && error.code;
        if (['ROSTER_FORBIDDEN', 'ROSTER_CONFLICT', 'ROSTER_INVALID', 'IDEMPOTENCY_KEY_REUSED'].includes(code)) {
          remember(null);
          return finish(code === 'ROSTER_FORBIDDEN' ? 'Доступ к игре закрыт.' :
            'Не удалось подтвердить приглашение. Обновите состав и проверьте очередь.');
        }
        unresolved(command);
      }
    }

    function render(row, sentAt) {
      var version = epoch;
      var timers = [];
      var paid = row.seats.filter(function (s) { return s.state === 'paid'; }).length;
      // Technical reservations can outlive the finance incident and cancellation.
      var reserved = row.seats.filter(function (s) { return s.state === 'covered'; }).length;
      var held = row.status === 'reconciling' && row.topUpReview !== undefined ? reserved : 0;
      var covered = row.status === 'confirmed' || row.status === 'converted' ? reserved : 0;
      var vacant = 4 - paid - covered;
      var title = el('header', null, 'display:block');
      if (row.status !== 'cancelled') title.append(el('div', stages[row.status], 'color:#146349;font-weight:650'));
      title.append(el('h2', day.format(new Date(row.startsAt)) + ' · ' + clock.format(new Date(row.startsAt)) + ' МСК',
          'margin:4px 0;font:700 23px/1.25 system-ui'),
        el('div', court(row) + ' · Бронь ' + row.bookingId.slice(-6) +
          ' · Игра ' + row.gameId.slice(-6), 'font-size:14px;color:#405b53'));
      row.seats.forEach(function (seat, i) {
        if (!seat || seat.seat !== i + 1 || !Object.hasOwn(states, seat.state)) throw Error();
      });
      // Seat claims can outlive cancellation and carry no proof of a refund.
      if (row.status === 'cancelled') {
        if (row.topUpReview !== undefined) throw Error();
        body.append(title, el('div', 'Статус возврата уточните у финансовой смены по исходному заказу.'),
          el('div', 'Только просмотр', 'color:#405b53;font-size:14px'));
        return;
      }
      var grid = el('div', null, 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));gap:10px');
      row.seats.forEach(function (seat) {
        var state = states[seat.state];
        if (seat.state === 'covered' && !covered) {
          state = held ? ['Удержано до сверки', '#654108', '#fff4d9'] :
            ['Оплата не подтверждена', '#4b5b54', '#f1f4f3'];
        }
        var cell = el('article', null, 'padding:12px;border-radius:12px;color:' + state[1] + ';background:' + state[2]);
        cell.append(el('div', 'Место ' + seat.seat, 'font-size:13px'), el('strong', state[0]));
        if (seat.replacement) cell.append(el('div', 'Замена после выхода', 'font-size:13px'));
        if (seat.expiresAt) {
          var countdown = el('div', '', 'font-size:13px;font-variant-numeric:tabular-nums');
          cell.append(el('div', 'До ' + clock.format(new Date(seat.expiresAt)) + ' МСК'), countdown);
          timers.push([countdown, Date.parse(seat.expiresAt)]);
        }
        grid.append(cell);
      });
      var summary = el('div', 'Оплатили ' + paid + ' из 4' +
        (held ? ' · Мест на сверке доплаты ' + held : covered ? ' · Покрыто доплатой ' + covered : '') +
        ' · В очереди ' + row.queueLength, 'font-weight:600');
      var rules = el('div', null, 'border-left:3px solid #abc8bd;padding-left:12px;display:grid;gap:4px');
      var closes = Date.parse(row.recruitmentClosesAt), until = Date.parse(row.topUpExpiresAt);
      rules.append(el('strong', row.reconcile ? 'Сначала нужна сверка в ЛК2' :
        (vacant ? 'Пока без подтверждённой оплаты мест — ' + vacant : 'Стоимость корта покрыта')));
      if (row.status === 'recruiting' || row.status === 'topup') {
        var deadline = el('div', '', 'font-variant-numeric:tabular-nums');
        rules.append(deadline);
        timers.push([deadline, row.status === 'topup' ? until : closes, row.status === 'topup' ? 'На доплату' : 'До конца набора']);
      }
      var review = row.topUpReview;
      if (review !== undefined) {
        if (!review || !held || row.reconcile !== true || row.offer !== null ||
            Object.keys(review).length !== 2 || !Object.hasOwn(review, 'reason') || !Object.hasOwn(review, 'amountMinor') ||
            !['LATE_CAPTURE', 'UNKNOWN_ATTEMPT'].includes(review.reason) ||
            !Number.isSafeInteger(review.amountMinor) || review.amountMinor < 1 || review.amountMinor > 10000000) throw Error();
        var amount = new Intl.NumberFormat('ru-RU', { currency: 'RUB', style: 'currency' }).format(review.amountMinor / 100);
        var notice = el('aside', null, 'background:#fff4d9;color:#654108;padding:12px;border-radius:10px');
        notice.setAttribute('role', 'status');
        notice.append(el('strong', review.reason === 'LATE_CAPTURE'
          ? 'Доплата поступила, но места не подтверждены · ' + amount
          : 'Списание не подтверждено · Сумма заказа ' + amount),
          el('div', 'Попросите финансовую смену сверить доплату организатора с банком и кассой. ' +
            'Не запрашивайте оплату повторно и не оформляйте возврат доли.'));
        rules.append(notice);
      } else if (row.status === 'reconciling') {
        rules.append(el('div', 'Пока идёт сверка, не запрашивайте оплату повторно. Результат уточните у финансовой смены.'));
      } else rules.append(el('div', 'Набор до ' + clock.format(new Date(closes)) + ' МСК. При недоборе организатор может ' +
        'добровольно доплатить до ' + clock.format(new Date(until)) + ' МСК. Без согласия ЛК2 отменяет игру ' +
        'и оформляет положенные возвраты после сверки.'),
        el('div', 'Одному игроку нужно отдельно подтвердить аренду всего корта. Покрытые места не продаются повторно.'),
        el('div', 'Смена контролирует очередь. Выход игрока не снимает бронь корта.'));
      var pendingCount = held + row.seats.filter(function (s) { return s.state === 'pending'; }).length;
      var shares = el('div', 'Доли по составу · Покрыто ' + (paid + covered) + ' из 4 · На сверке ' +
        pendingCount + ' · Без подтверждения ' + (vacant - pendingCount),
        'font-size:14px;color:#405b53');
      if (row.inviteReceipt !== undefined) {
        if (!['confirmed', 'unresolved'].includes(row.inviteReceipt)) throw Error();
        var checked = row.inviteReceipt === 'confirmed';
        var result = el('div', checked ? 'Приглашение подтверждено по журналу ЛК2.' :
          'Результат приглашения неизвестен. Обновите состав для сверки. Повторная отправка недоступна.',
          'padding:12px;border-radius:12px;' + (checked ? 'color:#176245;background:#e7f6ec' :
            'color:#83540b;background:#fff4d9'));
        result.setAttribute('role', 'status');
        body.append(result);
      }
      body.append(title, summary, grid, shares, rules);
      var action = null;
      if (row.inviteReceipt !== 'unresolved' && row.offer && row.status === 'recruiting' && !row.reconcile && row.queueLength > 0 &&
          row.seats[row.offer.seat - 1].state === 'available' && row.offer.expectedVersion === row.rosterVersion &&
          typeof adapter.invite === 'function') {
        action = button('Пригласить первого из очереди на место ' + row.offer.seat, function () {
          if (busy || closed || epoch !== version || pending || !tick()) return;
          remember(Object.freeze({ gameId: selected, body: Object.freeze({ expectedVersion: row.rosterVersion,
            seat: row.offer.seat, applicationId: row.offer.applicationId }), key: crypto.randomUUID() }));
          return send(pending);
        }, true);
        body.append(action);
      } else body.append(el('div', 'Только просмотр', 'color:#405b53;font-size:14px'));
      function tick() {
        var now = Date.parse(row.asOf) + Math.max(0, Date.now() - sentAt);
        var valid = Number.isFinite(now);
        timers.forEach(function (t) {
          t[0].textContent = (t[2] ? t[2] + ' · ' : '') + minutes(t[1] - now);
          if (!(t[1] > now)) valid = false;
        });
        if (action) action.disabled = !valid || !(closes > now);
        return valid && closes > now;
      }
      tick();
      if (timers.length) timer = setInterval(tick, 1000);
    }
    return { load: load, destroy: function () {
      closed = true;
      pending = null;
      clearInterval(timer);
      root.replaceChildren();
    } };
  }
  // Recovery belongs to this panel session only. A revisit offers a manual
  // check of the exact command, never an automatic second invitation.
  function workspace(root, adapter, day, recovery) {
    var form = el('form', null, 'display:grid;grid-template-columns:minmax(0,1fr);gap:8px;margin:12px 0');
    var label = el('label', 'Идентификатор игры ЛК2', 'font-weight:600');
    var input = el('input', null, 'display:block;width:100%;margin-top:5px;border:1px solid #879da8;' +
      'border-radius:10px;padding:10px 12px;font:inherit;min-height:44px');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 36;
    input.placeholder = 'UUID из карточки игры';
    label.append(input);
    var open = button('Открыть состав', function () {}, false);
    open.type = 'submit';
    var note = el('div', 'Укажите игру за выбранный день. Суммы и чеки в этот раздел не передаются.',
      'font-size:14px;color:#405b53');
    note.setAttribute('role', 'status');
    form.append(label, open, note);
    var card = el('div', null);
    root.replaceChildren(form, card);
    var control, closed = false;
    if (!recovery.latest) recovery.latest = new Map();
    function remember(value) {
      recovery.command = value;
      recovery.day = value ? day : null;
      input.disabled = open.disabled = !!value;
    }
    function select(id, pending) {
      if (closed) return;
      if (control) control.destroy();
      control = create(card, adapter, { pending: pending, remember: remember, latest: recovery.latest });
      if (!pending) return control.load(id);
    }
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (closed || recovery.command) return;
      var id = input.value.trim().toLowerCase();
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
        note.textContent = 'Укажите UUID игры из ЛК2.';
        if (control) control.destroy();
        return;
      }
      note.textContent = 'Сверка по состояниям мест. Суммы и чеки в этот раздел не передаются.';
      return select(id);
    });
    return {
      load: function () {
        if (closed || !recovery.command) return;
        input.disabled = open.disabled = true;
        if (day !== recovery.day || !adapter.invite) {
          note.textContent = 'Осталось неподтверждённое приглашение за ' +
            recovery.day.split('-').reverse().join('.') + '. Проверьте дату и права смены.';
          return;
        }
        input.value = recovery.command.gameId;
        select(input.value, recovery.command);
      },
      destroy: function () {
        closed = true;
        if (control) control.destroy();
        root.replaceChildren();
      }
    };
  }
  // The host chooses this entry point only with an authorized, complete day reader.
  // Never fall back to a game ID field when that reader is unavailable.
  function schedule(root, adapter, date, recovery) {
    var closed = false, epoch = 0, current;
    if (!recovery.latest) recovery.latest = new Map();
    var note = el('div', '', 'font-size:14px;color:#405b53');
    note.setAttribute('role', 'status');
    var choices = el('div', null, 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:8px');
    var content = el('div', null);
    var back = button('Обновить расписание', load);
    var controls = el('div', null, 'display:grid;gap:12px;margin:12px 0');
    controls.append(note, choices, back);
    root.replaceChildren(controls, content);

    function remember(value) {
      recovery.command = value;
      recovery.day = value ? date : null;
      back.disabled = !!value;
    }
    function select(item, pending) {
      epoch++;
      choices.replaceChildren();
      note.textContent = pending ? 'Восстановление приглашения за выбранный день.' : '';
      back.textContent = 'К расписанию';
      var target = pending ? pending.gameId : item.gameId;
      current = create(content, {
        card: async function (id) {
          var row = await adapter.card(id);
          if (item && (row.courtId !== item.courtId || row.courtName !== item.courtName || Date.parse(row.startsAt) !== Date.parse(item.startsAt) ||
              row.rosterVersion < item.rosterVersion)) throw Error();
          return row;
        },
        invite: adapter.invite
      }, { pending: pending, remember: remember, latest: recovery.latest });
      if (!pending) return current.load(target);
    }
    function validate(item, seen) {
      var uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
      if (!item || typeof item.gameId !== 'string' || !uuid.test(item.gameId) || seen.has(item.gameId) ||
          typeof item.courtId !== 'string' || !uuid.test(item.courtId) ||
          !Number.isSafeInteger(item.rosterVersion) || item.rosterVersion < 1 ||
          item.rosterVersion < (recovery.latest.get(item.gameId) || 0) ||
          typeof item.startsAt !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(item.startsAt) ||
          new Date(Date.parse(item.startsAt) + 10800000).toISOString().slice(0, 10) !== date) throw Error();
      court(item);
      seen.add(item.gameId);
    }
    async function load() {
      if (closed) return;
      var own = ++epoch;
      if (current) { current.destroy(); current = null; }
      choices.replaceChildren();
      back.disabled = true;
      if (recovery.command) {
        if (date === recovery.day && adapter.invite) return select(null, recovery.command);
        note.textContent = 'Осталось неподтверждённое приглашение за ' +
          recovery.day.split('-').reverse().join('.') + '. Сначала проверьте его результат.';
        if (date !== recovery.day && adapter.returnToDay) {
          choices.append(button('Вернуться к приглашению', function () {
            if (!closed && epoch === own && recovery.command) adapter.returnToDay(recovery.day);
          }));
        }
        return;
      }
      back.textContent = 'Обновить расписание';
      note.textContent = 'Загружаем игры смены…';
      try {
        var page = await adapter.list();
        if (closed || epoch !== own) return;
        if (!page || page.day !== date || page.complete !== true || !Array.isArray(page.items) ||
            page.items.length > 100) throw Error();
        var seen = new Set();
        for (var item of page.items) validate(item, seen);
        page.items.forEach(function (item) {
          recovery.latest.set(item.gameId, item.rosterVersion);
          var label = clock.format(new Date(item.startsAt)) + ' МСК · ' +
            court(item) + ' · Игра ' + item.gameId.slice(-6);
          choices.append(button(label, function () {
            if (!closed && epoch === own && !recovery.command) return select(item, null);
          }));
        });
        note.textContent = page.items.length ? 'Выберите игру, чтобы проверить состав и очередь.' :
          'На выбранный день открытых игр нет.';
      } catch {
        if (closed || epoch !== own) return;
        choices.replaceChildren();
        note.textContent = 'Не удалось проверить расписание. Обновите список игр.';
      }
      back.disabled = false;
    }
    return { load: load, destroy: function () {
      closed = true;
      if (current) current.destroy();
      root.replaceChildren();
    } };
  }
  global.PHABPilotRoster = { create: create, workspace: workspace, schedule: schedule };
})(window);
