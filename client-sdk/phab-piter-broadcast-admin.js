(function () {
  'use strict';

  function initialize() {
    var config = window.__PHAB_ADMIN_CONFIG__ || {};
    var root = config.mountSelector && document.querySelector(config.mountSelector);
    if (!root || !(config.roles || []).some(function (role) {
      return role === 'SUPER_ADMIN' || role === 'MANAGER';
    })) return;

    var url = String(config.apiBaseUrl).replace(/\/$/, '') + '/messenger/settings/stations/Piter/broadcast-targets';
    async function request(method, body) {
      var response = await fetch(url, {
        method: method,
        credentials: 'same-origin',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body && JSON.stringify(body)
      });
      var data = await response.json();
      if (!response.ok) {
        var error = new Error(typeof data.message === 'string' ? data.message : 'Проверьте UUID приставок');
        error.status = response.status;
        throw error;
      }
      return data.tournamentBroadcastTargets;
    }

    function render() {
      var title = Array.from(root.querySelectorAll('.phab-admin-settings-row-title')).find(function (node) {
        return node.textContent.endsWith(' (Piter)');
      });
      var main = title && title.parentElement;
      var form = main && main.querySelector('.phab-admin-settings-form');
      if (!form || form.dataset.piterBroadcast) return;
      form.dataset.piterBroadcast = 'true';
      form.replaceChildren();

      var meta = main.querySelector('.phab-admin-settings-row-meta');
      if (meta) meta.textContent = meta.textContent.replace(/ · приставка: .*? · обновлено /, ' · обновлено ');

      function makeInput(label) {
        var input = document.createElement('input');
        input.className = 'phab-admin-settings-input';
        input.autocomplete = 'off';
        input.placeholder = label;
        input.setAttribute('aria-label', label + ' — Питер');
        form.appendChild(input);
        return input;
      }
      var first = makeInput('UUID приставки экрана 1');
      var second = makeInput('UUID приставки экрана 2');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'phab-admin-btn-secondary';
      form.appendChild(button);
      var status = document.createElement('div');
      status.className = 'phab-admin-settings-row-meta';
      status.setAttribute('role', 'status');
      form.appendChild(status);

      var loaded = false;
      var expected = null;
      function setBusy(busy) {
        button.disabled = busy;
        first.disabled = busy || !loaded;
        second.disabled = busy || !loaded;
        button.textContent = loaded ? 'Сохранить привязки' : 'Обновить привязки';
      }
      function showTargets(targets, message) {
        expected = targets;
        first.value = targets ? targets.right_arena : '';
        second.value = targets ? targets.left_arena : '';
        status.textContent = message || (targets ? '2 из 2 привязаны' : 'Приставки не привязаны');
        loaded = true;
      }
      async function load() {
        setBusy(true);
        status.textContent = 'Загрузка привязок…';
        try {
          showTargets(await request('GET'));
        } catch (_error) {
          status.textContent = 'Не удалось загрузить привязки приставок';
        } finally {
          setBusy(false);
        }
      }
      button.addEventListener('click', async function () {
        if (!loaded) {
          await load();
          return;
        }
        var right = first.value.trim();
        var left = second.value.trim();
        if (Boolean(right) !== Boolean(left)) {
          status.textContent = 'Укажите оба UUID или очистите оба поля';
          return;
        }
        setBusy(true);
        try {
          var saved = await request('PATCH', {
            tournamentBroadcastTargets: right ? { right_arena: right, left_arena: left } : null,
            expectedTargets: expected
          });
          showTargets(saved, saved ? '2 из 2 привязаны' : 'Привязки приставок удалены');
        } catch (error) {
          if (error.status === 409) loaded = false;
          status.textContent = error.message || 'Не удалось сохранить привязки приставок';
        } finally {
          setBusy(false);
        }
      });
      load();
    }

    new MutationObserver(render).observe(root, { childList: true, subtree: true });
    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize, { once: true });
  } else {
    initialize();
  }
})();
