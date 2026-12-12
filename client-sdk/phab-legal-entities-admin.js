(function () {
  'use strict';

  function element(tag, text, className) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, type) {
    var node = element('button', text, 'phab-admin-community-tab');
    node.type = type || 'button';
    return node;
  }

  function control(form, label, name, options) {
    var wrapper = element('label', label, 'phab-admin-settings-label');
    var node;
    if (options.choices) {
      node = element('select');
      options.choices.forEach(function (choice) {
        var option = element('option', choice[1]);
        option.value = choice[0];
        node.appendChild(option);
      });
    } else {
      node = element(options.multiline ? 'textarea' : 'input');
      if (!options.multiline) node.type = options.type || 'text';
      if (options.max) node.maxLength = options.max;
      if (options.secret) {
        node.autocomplete = 'new-password';
        node.spellcheck = false;
        node.dataset.secret = 'true';
      }
      if (options.required) node.required = true;
      if (options.readOnly) node.readOnly = true;
    }
    node.name = name;
    node.className = 'phab-admin-settings-input';
    node.value = options.value || '';
    wrapper.appendChild(node);
    form.appendChild(wrapper);
    return node;
  }

  function card(grid, title) {
    var section = element('section', '', 'phab-admin-settings-card');
    section.appendChild(element('h3', title, 'phab-admin-settings-head'));
    grid.appendChild(section);
    return section;
  }

  function create(root, api) {
    var status = element('p');
    status.setAttribute('role', 'status');
    var grid = element('div', '', 'phab-admin-settings-grid');
    var list = card(grid, 'Юрлица');
    var editor = card(grid, 'Карточка юрлица');
    var payment = card(grid, 'Эквайринг, касса и ОФД');
    root.append(status, grid);

    var entities = [];
    var current = null;
    var bank = 'alfa';
    var environment = 'test';
    var busy = false;

    function clearSecrets() {
      root.querySelectorAll('[data-secret]').forEach(function (node) { node.value = ''; });
    }

    async function run(action, success) {
      if (busy) return;
      busy = true;
      status.textContent = 'Загрузка…';
      grid.setAttribute('aria-busy', 'true');
      var controls = Array.from(grid.querySelectorAll('input, button, select, textarea'));
      var enabled = controls.filter(function (node) { return !node.disabled; });
      enabled.forEach(function (node) { node.disabled = true; });
      try {
        await action();
        status.textContent = success || '';
      } catch (error) {
        clearSecrets();
        status.textContent = error.message || 'Не удалось сохранить данные.';
      } finally {
        enabled.forEach(function (node) { node.disabled = false; });
        grid.removeAttribute('aria-busy');
        busy = false;
      }
    }

    async function refreshList() {
      var result = await api.listLegalEntities();
      entities = result.entities;
    }

    function choose(inn) {
      clearSecrets();
      run(async function () {
        current = inn ? await api.getLegalEntity(inn) : null;
        bank = 'alfa';
        environment = 'test';
        render();
      });
    }

    function render() {
      list.replaceChildren(element('h3', 'Юрлица', 'phab-admin-settings-head'));
      var actions = element('div', '', 'phab-admin-community-tabs');
      var newButton = button('Новое юрлицо');
      newButton.addEventListener('click', function () { choose(''); });
      var refresh = button('Обновить');
      refresh.addEventListener('click', load);
      actions.append(newButton, refresh);
      list.appendChild(actions);
      if (!entities.length) list.appendChild(element('p', 'Юрлиц пока нет.'));
      var items = element('div', '', 'phab-admin-settings-list');
      entities.forEach(function (entity) {
        var select = button(entity.legalName + ' · ИНН ' + entity.inn);
        select.setAttribute('aria-pressed', String(Boolean(current && current.inn === entity.inn)));
        select.addEventListener('click', function () { choose(entity.inn); });
        items.appendChild(select);
      });
      list.appendChild(items);

      editor.replaceChildren(element('h3', current ? 'Карточка юрлица' : 'Новое юрлицо', 'phab-admin-settings-head'));
      var form = element('form', '', 'phab-admin-settings-form');
      var company = current || {};
      var inn = control(form, 'ИНН', 'inn', { value: company.inn, max: 12, required: true, readOnly: !!current });
      inn.inputMode = 'numeric';
      inn.pattern = '[0-9]{10}|[0-9]{12}';
      var kpp = control(form, 'КПП организации', 'kpp', { value: company.kpp, max: 9 });
      kpp.inputMode = 'numeric';
      kpp.pattern = '[0-9]{9}';
      control(form, 'Полное наименование', 'legalName', { value: company.legalName, max: 240, required: true });
      control(form, 'Система налогообложения', 'taxation', { value: company.taxation, max: 80 });
      control(form, 'Ставка НДС', 'vat', { value: company.vat, max: 40 });
      control(form, 'Адрес сайта расчётов', 'settlementUrl', { value: company.settlementUrl, type: 'url', max: 400 });
      control(form, 'ОФД юрлица', 'ofdName', { value: company.ofdName, max: 160 });
      control(form, 'Договор юрлица с ОФД', 'ofdContract', { value: company.ofdContract, max: 120 });
      form.appendChild(button('Сохранить юрлицо', 'submit'));
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var fields = Object.fromEntries(new FormData(form));
        run(async function () {
          var saved;
          if (current) {
            delete fields.inn;
            fields.revision = current.revision;
            saved = await api.updateLegalEntity(current.inn, fields);
          } else {
            saved = await api.createLegalEntity(fields);
          }
          current = saved;
          entities = entities.filter(function (entity) { return entity.inn !== saved.inn; });
          entities.push({ inn: saved.inn, legalName: saved.legalName });
          render();
        }, 'Юрлицо сохранено.');
      });
      editor.appendChild(form);
      renderPayment();
    }

    function renderPayment() {
      payment.replaceChildren(element('h3', 'Эквайринг, касса и ОФД', 'phab-admin-settings-head'));
      if (!current) {
        payment.appendChild(element('p', 'Сохраните юрлицо, чтобы добавить подключение.'));
        return;
      }

      payment.appendChild(element('p', 'Конфигурации сохраняются в ЦУП. Для приёма платежей и выдачи чеков требуется подключение платёжного сервиса.'));
      var selection = element('div', '', 'phab-admin-settings-form');
      var bankInput = control(selection, 'Банк', 'bank', { value: bank, choices: [['alfa', 'Альфа‑Банк'], ['tbank', 'Т‑Банк']] });
      var environmentInput = control(selection, 'Контур', 'environment', { value: environment, choices: [['test', 'Тестовый'], ['production', 'Рабочий']] });
      function switchSlot() {
        bank = bankInput.value;
        environment = environmentInput.value;
        renderPayment();
      }
      bankInput.addEventListener('change', switchSlot);
      environmentInput.addEventListener('change', switchSlot);
      payment.appendChild(selection);

      var saved = current.connections[bank + '_' + environment] || {};
      var form = element('form', '', 'phab-admin-settings-form');
      var alfa = bank === 'alfa';
      var cashbox = alfa ? 'CloudKassir' : 'Orange Data';
      var account = control(form, alfa ? 'Логин API магазина' : 'Ключ терминала', 'account', { value: saved.account, max: 120 });
      var route = control(form, 'Маршрут чека', 'route', {
        value: saved.route || 'unconfigured',
        choices: [['unconfigured', 'Не выбран'], ['bank', cashbox + ' через банк'], ['direct', cashbox + ' напрямую']]
      });
      control(form, 'ОФД подключения', 'ofdName', { value: saved.ofdName, max: 160 });
      control(form, 'Договор подключения с ОФД', 'ofdContract', { value: saved.ofdContract, max: 120 });
      var fiscal = control(form, 'Версия ФФД', 'fiscalFormat', {
        value: saved.fiscalFormat, choices: [['', 'Не указана'], ['1.05', '1.05'], ['1.1', '1.1'], ['1.2', '1.2']]
      });
      var providerFields = element('div', '', 'phab-admin-settings-form');
      var submit = button('Сохранить настройки', 'submit');
      form.append(providerFields, submit);
      payment.appendChild(form);

      function credential(label, name, multiline) {
        var field = control(providerFields, label, name, {
          type: 'password', secret: true, max: multiline ? 16384 : 1024, multiline: multiline
        });
        if (!(saved.savedCredentials || []).includes(name)) return;
        var wrapper = element('label', '', 'phab-admin-settings-label phab-admin-legal-checkbox');
        var remove = element('input');
        remove.type = 'checkbox';
        remove.name = 'clear-' + name;
        remove.addEventListener('change', function () {
          if (remove.checked) field.value = '';
          field.disabled = remove.checked;
        });
        wrapper.append(remove, document.createTextNode(' Удалить ' + label.toLowerCase()));
        providerFields.appendChild(wrapper);
      }

      function updateCredentialStatus() {
        var cashboxInput = providerFields.querySelector('[name="cashboxAccount"]');
        var sameBank = account.value.trim() === saved.account;
        var sameCashbox = sameBank && route.value === saved.route &&
          (!cashboxInput || cashboxInput.value.trim() === saved.cashboxAccount);
        providerFields.querySelectorAll('[data-secret]').forEach(function (field) {
          var remove = providerFields.querySelector('[name="clear-' + field.name + '"]');
          if (!remove) return;
          var retained = field.name === 'bankPassword' ? sameBank : sameCashbox;
          field.placeholder = retained ? 'Сохранено. Заполните для замены' : '';
          remove.closest('label').classList.toggle('phab-admin-hidden', !retained);
          if (!retained) remove.checked = false;
          field.disabled = remove.checked;
        });
      }

      function renderCredentials() {
        providerFields.replaceChildren();
        if (route.value === 'bank' && alfa) {
          providerFields.appendChild(element('p', 'Для этого маршрута CloudKassir настраивается в кабинете Альфа‑Банка.'));
        }
        var hasCashboxAccount = route.value === 'direct' || (route.value === 'bank' && !alfa);
        var fixedFormat = alfa && route.value === 'bank';
        Array.from(fiscal.options).forEach(function (option) {
          option.disabled = fixedFormat && option.value !== '1.2';
        });
        if (fixedFormat) fiscal.value = '1.2';
        if (hasCashboxAccount) {
          var cashboxInput = control(providerFields, alfa ? 'Public ID CloudKassir' : 'Код группы касс Orange Data', 'cashboxAccount', {
            value: route.value === saved.route ? saved.cashboxAccount : '', max: 120
          });
          cashboxInput.addEventListener('input', updateCredentialStatus);
        }
        credential(alfa ? 'Пароль API магазина' : 'Пароль терминала', 'bankPassword', false);
        if (route.value === 'direct' && alfa) credential('API Secret CloudKassir', 'cashboxSecret', false);
        if (route.value === 'direct' && !alfa) {
          credential('Клиентский сертификат Orange Data (PEM)', 'clientCertificate', true);
          credential('Ключ клиентского сертификата (PEM)', 'clientKey', true);
          credential('Ключ подписи запроса (PEM)', 'signingKey', true);
        }
        updateCredentialStatus();
      }
      route.addEventListener('change', renderCredentials);
      account.addEventListener('input', updateCredentialStatus);
      renderCredentials();

      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var fields = Object.fromEntries(new FormData(form));
        var payload = { revision: current.revision, credentials: {}, clearCredentials: [] };
        ['account', 'route', 'cashboxAccount', 'ofdName', 'ofdContract', 'fiscalFormat'].forEach(function (key) {
          payload[key] = fields[key] || '';
        });
        providerFields.querySelectorAll('[data-secret]').forEach(function (field) {
          if (fields[field.name]) payload.credentials[field.name] = fields[field.name];
          if (fields['clear-' + field.name]) payload.clearCredentials.push(field.name);
        });
        clearSecrets();
        run(async function () {
          current = await api.saveLegalEntityConnection(current.inn, bank, environment, payload);
          renderPayment();
        }, 'Настройки подключения сохранены.');
      });
    }

    function load() {
      return run(async function () {
        await refreshList();
        if (current) current = await api.getLegalEntity(current.inn);
        render();
      });
    }

    render();
    return { load: load, clearSecrets: clearSecrets };
  }

  window.PHABLegalEntitiesAdmin = { create: create };
})();
