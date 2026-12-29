(function (global) {
  'use strict';
  var columns = [
    ['salesMinor', 'Продажи'], ['cancelledMinor', 'Отмены'], ['capturedMinor', 'Поступления'],
    ['advanceMinor', 'В том числе авансы'], ['providedMinor', 'Услуги оказаны'],
    ['refundedMinor', 'Возвраты'], ['payoutMinor', 'Выплаты'], ['feeMinor', 'Комиссия'], ['debtMinor', 'Долг']
  ];
  var missing = { orders: 'заказы', payments: 'оплаты', bank: 'выписка банка', receipts: 'чеки',
    services: 'оказание услуг', refunds: 'возвраты', protection: 'защита кортов' };
  var reasons = {
    CAPTURE_WITHOUT_CONFIRMED_SLOT: 'Оплата без подтверждённой брони', UNKNOWN_ATTEMPT: 'Платёж уточняется',
    RECEIPT_OVERDUE: 'Проверьте чек', REFUND_UNVERIFIED: 'Возврат не подтверждён',
    PAYOUT_MISMATCH: 'Выплата не совпала с выпиской', PROTECTION_LOST: 'Защита времени утрачена',
    PAYOUT_PENDING: 'Ожидается выплата', SOURCE_MISSING: 'Не все источники доступны',
    SERVICE_UNKNOWN: 'Оказание услуги уточняется', DEBT_OPEN: 'Остался долг', PAYMENT_ABANDONED: 'Оплата не завершена'
  };
  var attendance = { present: 'Явка', absent: 'Неявка', not_marked: 'Явка не отмечена' };
  var rubles = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
  var stamp = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
  var digest = /^[0-9a-f]{64}$/;
  function node(tag, label) {
    var el = document.createElement(tag);
    if (label !== undefined) el.textContent = label;
    return el;
  }
  function message(label) {
    var el = node('p', label);
    el.setAttribute('role', 'status');
    return el;
  }
  function button(label, event) {
    var el = node('button', label);
    el.type = 'button';
    el.addEventListener('click', event);
    return el;
  }
  function figures(totals, compact) {
    var grid = node('dl');
    grid.style.display = 'grid';
    grid.style.gridTemplateColumns = 'repeat(auto-fit,minmax(min(150px,100%),1fr))';
    grid.style.gap = '8px';
    columns.forEach(function (pair) {
      var value = totals[pair[0]];
      if (compact && value === 0) return;
      var item = node('div');
      item.style.padding = '8px';
      item.style.background = '#f2f6f7';
      item.style.borderRadius = '8px';
      var amount = node('dd', Number.isSafeInteger(value) && value >= 0 ? rubles.format(value / 100) : 'Нет данных');
      amount.style.margin = '2px 0 0';
      amount.style.fontWeight = '600';
      item.append(node('dt', pair[1]), amount);
      grid.append(item);
    });
    return grid;
  }
  function complete(totals) {
    return columns.every(function (pair) {
      var amount = totals && totals[pair[0]];
      return Number.isSafeInteger(amount) && amount >= 0;
    }) && totals.debtMinor === 0;
  }
  function create(root, api, scope) {
    var active = true;
    var generation = 0;
    var timer;
    function clear() {
      generation++;
      global.clearTimeout(timer);
      root.replaceChildren();
    }
    function matches(value) {
      return value && value.stationId === scope.stationId && value.sellerId === scope.sellerId && value.day === scope.day;
    }
    function failed() {
      clear();
      root.append(message('Не удалось проверить отчёт и права. Обновите данные.'), button('Обновить отчёт', load));
    }
    async function load() {
      if (!active) return;
      clear();
      var request = generation;
      root.append(message('Получаем отчёт за день…'));
      try {
        var view = await api.read();
        if (request !== generation) return;
        if (!matches(view) || !Array.isArray(view.rows) || !Array.isArray(view.missingSources)) throw Error();
        var expires = Date.parse(view.expiresAt);
        var matched = view.status === 'matched' && view.rows.length && !view.missingSources.length &&
          complete(view.totals) && view.rows.every(function (r) {
            return r.status === 'matched' && complete(r.totals) && Array.isArray(r.reasons) && !r.reasons.length;
          }) && expires > Date.now();
        var panel = node('section');
        panel.style.overflowWrap = 'anywhere';
        panel.setAttribute('aria-label', 'Сверка продаж за день');
        panel.append(node('h3', 'Сверка продаж за ' + scope.day.split('-').reverse().join('.')),
          node('p', (scope.stationName || 'Станция ' + scope.stationId.slice(-8)) + ' · ' +
            (scope.sellerName || 'Продавец ' + scope.sellerId.slice(-8))));
        var status = message(matched ? 'Сверено по всем источникам' : !view.rows.length ?
          'Записей нет. Сверка не подтверждена.' : view.status === 'open' ?
            'Есть расхождения или ожидаемые операции' : 'Недостаточно данных для сверки');
        status.style.color = matched ? '#146349' : '#804400';
        panel.append(status, node('p', 'Снимок на ' + stamp.format(new Date(view.asOf)) + ' МСК'));
        if (view.missingSources.length) panel.append(node('p', 'Нет полных данных — ' +
          view.missingSources.map(function (s) { return missing[s] || 'источник уточняется'; }).join(', ')));
        panel.append(figures(view.totals), node('p', 'Авансы входят в поступления. Услуги показаны за день оказания.'),
          button('Обновить отчёт', load));
        if (matched && view.canExport === true && digest.test(view.review) && typeof api.exportRegister === 'function') {
          var save = button('Скачать реестр для бухгалтерии', async function () {
            if (request !== generation || save.disabled) return;
            if (expires <= Date.now()) return failed();
            save.disabled = true;
            try {
              var file = await api.exportRegister(view.review);
              if (request !== generation) return;
              if (!matches(file.register) || file.register.schema !== 'game-sales-day-v1' ||
                  !digest.test(file.digest) || !digest.test(file.register.batchId) || expires <= Date.now()) throw Error();
              var url = global.URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
              try {
                var link = node('a');
                link.href = url;
                link.download = 'game-sales-' + scope.day + '-' + file.register.batchId.slice(0, 12) + '.json';
                link.click();
              } finally { global.URL.revokeObjectURL(url); }
              save.disabled = false;
            } catch (_) { if (request === generation) failed(); }
          });
          panel.append(save);
        }
        view.rows.forEach(function (row) {
          var item = node('article');
          item.style.borderTop = '1px solid #d5dfe5';
          item.style.marginTop = '16px';
          item.append(node('h4', 'Заказ ' + row.orderId.slice(-8)), node('p', 'Аренда ' +
            row.serviceDay.split('-').reverse().join('.') + ' · ' + (attendance[row.attendanceStatus] || 'Нет данных о явке')));
          if (row.expectedPayoutDay) item.append(node('p', 'Дата выплаты по плану ' + row.expectedPayoutDay.split('-').reverse().join('.')));
          row.reasons.forEach(function (reason) { item.append(node('p', reasons[reason] || 'Требуется проверка')); });
          if (row.status !== 'matched' && !row.reasons.length) item.append(node('p', 'Требуется проверка'));
          item.append(figures(row.totals, true));
          if (view.canOpen === true && typeof api.openOrder === 'function' && typeof api.order === 'function') {
            var open = button('Открыть заказ ' + row.orderId.slice(-8), async function () {
              if (request !== generation || open.disabled) return;
              open.disabled = true;
              try {
                var link = await api.order(row.orderId);
                if (request !== generation) return;
                if (!matches(link) || link.orderId !== row.orderId || link.serviceDay !== row.serviceDay) throw Error();
                await api.openOrder(link);
                open.disabled = false;
              } catch (_) { if (request === generation) failed(); }
            });
            item.append(open);
          }
          panel.append(item);
        });
        root.replaceChildren(panel);
        if (matched) timer = global.setTimeout(function () {
          if (request !== generation) return;
          clear();
          root.append(message('Данные устарели. Для сверки обновите отчёт.'), button('Обновить отчёт', load));
        }, Math.max(0, expires - Date.now()));
      } catch (_) { if (request === generation) failed(); }
    }
    return { load: load, destroy: function () { active = false; clear(); } };
  }
  global.PHABPilotReports = { create: create };
})(window);
