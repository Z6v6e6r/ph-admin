(function (global) {
  'use strict';
  // Loaded only by the isolated reviewer page. No station, staff or assignment
  // selectors. The Node process binds exactly one employee and one task.
  function create(root, api) {
    if (global !== global.top || global.location.href !== 'about:blank' || api?.environment !== 'test' ||
        typeof api.read !== 'function' || typeof api.decide !== 'function') throw Error('REVIEW_PREVIEW_DENIED');
    const make = (tag, text) => {
      const element = document.createElement(tag);
      if (text) element.textContent = text;
      return element;
    };
    const style = make('style', `
      .phv {max-width:510px;margin:18px auto;padding:clamp(16px,4vw,32px);border:1px solid #d5e0e1;
        border-radius:20px;font:15px/1.5 system-ui,sans-serif;color:#132e37;background:#f2f6f7;overflow-wrap:anywhere}
      .phv h2,.phv p {margin:0 0 12px}
      .phv h2 {font-size:clamp(22px,4vw,28px);line-height:1.2}
      .phv small {color:#116358;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
      .phv article {padding:16px;border:1px solid #dfe7ea;border-radius:14px;background:white;margin:14px 0}
      .phv button {font:inherit;font-weight:600;min-height:44px;background:white;color:#07574c;
        border:1px solid #8aaba8;border-radius:10px;padding:8px 13px;cursor:pointer}
      .phv button:first-child {color:white;background:#07574c;border-color:#07574c}
      .phv button:focus-visible {outline:3px solid #006cb1;outline-offset:3px}
      .phv nav {display:flex;flex-wrap:wrap;gap:10px}
      .phv footer {color:#506772;font-size:14px}
    `);
    const panel = make('section');
    panel.className = 'phv';
    panel.setAttribute('aria-label', 'Рабочее место проверяющего');
    const body = make('article');
    body.setAttribute('aria-live', 'polite');
    panel.append(make('small', 'Тестовый стенд · Проверяющий'), make('h2', 'Назначенная задача'), body,
      make('footer', 'Заключение сохранится отдельно. Профили, брони и платежи останутся без изменений.'));
    root.replaceChildren(style, panel);
    let active = true, epoch = 0, busy = false, uncertain = false, stop;
    const valid = version => active && version === epoch && !document.hidden;
    function draw(text, buttons, focus) {
      const version = ++epoch;
      const nav = make('nav');
      nav.setAttribute('aria-label', 'Действия по назначению');
      for (const [label, command] of buttons) {
        const button = make('button', label);
        button.type = 'button';
        button.addEventListener('click', () => {
          if (valid(version) && !busy) command();
        });
        nav.append(button);
      }
      body.replaceChildren(...text.map(line => make('p', line)), nav);
      if (focus) nav.firstElementChild?.focus();
    }
    const reread = ['Проверить запись', () => run()];
    function select(outcome) {
      const title = outcome === 'resolved' ? 'Подтвердить отметку «Решено»?' : 'Отклонить обращение?';
      draw([title, 'После подтверждения изменить решение нельзя.'], [
        ['Назад', () => run()], ['Подтвердить', () => run(outcome)]
      ], true);
    }
    async function run(outcome) {
      if (!active || document.hidden || busy || (outcome && uncertain)) return;
      busy = true;
      if (outcome) uncertain = true;
      draw([outcome ? 'Сохраняем решение…' : 'Проверяем назначение…'], []);
      const version = epoch;
      const result = await new Promise(resolve => {
        const timer = global.setTimeout(() => resolve(null), 8000);
        const finish = value => { global.clearTimeout(timer); resolve(value); };
        stop = () => finish(null);
        Promise.resolve().then(() => valid(version) && (outcome ? api.decide(outcome) : api.read()))
          .then(finish, () => finish(null));
      });
      if (!valid(version)) return;
      busy = false;
      stop = null;
      if (result?.status === 'forbidden') {
        draw(['Назначение недоступно'], []);
        return;
      }
      const state = result?.status;
      if (!['profiles', 'sales'].includes(result?.section) || typeof result.ref !== 'string' ||
          !/^[a-f0-9]{12}$/.test(result.ref) || !['pending', 'resolved', 'rejected'].includes(state) ||
          (outcome && state !== outcome)) {
        draw(['Результат не подтверждён. Проверьте запись перед дальнейшими действиями.'], [reread], true);
        return;
      }
      const title = (result.section === 'profiles' ? 'Конфликт профилей' : 'Расхождение продажи') +
        ' · № ' + result.ref.toUpperCase();
      if (state === 'pending') {
        uncertain = false;
        draw([title, 'Ожидает вашего заключения'], [
          ['Отметить «Решено»', () => select('resolved')], ['Отклонить', () => select('rejected')]
        ], false);
      } else {
        draw([title, state === 'resolved' ? 'Записано решение «Решено»' : 'Обращение отклонено'], [reread], true);
      }
    }
    function clear() {
      epoch++;
      stop?.();
      busy = false;
      body.replaceChildren();
    }
    function visibility() { if (document.hidden) clear(); else void run(); }
    function destroy() {
      active = false;
      clear();
      root.replaceChildren();
      document.removeEventListener('visibilitychange', visibility);
      global.removeEventListener('pagehide', destroy);
    }
    document.addEventListener('visibilitychange', visibility);
    global.addEventListener('pagehide', destroy);
    return Object.freeze({ load: () => run(), destroy });
  }
  global.PHABTestReviewer = Object.freeze({ create });
})(window);
