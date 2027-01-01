(function () {
  'use strict';

  // Mounted explicitly by the CUP shell. All data comes from its authorized
  // server adapter. No global fetch, provider credentials or automatic writes.
  function mount(root, adapter) {
    var current = null;
    var request = null;
    var closed = false;
    var busy = false;
    var money = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
    var node = function (tag, text) {
      var element = document.createElement(tag);
      if (text !== undefined) element.textContent = text;
      return element;
    };
    var section = node('section');
    section.className = 'phab-pilot-catalog';
    var fields = node('div');
    var status = node('p');
    status.setAttribute('role', 'status');
    var actions = node('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
    section.append(node('h2', 'Расписание продаж'), fields, status, actions);
    root.replaceChildren(section);

    function button(label, action) {
      var b = node('button', label);
      b.type = 'button';
      b.addEventListener('click', action);
      actions.append(b);
      return b;
    }

    var choices = [];
    function selection() {
      return choices.flatMap(function (input, i) { return input.checked ? [i] : []; });
    }
    function sync() {
      var locked = busy || !!request || !current;
      choices.forEach(function (input) { input.disabled = locked; });
      save.disabled = locked || !selection().length;
      publish.disabled = busy || !request || typeof adapter.publish !== 'function';
      publish.textContent = request && request.sent ? 'Повторить с тем же ключом' : 'Опубликовать';
      edit.disabled = busy || !request || request.sent;
      reload.disabled = busy || !!request;
    }
    function show(view) {
      current = view;
      choices = [];
      fields.replaceChildren();
      if (!current) {
        status.textContent = 'Для станции нет доступной услуги или она в архиве.';
        return;
      }
      var when = new Intl.DateTimeFormat('ru-RU', {
        timeZone: view.timeZone, day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
      fields.append(
        node('h3', view.station + ' · ' + view.court),
        node('p', [view.address, view.courtKind, 'мест ' + view.capacity].filter(Boolean).join(' · ')),
        node('p', view.category + ' / ' + view.direction + ' / ' + view.service + ' · ' + view.durationMinutes + ' мин'),
        node('p', 'Продавец — ' + view.seller + '. В чеке — ' + view.receiptName),
        node('p', 'Условия отмены — ' + view.cancellationTerms),
        node('p', 'Версии · расписание ' + view.expectedVersion + ' · услуга ' + view.serviceVersion +
          ' · профиль ' + view.sellerProfileVersion + ' · пул ' + view.poolVersion)
      );
      var list = node('fieldset');
      list.style.cssText = 'min-width:0;padding:12px;border:1px solid #9cadb6;border-radius:8px';
      list.append(node('legend', 'Интервалы и цена за корт · ' + view.timeZone));
      view.slots.forEach(function (slot) {
        var label = node('label');
        label.style.cssText = 'display:flex;gap:8px;align-items:center;padding:8px 0;cursor:pointer';
        var input = node('input');
        input.type = 'checkbox';
        input.addEventListener('change', sync);
        choices.push(input);
        label.append(input, node('span', when.formatRange(new Date(slot.startsAt), new Date(slot.endsAt)) +
          ' · ' + money.format(slot.amountMinor / 100) + ' · тариф ' + slot.priceVersion));
        list.append(label);
      });
      if (choices.length) fields.append(list);
      status.textContent = !choices.length ? 'Нет подготовленных интервалов.' :
        'Выберите интервалы. Публикация расписания не открывает продажи и не подтверждает изоляцию.';
    }
    async function load() {
      if (busy || closed || request) return;
      busy = true;
      show(null);
      status.textContent = 'Загружаем версию каталога…';
      sync();
      try {
        var view = await adapter.read();
        if (!closed) show(view);
      } catch (_) {
        show(null);
        status.textContent = 'Каталог недоступен. Проверьте права на станцию и повторите чтение.';
      } finally {
        busy = false;
        sync();
      }
    }

    var save = button('Сохранить черновик', function () {
      if (busy || !current || request || !selection().length) return;
      var selected = selection();
      if (selected.some(function (i, n) {
        return n > 0 && Date.parse(current.slots[selected[n - 1]].endsAt) > Date.parse(current.slots[i].startsAt);
      })) {
        status.textContent = 'Выбранные интервалы пересекаются. Оставьте один вариант.';
        return;
      }
      request = {
        draft: { revision: current.revision, selected: selected },
        key: crypto.randomUUID(),
        sent: false
      };
      status.textContent = 'Черновик сохранён до закрытия панели. Интервалов — ' + selected.length +
        (typeof adapter.publish !== 'function' ? '. Публикация ещё не подключена.' : '. Проверьте выбранные цены.');
      sync();
    });
    var edit = button('Изменить выбор', function () {
      if (!request || request.sent || busy) return;
      request = null;
      status.textContent = 'Измените интервалы и сохраните новый черновик.';
      sync();
    });
    var publish = button('Опубликовать', async function () {
      if (closed || busy || !request || typeof adapter.publish !== 'function') return;
      busy = true;
      request.sent = true;
      status.textContent = 'Проверяем версию и отправляем расписание…';
      sync();
      try {
        var receipt = await adapter.publish(request.draft, request.key);
        if (closed) return;
        if (receipt.stationId !== current.stationId || receipt.courtId !== current.courtId ||
            !Number.isInteger(receipt.version) || receipt.version <= current.expectedVersion) throw new Error();
        request = null;
        show(null);
        status.textContent = 'Получена квитанция версии ' + receipt.version +
          '. Перед следующим изменением заново прочитайте каталог.';
      } catch (error) {
        if (error && ['CATALOG_FORBIDDEN', 'CATALOG_STALE', 'CATALOG_ARCHIVED', 'CATALOG_SLOT_INVALID',
          'CATALOG_DRAFT_INVALID', 'CATALOG_BINDING_INVALID'].includes(error.code)) {
          request = null;
          show(null);
          status.textContent = 'Условия изменились или нет прав. Проверьте данные у владельца и обновите каталог.';
        } else {
          status.textContent = 'Результат не подтверждён. Сверьте операцию. Для повтора сохранён исходный ключ.';
        }
      } finally {
        busy = false;
        sync();
      }
    });
    var reload = button('Прочитать версию', load);
    load();
    return function unmount() {
      closed = true;
      section.remove();
    };
  }

  window.PhabPilotCatalog = { mount: mount };
})();
