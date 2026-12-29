(function (global) {
  'use strict';

  var labels = {
    CAPTURE_WITHOUT_CONFIRMED_SLOT: 'Оплата без подтверждённого корта',
    UNKNOWN_ATTEMPT: 'Статус платежа неизвестен',
    RECEIPT_OVERDUE: 'Задержан чек',
    REFUND_UNVERIFIED: 'Возврат требует сверки',
    PAYOUT_MISMATCH: 'Расхождение выплаты',
    PROTECTION_LOST: 'Время корта не защищено',
    requested: 'Возврат запрошен', approved: 'Одобрен', rejected: 'Отклонён',
    pending: 'Ожидает проверки', unknown: 'Статус неизвестен', confirmed: 'Возврат подтверждён',
    recorded: 'Операция зафиксирована', verified: 'Сверка подтверждена',
    request: 'Запросить возврат', approve: 'Одобрить', reject: 'Отклонить',
    record: 'Записать операцию', verify: 'Подтвердить сверку'
  };
  var rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });

  function element(tag, text) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, fn) {
    var node = element('button', label);
    node.type = 'button';
    node.addEventListener('click', fn);
    return node;
  }

  // C06 binds one instance to a single authenticated session, station and shift.
  function create(root, api, station) {
    var styles = element('style', [
      '.phab-finance{display:grid;gap:12px;min-width:0;color:inherit;overflow-wrap:anywhere}',
      '.phab-finance :is(h2,h3,h4,p,ol){margin:0}',
      '.phab-finance article{display:grid;gap:8px;min-width:0;border:1px solid #87939e70;border-radius:12px;padding:14px}',
      '.phab-finance article[data-late]{border-inline-start:4px solid #b94a28}',
      '.phab-finance details{padding-block:6px;border-top:1px solid #87939e55}',
      '.phab-finance summary{cursor:pointer;font-weight:600;min-height:28px}',
      '.phab-finance form,.phab-finance label{display:grid;gap:8px;min-width:0}',
      '.phab-finance :is(input,select,button){box-sizing:border-box;min-width:0;max-width:100%;font:inherit;padding:8px}',
      '.phab-finance button{justify-self:start;cursor:pointer}',
      '.phab-finance :focus-visible{outline:2px solid currentColor;outline-offset:3px}'
    ].join(''));
    var content = element('section');
    content.className = 'phab-finance';
    root.replaceChildren(styles, content);
    var time = new Intl.DateTimeFormat('ru-RU', {
      timeZone: station.timeZone, dateStyle: 'short', timeStyle: 'short'
    });
    var generation = 0;
    var disposed = false;
    var pending = null;
    var busy = false;

    function panel(message, error) {
      var status = element('p', message);
      status.setAttribute('role', error ? 'alert' : 'status');
      content.replaceChildren(element('h2', 'Спорные операции'), status);
    }

    function failure(error) {
      if (error && (error.status === 401 || error.status === 403)) {
        pending = null;
        panel('Нет доступа к операциям этой станции.', true);
      } else if (pending && (!error || ![400, 404, 409].includes(error.status))) {
        panel('Ответ не получен. Проверьте исходную операцию перед следующим действием.', true);
        content.append(button('Проверить операцию', send));
      } else {
        pending = null;
        panel(error && error.status === 409
          ? 'Состояние изменилось. Обновите очередь перед решением.'
          : 'Не удалось получить актуальные данные.', true);
        content.append(button('Обновить очередь', load));
      }
    }

    async function send() {
      if (disposed || busy || !pending) return;
      var current = ++generation;
      busy = true;
      panel('Проверяем операцию…');
      try {
        await api.submit(pending.command, pending.key);
        if (disposed || current !== generation) return;
        pending = null;
        busy = false;
        await load();
      } catch (error) {
        if (disposed || current !== generation) return;
        busy = false;
        failure(error);
      }
    }

    function formFor(row, refund, action, current) {
      var details = element('details');
      details.append(element('summary', labels[action]));
      var form = element('form');
      var amount, reason, evidence;
      if (action === 'request') {
        var amountLabel = element('label', 'Сумма в рублях, до ' + rub.format(row.requestLimitMinor / 100) + ' ');
        amount = element('input');
        amount.required = true;
        amount.inputMode = 'decimal';
        amount.pattern = '[0-9]{1,6}([.,][0-9]{1,2})?';
        amountLabel.append(amount);
        var reasonLabel = element('label', 'Причина ');
        reason = element('select');
        [['cancellation', 'Отмена'], ['overpayment', 'Переплата'], ['service_adjustment', 'Корректировка услуги']]
          .forEach(function (item) {
            var option = element('option', item[1]);
            option.value = item[0];
            reason.append(option);
          });
        reasonLabel.append(reason);
        form.append(amountLabel, reasonLabel);
      }
      if (action === 'record' || action === 'verify') {
        var evidenceLabel = element('label', 'Идентификатор подтверждения без персональных данных ');
        evidence = element('input');
        evidence.required = true;
        evidence.autocomplete = 'off';
        evidence.pattern = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
        evidenceLabel.append(evidence);
        form.append(evidenceLabel);
      }
      var confirm = element('button', labels[action] + (refund ? ' · ' + rub.format(refund.amountMinor / 100) : ''));
      confirm.type = 'submit';
      form.append(confirm);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (disposed || busy || pending || generation !== current) return;
        var cmd = { action: action, differenceId: row.differenceId, orderId: row.orderId,
          expectedVersion: refund ? refund.version : row.orderVersion };
        if (refund) cmd.refundId = refund.refundId;
        if (evidence) cmd.evidenceId = evidence.value;
        if (amount) {
          var parts = amount.value.split(/[.,]/);
          cmd.amountMinor = Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0'));
          if (!Number.isSafeInteger(cmd.amountMinor) || cmd.amountMinor <= 0 ||
              cmd.amountMinor > row.requestLimitMinor) {
            amount.setCustomValidity('Укажите сумму в пределах доступного остатка.');
            amount.reportValidity();
            return;
          }
          cmd.reason = reason.value;
        }
        pending = { command: Object.freeze(cmd), key: global.crypto.randomUUID() };
        void send();
      });
      if (amount) amount.addEventListener('input', function () { amount.setCustomValidity(''); });
      details.append(form);
      return details;
    }

    function draw(view, current) {
      if (view.stationId !== station.id || view.day !== station.day) throw new Error('SCOPE_MISMATCH');
      panel(view.cases.length ? 'Состояние на ' + time.format(new Date(view.asOf)) : 'Спорных операций нет.');
      content.append(button('Обновить очередь', load));
      view.cases.forEach(function (row) {
        var card = element('article');
        if (row.overdue) card.setAttribute('data-late', '');
        card.append(element('h3', labels[row.reason]),
          element('p', 'Заказ ' + row.orderId + ' · ' + rub.format(row.amountMinor / 100)),
          element('p', (row.assigneeRole === 'finance' ? 'Финансы' : 'Смена') +
            (row.overdue ? ' · Срок истёк ' : ' · До ') + time.format(new Date(row.dueAt))),
          element('p', row.nextStep));
        if (row.blockNewSale) card.append(element('strong', 'Новые продажи заблокированы'));
        row.refunds.forEach(function (refund) {
          card.append(element('h4', labels[refund.status] + ' · ' + rub.format(refund.amountMinor / 100)));
          if (refund.history) {
            var history = element('ol');
            refund.history.forEach(function (item) {
              history.append(element('li', labels[item.action] + ' · ' + time.format(new Date(item.at))));
            });
            card.append(history);
          } else card.append(element('p', 'История требует сверки. Действия приостановлены.'));
          refund.actions.forEach(function (action) { card.append(formFor(row, refund, action, current)); });
        });
        if (row.requestLimitMinor > 0) card.append(formFor(row, null, 'request', current));
        content.append(card);
      });
    }

    async function load() {
      if (disposed || busy || pending) return;
      var current = ++generation;
      panel('Загружаем очередь…');
      try {
        var view = await api.list();
        if (!disposed && current === generation) draw(view, current);
      } catch (error) {
        if (!disposed && current === generation) failure(error);
      }
    }

    return {
      load: load,
      destroy: function () {
        disposed = true;
        generation++;
        pending = null;
        root.replaceChildren();
      }
    };
  }

  global.PHABPilotFinance = Object.freeze({ create: create });
})(window);
