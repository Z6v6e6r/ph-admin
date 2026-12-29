(function (global) {
  'use strict';
  var names = {
    present: 'Явка', absent: 'Неявка', not_marked: 'Явка не отмечена',
    not_provided: 'Услуга не закрыта', provided: 'Услуга оказана', unknown: 'Идёт проверка',
    confirmed: 'Корт забронирован', pending: 'Ждём подтверждения', cancelled: 'Отменено',
    review: 'Требуется проверка', completed: 'Игра завершена',
    attendance_error: 'Ошибка отметки явки', service_error: 'Ошибка закрытия услуги',
    CAPTURE_WITHOUT_CONFIRMED_SLOT: 'Оплата без подтверждённого корта',
    UNKNOWN_ATTEMPT: 'Статус платежа неизвестен', RECEIPT_OVERDUE: 'Задержан чек',
    REFUND_UNVERIFIED: 'Возврат требует сверки', PAYOUT_MISMATCH: 'Расхождение выплаты',
    PROTECTION_LOST: 'Защита времени утрачена'
  };
  var format = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
  });
  function node(tag, label) {
    var el = document.createElement(tag);
    if (label !== undefined) el.textContent = label;
    return el;
  }
  function button(label, fn) {
    var b = node('button', label);
    b.type = 'button';
    b.style.cssText = 'min-height:44px;padding:8px 14px;cursor:pointer;white-space:normal';
    b.addEventListener('click', fn);
    return b;
  }
  function group() {
    var box = node('div');
    box.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center';
    return box;
  }
  function card() {
    var box = node('article');
    box.style.cssText = 'border:1px solid #d3ded7;border-radius:12px;padding:14px;min-width:0;overflow-wrap:anywhere';
    return box;
  }
  function when(at) { return format.format(new Date(at)); }
  function title(row) {
    return format.formatRange(new Date(row.startsAt), new Date(row.endsAt)) + ' · Корт ' +
      row.courtId.slice(-6) + ' · Заказ ' + row.orderId.slice(-6);
  }

  // C08 owns station selection and the authenticated adapter. One mount per session/station/day.
  function create(root, adapter) {
    var closed = false, busy = false, pending = null, snapshot = null;
    var box = node('section');
    box.style.cssText = 'display:grid;gap:12px;max-width:820px;margin:auto;font:15px/1.45 system-ui';
    var status = node('div');
    status.setAttribute('role', 'status');
    var body = node('div');
    body.style.cssText = 'display:grid;gap:12px;min-width:0';
    var reload = button('Обновить смену', load);
    box.append(node('h2', 'Смена станции'), status, body, reload);
    root.replaceChildren(box);

    function start(message) {
      busy = true;
      reload.disabled = true;
      body.replaceChildren();
      status.textContent = message;
    }
    function finish(message) {
      busy = false;
      reload.disabled = !!pending;
      status.textContent = message;
    }
    function unavailable() {
      if (closed) return;
      snapshot = null;
      body.replaceChildren();
      finish('Не удалось проверить доступ и получить смену. Обновите список.');
    }
    function sameScope(view) {
      return snapshot && view.stationId === snapshot.stationId && view.day === snapshot.day;
    }
    async function load() {
      if (busy || closed || pending) return;
      start('Загружаем смену…');
      snapshot = null;
      try {
        var list = await adapter.list();
        if (closed) return;
        snapshot = list;
        list.orders.forEach(function (row) {
          var item = card();
          item.append(node('strong', title(row)), node('p', names[row.bookingStatus] + ' · ' + names[row.serviceStatus]));
          if (row.differences.length) item.append(node('p', 'Задач на проверку — ' + row.differences.length));
          item.append(button('Открыть заказ ' + row.orderId.slice(-6), function () { return open(row.orderId); }));
          body.append(item);
        });
        finish(list.day + ' · Москва · ' + (list.orders.length ? 'Заказов — ' + list.orders.length : 'Заказов нет'));
      } catch (_) { unavailable(); }
    }

    async function handoff(row, issue) {
      if (closed || busy || pending || !sameScope(row)) return;
      start('Проверяем задачу…');
      try {
        var link = await adapter.handoff(row.orderId, issue.differenceId);
        if (closed) return;
        if (!sameScope(link) || link.differenceId !== issue.differenceId ||
            link.orderId !== row.orderId || link.destination !== issue.assigneeRole) throw new Error();
        await adapter.openCase(link);
        if (!closed) finish('Открыта задача ответственной смены.');
      } catch (_) { unavailable(); }
    }

    async function open(id, notice, priorVersion) {
      if (busy || closed || pending || !snapshot) return;
      start('Проверяем заказ…');
      try {
        var row = await adapter.order(id);
        if (closed) return;
        if (!sameScope(row) || id !== row.orderId) throw new Error();
        if (priorVersion !== undefined && (!row.history || !(row.version > priorVersion))) {
          snapshot = null;
          finish('Команда принята. Дождитесь актуальной версии заказа и обновите смену.');
          return;
        }
        var item = card();
        item.append(node('h3', title(row)),
          node('p', names[row.bookingStatus] + ' · ' + names[row.serviceStatus]),
          node('p', row.history ? names[row.attendanceStatus] : 'История явки недоступна. Только просмотр.'),
          node('p', 'Неявка гостя не отменяет аренду. Оказание услуги отмечается отдельно.'));
        var actions = group();
        function action(label, kind, evidenceId) {
          if (typeof adapter.submit !== 'function') return;
          actions.append(button(label, function () {
            if (closed || busy || pending || !sameScope(row)) return;
            var input = { orderId: id, expectedVersion: row.version, action: kind };
            if (evidenceId) input.correctionEvidenceId = evidenceId;
            pending = { input: Object.freeze(input), key: crypto.randomUUID() };
            return send();
          }));
        }
        if (row.canMark) {
          action('Отметить явку', 'present');
          action('Отметить неявку', 'absent');
        }
        if (row.canComplete) action('Подтвердить оказание услуги', 'complete');
        item.append(actions);
        if (row.history) {
          item.append(node('h4', 'История смены'));
          if (!row.history.length) item.append(node('p', 'Отметок пока нет.'));
          row.history.forEach(function (event) {
            item.append(node('p', when(event.recordedAt) + ' · Версия ' + event.version + ' · ' +
              (event.own ? 'Вы' : 'Другой сотрудник') + ' · ' + (event.source === 'desk' ? 'ЦУП' : 'ЛК2') +
              ' · ' + names[event.attendanceStatus] + ' · ' + names[event.serviceStatus] +
              (event.explanation ? ' · ' + names[event.explanation] +
                '. Проверьте зачёт аванса, чек, права и отчёт.' : '')));
          });
          row.corrections.forEach(function (c) {
            action('Исправить по основанию «' + names[c.explanation] + '» → ' +
              names[c.attendanceStatus] + ' · ' + names[c.serviceStatus], 'correct', c.evidenceId);
          });
        }
        row.differences.forEach(function (d) {
          var role = d.assigneeRole === 'finance' ? 'Финансы' : 'Операции';
          item.append(node('p', names[d.reason] + ' · ' + role + ' · до ' + when(d.dueAt) +
            (d.blockNewSale ? ' · Продажа закрыта' : '')));
          if (typeof adapter.handoff === 'function' && typeof adapter.openCase === 'function') {
            item.append(button('Открыть задачу · ' + role, function () { return handoff(row, d); }));
          }
        });
        body.append(item);
        finish(notice || 'Заказ · версия ' + row.version);
      } catch (_) { unavailable(); }
    }

    async function send() {
      if (closed || busy || !pending) return;
      start('Проверяем результат команды…');
      try {
        var result = await adapter.submit(pending.input, pending.key);
        if (closed) return;
        if (!result || typeof result.replayed !== 'boolean' || result.reviewCredit !== (pending.input.action === 'correct')) {
          throw new Error();
        }
        var id = pending.input.orderId, priorVersion = pending.input.expectedVersion;
        pending = null;
        busy = false;
        await open(id, result.reviewCredit ? 'Исправление принято. Проверьте зачёт аванса, чек, права и отчёт.' :
          'Отметка принята. Данные заказа обновлены.', priorVersion);
      } catch (error) {
        if (closed) return;
        if (error && ['DESK_CONFLICT', 'DESK_FORBIDDEN', 'IDEMPOTENCY_KEY_REUSED', 'DESK_INVALID'].includes(error.code)) {
          pending = null;
          snapshot = null;
          finish('Команда отклонена. Обновите смену и проверьте историю перед новым действием.');
        } else {
          finish('Статус неизвестен. Сверьте результат по тому же ключу.');
          body.append(button('Повторить с тем же ключом', send));
        }
      }
    }

    return { load: load, destroy: function () {
      closed = true;
      pending = snapshot = null;
      root.replaceChildren();
    } };
  }
  global.PHABPilotDesk = Object.freeze({ create: create });
})(window);
