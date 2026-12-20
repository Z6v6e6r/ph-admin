(function (global) {
  'use strict';

  var FLOW_STEPS = [
    ['RECIPIENT_KIND', 'Кому подарок'],
    ['DESIGN', 'Дизайн'],
    ['DENOMINATION', 'Номинал'],
    ['MESSAGE', 'Поздравление'],
    ['DELIVERY', 'Доставка'],
    ['REVIEW', 'Проверка заказа']
  ];
  var REQUIRED_STEPS = ['DESIGN', 'DENOMINATION', 'REVIEW'];
  var mounted = false;
  var previewBridge = global.__PHAB_GIFT_PREVIEW_EDITOR__ === true;
  var giftBridge = previewBridge;
  var previewAdminRoot = '/api/ui/gift-preview-admin';
  var previewMediaBase = '/giftcard-preview';

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  var journalDateFormat = new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow'
  });
  var journalAmountFormat = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
  function journalDate(value) {
    var date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? journalDateFormat.format(date) : '';
  }

  function operationId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return 'phab-gift-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function defaultCatalog() {
    return {
      title: 'Подарочные сертификаты ПаделХАБ',
      publicEnabled: true,
      availableFrom: null,
      availableTo: null,
      flowSteps: FLOW_STEPS.map(function (step) { return step[0]; }),
      policy: {
        validityStart: 'ISSUE',
        validityDays: 365,
        activationDeadlineDays: null,
        scheduledDeliveryEnabled: !previewBridge,
        emailAttachmentEnabled: true
      },
      designs: [
        {
          key: 'classic',
          audience: 'UNIVERSAL',
          title: 'Классический',
          description: null,
          imageUrl: '',
          alt: 'Подарочный сертификат ПаделХАБ',
          codeXPercent: 5.1,
          codeYPercent: 88,
          amountXPercent: 78.3,
          amountYPercent: 88,
          active: true,
          sortOrder: 10
        }
      ],
      denominations: [
        { amountMinor: 300000, currency: 'RUB', active: true, sortOrder: 10 },
        { amountMinor: 500000, currency: 'RUB', active: true, sortOrder: 20 },
        { amountMinor: 1000000, currency: 'RUB', active: true, sortOrder: 30 }
      ]
    };
  }

  function toInput(view) {
    return {
      title: view.title,
      publicEnabled: view.publicEnabled === true,
      availableFrom: view.availableFrom || null,
      availableTo: view.availableTo || null,
      flowSteps: Array.isArray(view.flowSteps) ? view.flowSteps.slice() : [],
      policy: Object.assign({}, view.policy),
      designs: (view.designs || []).map(function (item) {
        return {
          key: item.key,
          audience: item.audience,
          title: item.title,
          description: item.description || null,
          imageUrl: item.imageUrl,
          alt: item.alt,
          codeXPercent: Number(item.codeXPercent === undefined ? 5.1 : item.codeXPercent),
          codeYPercent: Number(item.codeYPercent === undefined ? 88 : item.codeYPercent),
          amountXPercent: Number(item.amountXPercent === undefined ? 78.3 : item.amountXPercent),
          amountYPercent: Number(item.amountYPercent === undefined ? 88 : item.amountYPercent),
          active: item.active === true,
          sortOrder: Number(item.sortOrder || 0)
        };
      }),
      denominations: (view.denominations || []).map(function (item) {
        return {
          amountMinor: Number(item.amountMinor),
          currency: 'RUB',
          active: item.active === true,
          sortOrder: Number(item.sortOrder || 0)
        };
      })
    };
  }

  function createApi(tenantKey) {
    var adminRoot = giftBridge ? previewAdminRoot : '/api/ui/padlhub-admin/' + encodeURIComponent(tenantKey);

    async function request(path, method, contentType, body) {
      var headers = { Accept: 'application/json' };
      if (contentType) headers['Content-Type'] = contentType;
      if (method !== 'GET') headers['Idempotency-Key'] = operationId();
      var response = await fetch(adminRoot + path, {
        method: method, credentials: 'same-origin', headers: headers, body: body
      });
      var isJson = (response.headers.get('content-type') || '').indexOf('application/json') >= 0;
      var payload = isJson ? await response.json().catch(function () { return null; }) : null;
      if (response.ok && payload) return payload;

      var message = payload && typeof payload.message === 'string' ? payload.message : '';
      if (response.status === 401) {
        message = payload && payload.code === 'AUTH_TOKEN_INVALID'
          ? 'Подключение каталога сертификатов недоступно.'
          : 'Сессия ЦУП истекла. Обновите страницу и войдите в ЦУП.';
      }
      var error = new Error(message || 'Каталог сертификатов недоступен. Повторите попытку.');
      error.status = response.status;
      throw error;
    }

    return {
      getPreviewAccess: function () {
        return request('/session', 'GET');
      },
      getSummary: function (from,through) {
        return request('/sales-summary?' + new URLSearchParams({from:from,through:through}), 'GET');
      },
      getRegistry: function () {
        return request('/registry', 'GET');
      },
      getCatalog: function () {
        return request('/gift-certificate-catalog', 'GET');
      },
      records: function (action, input) {
        return request('/registry/' + action, 'POST', 'application/json', JSON.stringify(input));
      },
      history: function (before) {
        return request('/registry/operator-actions', 'POST', 'application/json', JSON.stringify(before ? {before:before} : {}));
      },
      service: function (command, input) {
        return request('/gift-certificates/' + command, 'POST', 'application/json', JSON.stringify(input));
      },
      lookupCertificates: function (query) {
        return request('/gift-certificates/lookup', 'POST', 'application/json', JSON.stringify(query));
      },
      saveDraft: function (expectedRevision, catalog) {
        return request('/gift-certificate-catalog/draft', 'PUT', 'application/json',
          JSON.stringify({ expectedRevision: expectedRevision, catalog: catalog }));
      },
      publish: function (catalogId, expectedRevision) {
        return request('/gift-certificate-catalog/draft/publish', 'POST', 'application/json',
          JSON.stringify({ catalogId: catalogId, expectedRevision: expectedRevision }));
      },
      uploadMedia: function (file) {
        return request('/gift-certificate-media', 'POST', file.type, file);
      }
    };
  }

  function artworkAmount(denomination) {
    if (!denomination) return '—';
    var minor = denomination.amountMinor;
    return new Intl.NumberFormat('ru-RU', {
      minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
      maximumFractionDigits: 2
    }).format(minor / 100) + '₽';
  }

  function artworkAmountStyle(design, amount) {
    return 'left:' + Math.min(Number(design.amountXPercent), 84.5) + '%;top:' +
      Math.min(Number(design.amountYPercent), 92.5) + '%;font-size:' +
      Math.min(3.2, 20 / amount.length) + 'cqw';
  }

  function ensureStyles() {
    if (document.getElementById('phab-gift-certificates-style')) return;
    var style = document.createElement('style');
    style.id = 'phab-gift-certificates-style';
    style.textContent =
      '.phab-gift-section{height:100%;overflow:auto;padding:24px 18px 96px;background:#f7f7f9;color:#330020}' +
      '.phab-gift-shell{max-width:1180px;margin:0 auto;display:flex;flex-direction:column;gap:16px}' +
      '.phab-gift-page-head{display:flex;justify-content:space-between;align-items:flex-start;gap:24px}.phab-gift-page-head h2{margin:0;font-size:25px}.phab-gift-page-head p{margin:7px 0 0;color:rgba(51,0,32,.6);font-size:13px}' +
      '.phab-gift-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(185px,100%),1fr));gap:12px}.phab-gift-metrics article{padding:16px}.phab-gift-metrics span{display:block;color:#62535f;font-size:13px}.phab-gift-metrics strong{display:block;margin-top:8px;font-size:24px;overflow-wrap:anywhere}' +
      '.phab-gift-report{padding:18px}.phab-gift-report-controls{display:flex;align-items:end;flex-wrap:wrap;gap:12px}.phab-gift-report-controls .phab-gift-field{min-width:145px}.phab-gift-report-design{margin-top:16px;max-width:320px}.phab-gift-report-design[hidden]{display:none}' +
      '.phab-gift-report-context{margin:12px 0;color:#62535f;font-size:13px;line-height:1.55}.phab-gift-report-table{overflow-x:auto}.phab-gift-report-table:focus-visible{outline:2px solid #65003f;outline-offset:3px}.phab-gift-report table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}' +
      '.phab-gift-report th,.phab-gift-report td{padding:11px 9px;border-bottom:1px solid #ece6eb;text-align:right;white-space:nowrap}.phab-gift-report th:first-child{text-align:left;white-space:normal;min-width:132px}.phab-gift-report thead{color:#62535f;background:#f7f4f6}.phab-gift-report tfoot{background:#f7f4f6;font-weight:700}' +
      '.phab-gift-toolbar{display:flex;gap:9px;flex-wrap:wrap;justify-content:flex-end}' +
      '.phab-gift-card{background:#fff;border:1px solid rgba(51,0,32,.12);border-radius:18px;box-shadow:0 10px 26px rgba(51,0,32,.06)}' +
      '.phab-gift-status{display:flex;align-items:center;gap:14px;padding:17px 18px}.phab-gift-status-icon{display:grid;width:44px;height:44px;place-items:center;border-radius:50%;background:#efffe7;font-size:21px}' +
      '.phab-gift-status-copy{min-width:0;flex:1}.phab-gift-status-copy strong,.phab-gift-status-copy span{display:block}.phab-gift-status-copy span{margin-top:4px;color:rgba(51,0,32,.55);font-size:12px}' +
      '.phab-gift-badges{display:flex;gap:7px;flex-wrap:wrap}.phab-gift-badge{padding:7px 10px;border-radius:999px;background:#f1edf0;font-size:10px;font-weight:800}.phab-gift-badge.live{color:#24572c;background:#eef8f0}' +
      '.phab-gift-manager{padding:18px}.phab-gift-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}.phab-gift-tab{border:0;border-radius:10px;padding:10px 13px;background:#f3f1f3;color:#5f5260;font-size:12px;font-weight:800;cursor:pointer}.phab-gift-tab strong{margin-left:6px}.phab-gift-tab.active{color:#fff;background:#65003f}' +
      '.phab-gift-search{position:relative;margin-bottom:14px}.phab-gift-search input{width:100%;min-height:42px;padding:9px 12px 9px 38px;border:1px solid rgba(51,0,32,.14);border-radius:10px;background:#fff;color:#330020;font:13px inherit}.phab-gift-search span{position:absolute;top:11px;left:14px;color:#8e818a}' +
      '.phab-gift-manager-grid{display:grid;grid-template-columns:330px minmax(0,1fr);gap:14px;align-items:start}.phab-gift-list{display:flex;flex-direction:column;gap:8px}' +
      '.phab-gift-row{display:grid;grid-template-columns:58px minmax(0,1fr) 26px;gap:11px;align-items:center;width:100%;padding:10px;border:1px solid rgba(51,0,32,.11);border-radius:12px;background:#fff;color:#330020;text-align:left;cursor:pointer}.phab-gift-row:hover,.phab-gift-row.active{border-color:#65003f;background:#fff8fc}.phab-gift-row img,.phab-gift-row-thumb{width:58px;height:42px;border-radius:8px;object-fit:cover;background:linear-gradient(135deg,#65003f,#ff5b5b)}.phab-gift-row-thumb{display:grid;place-items:center;color:#fff;font-size:11px;font-weight:900}.phab-gift-row-copy{min-width:0}.phab-gift-row-copy strong,.phab-gift-row-copy span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.phab-gift-row-copy span{margin-top:4px;color:rgba(51,0,32,.55);font-size:11px}.phab-gift-row-state{font-size:16px;color:#52a764}' +
      '.phab-gift-editor{padding:18px}.phab-gift-card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}.phab-gift-card h3{margin:0;font-size:16px}.phab-gift-card p{margin:5px 0 0;color:rgba(51,0,32,.58);font-size:12px;line-height:1.45}' +
      '.phab-gift-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.phab-gift-wide{grid-column:1/-1}' +
      '.phab-gift-field{display:flex;flex-direction:column;gap:6px;font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.04em}.phab-gift-field input,.phab-gift-field select{width:100%;min-height:42px;border:1px solid rgba(51,0,32,.18);border-radius:10px;padding:9px 10px;background:#fff;color:#330020;font:13px inherit;text-transform:none;letter-spacing:0}' +
      '.phab-gift-check{display:flex;gap:8px;align-items:center;font-size:12px;font-weight:700}.phab-gift-check input{margin:0}' +
      '.phab-gift-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.phab-gift-btn{border:0;border-radius:10px;padding:10px 13px;font-size:12px;font-weight:800;cursor:pointer;background:#ff5b5b;color:#fff}.phab-gift-btn.secondary{background:#fff;color:#330020;border:1px solid rgba(51,0,32,.18)}.phab-gift-btn:disabled{opacity:.45;cursor:default}' +
      '.phab-gift-note{white-space:pre-wrap;border-radius:10px;padding:10px 12px;background:#eef8f0;color:#24572c;font-size:11px}.phab-gift-note.error{background:#fff0f1;color:#9f1735}' +
      '@font-face{font-family:CertificateAmount;src:url(/api/client-script/gift-certificate-amount.woff2) format("woff2");font-weight:500;font-display:swap}' +
      '.phab-gift-certificate{position:relative;container-type:inline-size;aspect-ratio:1990/1280;border-radius:15px;overflow:hidden;background:linear-gradient(135deg,#330020,#ff5454);color:#fff;background-size:cover;background-position:center}.phab-gift-certificate-code,.phab-gift-certificate-amount{position:absolute;color:#fff;white-space:nowrap}.phab-gift-certificate-code{left:5.1%;bottom:7.1%;font-size:clamp(12px,2.2vw,22px);font-weight:500;letter-spacing:.03em;text-shadow:0 1px 4px rgba(27,19,42,.25)}.phab-gift-certificate-amount{display:grid;place-items:center;box-sizing:border-box;width:15.5%;height:7.5%;border:max(1px,0.2cqw) solid #fff;font-family:CertificateAmount,sans-serif;font-style:oblique 12deg;font-weight:500;font-variant-numeric:slashed-zero;letter-spacing:.025em;line-height:1}.phab-gift-certificate-amount[hidden]{display:none}' +
      '.phab-gift-settings{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.phab-gift-settings .phab-gift-card{padding:18px}.phab-gift-settings .phab-gift-card:last-child{grid-column:1/-1}.phab-gift-flow{display:flex;flex-wrap:wrap;gap:8px}.phab-gift-flow label{padding:8px 10px;border:1px solid rgba(51,0,32,.15);border-radius:10px;background:#faf9f7}' +
      '.phab-gift-actionbar{position:sticky;z-index:4;bottom:0;display:flex;align-items:center;gap:14px;padding:13px 16px;margin-top:0;border:1px solid rgba(51,0,32,.13);border-radius:16px;background:rgba(255,255,255,.96);box-shadow:0 -8px 24px rgba(51,0,32,.08);backdrop-filter:blur(10px)}.phab-gift-actionbar .phab-gift-note{min-width:0;flex:1}.phab-gift-actionbar .phab-gift-actions{margin:0;flex:0 0 auto}' +
      '.phab-gift-modal{position:fixed;z-index:10000;inset:0;display:grid;place-items:center;padding:20px;background:rgba(30,0,19,.48)}.phab-gift-modal-card{width:min(520px,100%);padding:18px;border-radius:18px;background:#fff;box-shadow:0 24px 80px rgba(20,0,13,.3)}' +
      '.phab-reg-filters{display:flex;gap:12px;flex-wrap:wrap;align-items:end}.phab-reg-filters label{display:grid;gap:5px;font-size:13px;font-weight:600;flex:1;min-width:145px}.phab-reg-filters label:first-child{flex:2;min-width:min(100%,230px)}' +
      '.phab-reg-filters input,.phab-reg-filters select{border:1px solid #c7bfc6;border-radius:9px;padding:9px;color:#330020;background:white;min-width:0;width:100%;font-size:14px;height:40px}' +
      '.phab-reg-order{border:1px solid #e6dfe4;border-radius:13px;margin:9px 0;font-size:14px;overflow-wrap:anywhere}.phab-reg-order summary{display:grid;grid-template-columns:1.2fr 1fr 1.4fr 1fr 16px;align-items:center;gap:12px;padding:15px;cursor:pointer;border-radius:13px}.phab-reg-order summary:after{content:"＋";font-size:18px}.phab-reg-order[open] summary:after{content:"−"}.phab-reg-order summary:hover,.phab-reg-order[open] summary{background:#f8f3f6}.phab-reg-order small{display:block;color:#655760;margin-top:5px}.phab-reg-paid{color:#12624b}' +
      '.phab-reg-body{padding:16px}.phab-reg-body dl{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(205px,100%),1fr))}.phab-reg-body dt,.phab-reg-body time{font-size:13px;color:#655760}.phab-reg-body dd{margin:5px 0 0}.phab-reg-body h3{margin:18px 0 10px}.phab-reg-body h3:first-child{margin-top:0}.phab-reg-body ol{margin:0;padding-left:22px}.phab-reg-body li{padding:5px 0}.phab-reg-body time{display:inline-block;min-width:150px}.phab-reg-docs{display:flex;gap:10px;flex-wrap:wrap}.phab-reg-docs a{padding:11px 15px;border-radius:10px;font-weight:700;color:white;background:#65003f;text-decoration:none}' +
      '@media(max-width:720px){.phab-reg-order summary{grid-template-columns:1fr 1fr 16px;padding:12px;font-size:13px}.phab-reg-order summary:after{grid-column:3;grid-row:1/3}.phab-reg-body time{display:block}.phab-reg-filters label{min-width:125px}.phab-reg-filters input,.phab-reg-filters select{font-size:16px}}' +
      '.phab-gift-journal{overflow-x:auto;margin:16px 0}.phab-gift-journal table{border-collapse:collapse;width:100%;min-width:860px;text-align:left}.phab-gift-journal th,.phab-gift-journal td{padding:12px;vertical-align:top;border-bottom:1px solid rgba(127,127,127,.23)}.phab-gift-journal small{display:block;margin-top:4px;font-weight:400}.phab-gift-journal a{text-decoration:underline}' +
      '.phab-gift-operator{display:grid;gap:12px;margin-top:16px;padding-top:14px;border-top:1px solid rgba(51,0,32,.12)}.phab-gift-operator form{display:grid;gap:10px;padding:14px;border:1px solid rgba(51,0,32,.12);border-radius:14px;background:#faf9f7}.phab-gift-operator h4{margin:0;font-size:13px}.phab-gift-operator p{margin:0;color:rgba(51,0,32,.6);font-size:12px;line-height:1.45}.phab-gift-field textarea{width:100%;border:1px solid rgba(51,0,32,.18);border-radius:10px;padding:9px 10px;background:#fff;color:#330020;font:13px inherit;text-transform:none;letter-spacing:0;resize:vertical}' +
      '.phab-gift-operator .phab-gift-field input{min-width:0}.phab-gift-operator label{font-size:14px}.phab-gift-operator button{white-space:normal;height:auto;min-height:44px}.phab-gift-operator p{font-size:14px;color:#56424b}.phab-gift-operator .error{color:#9f1735}.phab-gift-operator li{overflow-wrap:anywhere;line-height:1.55}' +
      '.phab-gift-lookup-form{display:grid;grid-template-columns:minmax(135px,170px) minmax(0,420px) auto;gap:10px;justify-content:start;align-items:end}.phab-gift-lookup-results{display:grid;gap:12px;margin-top:12px}.phab-gift-lookup-result{padding:16px;min-width:0}.phab-gift-lookup-result h3{margin-bottom:12px}.phab-gift-lookup-result dl{margin:0}.phab-gift-lookup-result dt{font-size:12px;color:#664b60}.phab-gift-lookup-result dd{margin:3px 0 0;overflow-wrap:anywhere}.phab-gift-lookup-summary{margin:12px 0 0;min-height:1.4em;font-size:13px}.phab-gift-lookup-summary.error{color:#9f1735}@media(max-width:480px){.phab-gift-lookup-form{grid-template-columns:1fr;justify-content:stretch}}' +
      '@media(max-width:920px){.phab-gift-manager-grid{grid-template-columns:1fr}.phab-gift-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}.phab-gift-settings{grid-template-columns:1fr}.phab-gift-settings .phab-gift-card:last-child{grid-column:auto}}' +
      '@media(max-width:640px){.phab-gift-section{padding:16px 10px 88px}.phab-gift-page-head{flex-direction:column}.phab-gift-toolbar{justify-content:flex-start}.phab-gift-status{display:grid;grid-template-columns:44px minmax(0,1fr);align-items:start}.phab-gift-badges{grid-column:2}.phab-gift-grid{grid-template-columns:1fr}.phab-gift-wide{grid-column:auto}.phab-gift-list{grid-template-columns:1fr}.phab-gift-actionbar{align-items:stretch;flex-direction:column;bottom:0}.phab-gift-actionbar .phab-gift-actions{width:100%}.phab-gift-actionbar .phab-gift-btn{flex:1}}';
    document.head.appendChild(style);
  }

  function mount() {
    if (mounted) return;
    var config = global.__PHAB_ADMIN_CONFIG__ || {};
    var access = previewBridge ? {} : config.giftCertificateAdmin;
    var root = document.querySelector(config.mountSelector || '#phab-admin-root');
    var tabs = root && root.querySelector('.phab-admin-tabs');
    var content = root && root.querySelector('.phab-admin-content');
    var mobileSelect = root && root.querySelector('.phab-admin-mobile-tab-select');
    if (!root || !tabs || !content || !mobileSelect) {
      global.setTimeout(mount, 50);
      return;
    }
    var marketingPanel = content.querySelector('[data-marketing-panel="gift-certificates"]');
    var marketingTab = root.querySelector('[data-marketing-tab="gift-certificates"]');
    var grouped = Boolean(marketingPanel && marketingTab);
    giftBridge = previewBridge || Boolean(grouped && access && access.bridge === true);
    if (!giftBridge && (!access || !access.read)) return;
    mounted = true;
    ensureStyles();

    var api = createApi(access.tenantKey);
    var mediaBaseUrl = giftBridge ? previewMediaBase : String(access.mediaBaseUrl || '').replace(/\/+$/, '');
    var dateFormatter = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });
    var state = {
      catalog: defaultCatalog(),
      catalogRequested: false,
      catalogId: '',
      revision: null,
      published: null,
      loaded: false,
      loading: false,
      busy: '',
      dirty: false,
      message: '',
      error: '',
      view: 'designs',
      selectedDesign: 0,
      selectedDenomination: 0,
      previewOpen: false
    };

    var tab = null;
    var option = null;
    var section = document.createElement('div');
    section.className = 'phab-admin-hidden';
    if (grouped) {
      marketingPanel.appendChild(section);
    } else {
      tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'phab-admin-tab';
      tab.textContent = 'Сертификаты';
      tabs.insertBefore(tab, tabs.children[3] || null);

      option = document.createElement('option');
      option.value = 'gift-certificates';
      option.textContent = 'Сертификаты';
      mobileSelect.insertBefore(option, mobileSelect.options[3] || null);

      content.appendChild(section);
    }

    function setSectionVisible(visible) {
      if (!visible && state.view === 'analytics') section.replaceChildren();
      if (visible && state.loaded && state.view === 'analytics' && !section.firstChild) void renderSummary();
      if (!visible && state.view === 'operator-history') section.replaceChildren();
      if (visible && state.loaded && state.view === 'operator-history' && !section.firstChild) void renderOperatorHistory([null]);
      if (!visible && state.view === 'lookup' && !section.classList.contains('phab-admin-hidden')) {
        renderLookup();
      }
      if (!visible && ['registry','issued'].includes(state.view)) section.replaceChildren();
      section.className = visible ? 'phab-gift-section' : 'phab-admin-hidden';
      if (visible && state.view === 'registry' && !section.firstChild && state.loaded) void renderRegistry();
      if (visible && state.view === 'issued' && !section.firstChild && state.loaded) void renderIssued([null]);
      if (tab) tab.classList.toggle('phab-admin-tab-active', visible);
    }

    function activate() {
      if (!grouped) {
        mobileSelect.value = 'gift-certificates';
        mobileSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setSectionVisible(true);
      void ensureLoaded();
    }

    if (grouped) {
      global.addEventListener('phab:marketing-tab', function (event) {
        var detail = event && event.detail ? event.detail : {};
        var active = Boolean(detail.active && detail.tab === 'gift-certificates');
        if (active) activate();
        else setSectionVisible(false);
      });
      global.addEventListener('phab:marketing-refresh', function (event) {
        if (event && event.detail && event.detail.tab === 'gift-certificates') void ensureLoaded();
      });
      var initialActive = Boolean(
        marketingTab &&
        marketingTab.classList.contains('is-active') &&
        marketingPanel &&
        !marketingPanel.classList.contains('phab-admin-hidden')
      );
      if (initialActive) activate();
    } else {
      tabs.addEventListener('click', function (event) {
        if (event.target !== tab) setSectionVisible(false);
      });
      mobileSelect.addEventListener('change', function () {
        var active = mobileSelect.value === 'gift-certificates';
        setSectionVisible(active);
        if (active) void ensureLoaded();
      });
      tab.addEventListener('click', activate);
    }

    function validationIssues() {
      var catalog = state.catalog;
      var issues = [];
      if (!String(catalog.title || '').trim()) issues.push('Укажите заголовок витрины.');
      REQUIRED_STEPS.forEach(function (step) {
        if (catalog.flowSteps.indexOf(step) < 0) issues.push('Обязательный шаг: ' + step + '.');
      });
      if (!catalog.designs.some(function (item) { return item.active; })) {
        issues.push('Нужен хотя бы один активный дизайн.');
      }
      catalog.designs.forEach(function (item, index) {
        if (!/^[a-z][a-z0-9-]{1,62}$/.test(item.key)) issues.push('Проверьте ключ дизайна ' + (index + 1) + '.');
        if (!String(item.title || '').trim()) issues.push('Укажите название дизайна ' + (index + 1) + '.');
        if (!String(item.imageUrl || '').trim()) issues.push('Загрузите изображение дизайна ' + (index + 1) + '.');
        if (!String(item.alt || '').trim()) issues.push('Укажите alt-текст дизайна ' + (index + 1) + '.');
        if (['codeXPercent', 'codeYPercent', 'amountXPercent', 'amountYPercent'].some(function (field) {
          return !Number.isFinite(item[field]) || item[field] < 0 || item[field] > 100;
        })) issues.push('Координаты дизайна ' + (index + 1) + ' должны быть от 0 до 100%.');
      });
      if (previewBridge && catalog.designs.some(function (item) {return item.active && (item.codeXPercent > 85 || item.codeYPercent > 93);})) issues.push('Код должен находиться в пределах 85% по горизонтали и 93% по вертикали.');
      if (previewBridge && catalog.designs.some(function (item) {return item.active && !/^\/public\/api\/v1\/local-padel\/gift-certificate-media\/[a-f0-9-]{36}$/.test(item.imageUrl);})) issues.push('Загрузите изображения активных дизайнов в ЦУП.');
      if (!catalog.denominations.some(function (item) { return item.active; })) {
        issues.push('Нужен хотя бы один активный номинал.');
      }
      catalog.denominations.forEach(function (item, index) {
        if (!Number.isInteger(item.amountMinor) || item.amountMinor < (previewBridge ? 1000 : 10000) || item.amountMinor > 100000000) {
          issues.push('Номинал ' + (index + 1) + (previewBridge ? ' должен быть от 10 до 1 000 000 ₽. Укажите не более двух знаков после запятой.' : ' вне допустимого диапазона.'));
        }
      });
      if (!Number.isInteger(catalog.policy.validityDays) || catalog.policy.validityDays < 1) {
        issues.push('Проверьте срок действия.');
      }
      if (catalog.policy.validityStart === 'ACTIVATION' && !catalog.policy.activationDeadlineDays) {
        issues.push('Укажите срок активации.');
      }
      return issues;
    }

    function markDirty() {
      state.dirty = true;
      state.message = '';
      state.error = '';
      updateActionState();
    }

    function updateActionState() {
      var issues = validationIssues();
      var save = section.querySelector('[data-gift-save]');
      var publish = section.querySelector('[data-gift-publish]');
      var status = section.querySelector('[data-gift-validation]');
      if (save) save.disabled = !access.manage || Boolean(state.busy) || issues.length > 0;
      if (publish) {
        publish.disabled = !access.publish || Boolean(state.busy) || !state.catalogId || state.revision === null || state.dirty || issues.length > 0;
      }
      if (status) {
        status.textContent = state.error || state.message || (issues.length ? issues.join('\n') : 'Настройки каталога готовы.');
        status.className = 'phab-gift-note' + (state.error || issues.length ? ' error' : '');
      }
      var draftBadge = section.querySelector('[data-gift-draft-badge]');
      if (draftBadge) draftBadge.textContent = state.dirty ? 'Есть изменения' : 'Черновик сохранён';
    }

    function audienceLabel(value) {
      if (value === 'FOR_HER') return 'Для неё';
      if (value === 'FOR_HIM') return 'Для него';
      return 'Универсальный';
    }

    function mediaUrl(value) {
      var source = String(value || '');
      return source.charAt(0) === '/' ? mediaBaseUrl + source : source;
    }

    function designRowHtml(item, index) {
      var media = item.imageUrl
        ? '<img src="' + escapeHtml(mediaUrl(item.imageUrl)) + '" alt="">'
        : '<span class="phab-gift-row-thumb">Дизайн</span>';
      return '<button class="phab-gift-row' + (state.selectedDesign === index ? ' active' : '') + '" type="button" data-gift-select-design="' + index + '" data-gift-search-text="' + escapeHtml(String(item.title || '') + ' ' + String(item.key || '') + ' ' + audienceLabel(item.audience)) + '">' +
        media + '<span class="phab-gift-row-copy"><strong>' + escapeHtml(item.title || 'Без названия') + '</strong><span>' + escapeHtml(audienceLabel(item.audience)) + ' · порядок ' + Number(item.sortOrder || 0) + '</span></span>' +
        '<span class="phab-gift-row-state">' + (item.active ? '●' : '○') + '</span></button>';
    }

    function denominationRowHtml(item, index) {
      var amount = new Intl.NumberFormat('ru-RU').format(Number(item.amountMinor || 0) / 100) + ' ₽';
      return '<button class="phab-gift-row' + (state.selectedDenomination === index ? ' active' : '') + '" type="button" data-gift-select-denomination="' + index + '" data-gift-search-text="' + escapeHtml(amount) + '">' +
        '<span class="phab-gift-row-thumb">' + escapeHtml(amount) + '</span><span class="phab-gift-row-copy"><strong>' + escapeHtml(amount) + '</strong><span>RUB · порядок ' + Number(item.sortOrder || 0) + '</span></span>' +
        '<span class="phab-gift-row-state">' + (item.active ? '●' : '○') + '</span></button>';
    }

    function designHtml(item, index) {
      if (!item) return '<article class="phab-gift-editor phab-gift-card"><h3>Нет дизайнов</h3><p>Добавьте первый дизайн сертификата.</p></article>';
      var denomination = state.catalog.denominations.find(function (value) { return value.active; }) || state.catalog.denominations[0];
      var amount = artworkAmount(denomination);
      var artworkStyle = item.imageUrl ? ' style="background-image:url(&quot;' + escapeHtml(mediaUrl(item.imageUrl)) + '&quot;)"' : '';
      return '<article class="phab-gift-editor phab-gift-card" data-gift-design="' + index + '">' +
        '<div class="phab-gift-card-head"><div><h3>Редактор дизайна</h3><p>Сохраните изменения в черновик каталога.</p></div></div>' +
        '<div class="phab-gift-grid">' +
        '<label class="phab-gift-field">Ключ в ссылке<input value="' + escapeHtml(item.key) + '" data-design-field="key"></label>' +
        '<label class="phab-gift-field">Для кого<select data-design-field="audience">' +
        ['UNIVERSAL', 'FOR_HER', 'FOR_HIM'].map(function (value) {
          var label = value === 'FOR_HER' ? 'Для неё' : value === 'FOR_HIM' ? 'Для него' : 'Универсальный';
          return '<option value="' + value + '"' + (item.audience === value ? ' selected' : '') + '>' + label + '</option>';
        }).join('') + '</select></label>' +
        '<label class="phab-gift-field">Название<input value="' + escapeHtml(item.title) + '" data-design-field="title"></label>' +
        '<label class="phab-gift-field">Порядок<input type="number" min="0" max="999" value="' + Number(item.sortOrder || 0) + '" data-design-field="sortOrder"></label>' +
        '<label class="phab-gift-field phab-gift-wide">Изображение<input value="' + escapeHtml(item.imageUrl) + '" readonly data-design-field="imageUrl"></label>' +
        '<label class="phab-gift-field phab-gift-wide">JPEG, PNG или WebP<input type="file" accept="image/jpeg,image/png,image/webp" data-gift-upload="' + index + '"></label>' +
        '<label class="phab-gift-field phab-gift-wide">Alt-текст<input value="' + escapeHtml(item.alt) + '" data-design-field="alt"></label>' +
        '<label class="phab-gift-field">Код · X, %<input type="number" min="0" max="100" step="0.1" value="' + Number(item.codeXPercent) + '" data-design-field="codeXPercent"></label>' +
        '<label class="phab-gift-field">Код · Y, %<input type="number" min="0" max="100" step="0.1" value="' + Number(item.codeYPercent) + '" data-design-field="codeYPercent"></label>' +
        '<label class="phab-gift-field">Номинал · X, %<input type="number" min="0" max="100" step="0.1" value="' + Number(item.amountXPercent) + '" data-design-field="amountXPercent"></label>' +
        '<label class="phab-gift-field">Номинал · Y, %<input type="number" min="0" max="100" step="0.1" value="' + Number(item.amountYPercent) + '" data-design-field="amountYPercent"></label>' +
        '</div><div style="margin-top:16px"><div class="phab-gift-card-head"><div><h3>Положение на фоне</h3><p>Координаты отсчитываются от левого верхнего угла.</p></div></div><div class="phab-gift-certificate"' + artworkStyle + '><span class="phab-gift-certificate-code" data-gift-overlay="code" style="left:' + Number(item.codeXPercent) + '%;top:' + Number(item.codeYPercent) + '%;bottom:auto">FM15-NI*KZ4</span><span class="phab-gift-certificate-amount" data-gift-overlay="amount" style="' + artworkAmountStyle(item, amount) + '">' + escapeHtml(amount) + '</span></div></div><div class="phab-gift-actions">' +
        '<label class="phab-gift-check"><input type="checkbox" data-design-field="active"' + (item.active ? ' checked' : '') + '>Активен</label>' +
        '<button class="phab-gift-btn secondary" type="button" data-gift-remove-design="' + index + '">Удалить</button>' +
        '</div></article>';
    }

    function denominationHtml(item, index) {
      if (!item) return '<article class="phab-gift-editor phab-gift-card"><h3>Нет номиналов</h3><p>Добавьте первый доступный номинал.</p></article>';
      return '<article class="phab-gift-editor phab-gift-card" data-gift-denomination="' + index + '">' +
        '<div class="phab-gift-card-head"><div><h3>Редактор номинала</h3><p>Сумма повторно проверяется сервером при оформлении заказа.</p></div></div><div class="phab-gift-grid">' +
        '<label class="phab-gift-field">Номинал, ₽<input type="number" min="' + (previewBridge ? 10 : 100) + '" step="0.01" max="1000000" value="' + Number(item.amountMinor || 0) / 100 + '" data-denomination-field="amount"></label>' +
        '<label class="phab-gift-field">Порядок<input type="number" min="0" max="999" value="' + Number(item.sortOrder || 0) + '" data-denomination-field="sortOrder"></label>' +
        '</div><div class="phab-gift-actions"><label class="phab-gift-check"><input type="checkbox" data-denomination-field="active"' + (item.active ? ' checked' : '') + '>Активен</label>' +
        '<button class="phab-gift-btn secondary" type="button" data-gift-remove-denomination="' + index + '">Удалить</button></div></article>';
    }

    function recordField(label, value) {
      return '<div><dt>' + label + '</dt><dd>' + escapeHtml(value || '—') + '</dd></div>';
    }

    function contactFields(row) {
      var delivery = { SENT:'Отправлено', UNKNOWN:'Отправка не подтверждена', PENDING:'Ожидает отправки' };
      return recordField('Покупатель', row.buyer) + recordField('Получатель', row.recipient) +
        recordField('Телефон покупателя', row.buyerPhone) +
        row.targets.map(function (target) { return recordField((target.address === row.targets[0].address ? 'Покупатель' : 'Получатель') + ' · ' + delivery[target.status], target.address); }).join('') +
        recordField('Телефон активации', row.phone) + recordField('Активировал · ID сотрудника', row.actor) +
        recordField('Дата активации, МСК', journalDate(row.activated)) +
        recordField('Действует до, МСК', journalDate(row.validUntil));
    }

    function paymentFields(alfa) {
      var id = recordField('ID платежа · Альфа-Банк', alfa ? alfa.id : 'Нет данных');
      if (!alfa || !alfa.declined) return id;
      return id + recordField('Код отказа · Альфа-Банк', alfa.code === null ? 'Недоступен' : alfa.code) +
        recordField('Причина отказа', alfa.reason);
    }

    function attachDetails(container) {
      container.querySelectorAll('[data-record]').forEach(function (panel) {
        var card = panel.closest('details');
        card.ontoggle = async function () {
          var body = document.createElement('div');
          panel.replaceChildren(body);
          if (!card.open) return;
          body.textContent = 'Загружаем данные заказа…';
          try {
            var result = await api.records('detail', {order:panel.dataset.record});
            if (!body.isConnected) return;
            var row = result.items[0];
            if (!row || row.order !== panel.dataset.record) throw new Error();
            body.innerHTML = '<dl>' + paymentFields(row.alfa) + (panel.closest('[data-issued]') ? '' : contactFields(row)) + recordField('Код сертификата', row.code) + '</dl>' +
              (row.copy ? '<button type="button" class="phab-gift-btn secondary">Скачать отправленный PDF</button>' :
                '<p>' + (row.blocked ? 'Выдача заблокирована.' : 'Нет подтверждённой копии для скачивания.') + '</p>');
            if (row.copy) body.querySelector('button').onclick = function () {
              var pdf = Uint8Array.from(atob(row.copy), function (c) { return c.charCodeAt(0); });
              var url = URL.createObjectURL(new Blob([pdf], {type:'application/pdf'}));
              var link = document.createElement('a');
              link.href = url;
              link.download = 'PadlHub.pdf';
              link.click();
              global.setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
            };
          } catch (error) {
            body.textContent = 'Не удалось получить данные. Проверьте права и откройте карточку заново.';
          }
        };
      });
    }

    async function renderIssued(cursors) {
      if (!access.salesRead || !access.salesCopy || section.classList.contains('phab-admin-hidden')) return;
      section.innerHTML = '<div class="phab-gift-shell"><header class="phab-gift-page-head"><div>' +
        '<h2>Выпущенные сертификаты</h2><p>Продажи PadlHub · время московское</p></div>' +
        '<button type="button" class="phab-gift-btn secondary" data-refresh>Обновить</button></header>' +
        '<section class="phab-gift-card phab-gift-manager">' + renderTabs() +
        '<div data-issued role="status">Загружаем сертификаты…</div></section></div>';
      bindViewButtons();
      section.querySelector('[data-refresh]').onclick = function () { void renderIssued([null]); };
      var list = section.querySelector('[data-issued]');
      var before = cursors[cursors.length - 1];
      try {
        var page = await api.records('issued', before ? {before:before} : {});
        if (!list.isConnected) return;
        list.innerHTML = (page.items.length ? page.items.map(function (row) {
          var status = row.blocked ? 'Выдача заблокирована' : row.activated ? 'Активирован' :
            row.reserved ? 'В резерве' : Date.parse(row.validUntil) <= Date.now() ? 'Срок истёк' : 'Не активирован';
          return '<article class="phab-reg-order phab-reg-body"><h3>' + escapeHtml(journalAmountFormat.format(row.amount / 100)) +
            ' · ' + status + '</h3><dl>' + recordField('Сертификат', row.certificate) +
            recordField('Дата продажи', journalDate(row.paid)) + recordField('Дата выпуска', journalDate(row.issued)) +
            contactFields(row) + '</dl><details><summary>Заказ …' + escapeHtml(row.order.slice(-8)) +
            ' · код и копия</summary><div data-record="' + escapeHtml(row.order) + '"></div></details></article>';
        }).join('') : '<p>Выпущенных сертификатов пока нет.</p>') +
          '<div class="phab-gift-actions"><button class="phab-gift-btn secondary" data-prev>Назад</button>' +
          '<span>Страница ' + cursors.length + '</span><button class="phab-gift-btn secondary" data-next>Далее</button></div>';
        attachDetails(list);
        var prev = list.querySelector('[data-prev]');
        var next = list.querySelector('[data-next]');
        prev.disabled = cursors.length < 2;
        next.disabled = !page.next;
        prev.onclick = function () { void renderIssued(cursors.slice(0,-1)); };
        next.onclick = function () { void renderIssued(cursors.concat(page.next)); };
      } catch (error) {
        list.textContent = 'Не удалось загрузить сертификаты. Проверьте права и нажмите «Обновить».';
      }
    }

    function registryCard(row) {
      function money(value) { return journalAmountFormat.format(value / 100); }
      function field(title, value) {
        return '<div><dt>' + title + '</dt><dd>' + escapeHtml(value || 'Нет данных') + '</dd></div>';
      }
      var certificate = row.issued ? 'Выпущен' : 'Нет выпуска';
      if (row.activations && row.activations.length) certificate = 'Активирован';
      if (row.reserved) certificate += ' · номинал в резерве';
      if (row.refund || row.held || row.blocked) certificate += ' · выдача заблокирована';
      var receipt = row.verified ? 'Чек подтверждён' : row.confirmed ? 'Чек ожидается' : 'Нет подтверждения чека';
      if (row.receiptStatus === 'UNKNOWN') receipt = 'Статус чека уточняется';
      var events = [{ at: row.created, label: 'Заказ создан' }];
      row.events.forEach(function (event) {
        events.push({ at: event.at, label: event.label + (event.refund ? ' · всего ' + money(event.refund) : '') });
      });
      function missing(reason) {
        return !row.events.some(function (event) { return event.reason === reason; });
      }
      if (row.queued && missing('RECEIPT_QUEUED')) events.push({ at: row.queued, label: 'Чек поставлен в очередь' });
      if (row.verified && missing('DOCUMENT_VERIFIED')) events.push({ at: row.verified, label: 'Чек прихода подтверждён · CloudKassir' });
      if (row.issued && missing('CERTIFICATE_ISSUED')) events.push({ at: row.issued, label: 'Сертификат выпущен' });
      if (row.held && missing('REFUND_HOLD_CHANGED')) events.push({ at: row.held, label: 'Выдача приостановлена для сверки возврата' });
      (row.activations || []).forEach(function (at) { events.push({ at: at, label: 'Активация' }); });
      var path = previewAdminRoot + '/registry/' + encodeURIComponent(row.order) + '/';
      var links = (access.salesCopy && row.canReceipt ? '<a href="' + path +
        'receipt" target="_blank" rel="noopener noreferrer">Открыть чек ↗</a>' : '') +
        (access.salesCopy && row.canPdf ? '<a href="' + path + 'certificate.pdf" download>Скачать PDF</a>' : '');
      return '<details class="phab-reg-order"><summary><span><b>Продажа …' + escapeHtml(row.order.slice(-8)) +
        '</b><small>' + escapeHtml(journalDate(row.created)) + '</small></span><span><b>' + money(row.amount) +
        '</b><small>Номинал ' + money(row.nominal) + '</small></span><span><b class="' +
        (row.confirmed && !row.refund ? 'phab-reg-paid' : '') + '">' + escapeHtml(row.paymentLabel) + '</b><small>' +
        receipt + '</small></span><span>' + certificate + '</span></summary>' +
        '<div class="phab-reg-body"><h3>Карточка заказа</h3>' +
        (links ? '<div class="phab-reg-docs">' + links + '</div>' : '') +
        (row.source === 'GIFT04' ? (access.salesCopy && access.localService ? '<div role="status" data-record="' + escapeHtml(row.order) + '"></div>' : '<p>Для просмотра платежа, контактов и копии нужны права.</p>') : row.issued && (!row.canPdf || !row.canReceipt) ? '<p>Часть документов недоступна. Для просмотра нужны права и привязка оператора. При возврате выдача PDF заблокирована.</p>' : '') +
        '<dl>' +
        (row.source === 'GIFT04' ? '' : field('Покупатель', row.buyer) + field('Получатель', row.recipient)) +
        field('Сумма покупки', money(row.amount)) + field('Номинал', money(row.nominal)) +
        field('Заказ', row.order) +
        (row.source === 'GIFT04' ? '' : field('Попытка', row.attempt) + field('ID платежа · Альфа-Банк', row.payment)) +
        field('Оплата подтверждена, МСК', journalDate(row.confirmed) || 'Нет подтверждения') +
        field('Чек прихода · CloudKassir', receipt) + field('ID сертификата', row.certificate) +
        field('Возвращено', money(row.refund)) + field('Активации', row.activations === null ?
          'Источник не подключён' : String(row.activations.length)) + '</dl>' +
        '<h3>История операций · МСК</h3>' + (row.moreEvents ? '<p>Последние 20 событий и основные этапы</p>' : '') + '<ol>' +
        events.sort(function (a,b) { return Date.parse(a.at) - Date.parse(b.at); }).map(function (event) {
          return '<li><time>' + escapeHtml(eventTime.format(new Date(event.at))) + '</time>' + escapeHtml(event.label) + '</li>';
        }).join('') + '</ol></div></details>';
    }

    var eventTime = new Intl.DateTimeFormat('ru-RU', {
      dateStyle: 'short', timeStyle: 'medium', timeZone: 'Europe/Moscow'
    });

    async function renderRegistry() {
      if (!access.salesRead || section.classList.contains('phab-admin-hidden')) {
        section.replaceChildren();
        return;
      }
      section.innerHTML = '<div class="phab-gift-shell"><header class="phab-gift-page-head"><div>' +
        '<h2 tabindex="-1">Реестр сертификатов</h2><p>Продажи · Альфа-Банк · МСК</p></div><div class="phab-gift-toolbar"><a class="phab-gift-btn" href="/giftcard/" target="_blank" rel="noopener noreferrer">Открыть витрину ↗</a>' +
        '<button type="button" class="phab-gift-btn secondary" data-reg-refresh>Обновить</button></div></header>' +
        '<section class="phab-gift-card phab-gift-manager">' + renderTabs() +
        '<div data-reg-content><p role="status">Загружаем заказы…</p></div></section></div>';
      bindViewButtons();
      section.querySelector('h2').focus({ preventScroll: true });
      section.querySelector('[data-reg-refresh]').onclick = renderRegistry;
      var content = section.querySelector('[data-reg-content]');
      try {
        var data = await api.getRegistry();
        if (!content.isConnected) return;
        if (!['GIFT04','gift106+GIFT04'].includes(data.source) || !Array.isArray(data.items)) throw new Error('Не удалось проверить источник данных.');
        data.items = data.items.filter(function (row) { return row.source === 'GIFT04' && Number.isSafeInteger(row.amount) && row.amount >= 1000; });
        content.innerHTML = '<form class="phab-reg-filters" autocomplete="off"><label>Поиск<input type="search" name="query" placeholder="Заказ, платёж, имя, сумма"></label>' +
          '<label>Статус<select name="status"><option value="">Все заказы</option><option value="paid">Оплачено</option>' +
          '<option value="declined">Отказ банка</option><option value="pending">Ожидают оплаты</option>' +
          '<option value="cancelled">Отмена</option><option value="receipt">Есть чек</option><option value="issued">Выпущены</option>' +
          '<option value="refund">Возвраты</option><option value="hold">Выдача приостановлена</option>' +
          '<option value="activated">Активированы</option></select></label>' +
          '<label>С даты<input name="from" type="date"></label><label>По дату<input name="through" type="date"></label>' +
          '<button class="phab-gift-btn secondary" type="reset">Сбросить</button></form>' +
          '<div role="status" class="phab-gift-report-context"></div><p data-sales-total hidden></p><div data-orders></div>';
        var form = content.querySelector('form');
        if (!data.items.some(function (row) { return Array.isArray(row.activations); })) {
          var activated = form.querySelector('[value=activated]');
          activated.disabled = true;
          activated.textContent = 'Активации недоступны';
        }
        function filter() {
          var fields = form.elements;
          var query = fields.query.value.trim().toLowerCase();
          var from = fields.from.value;
          var through = fields.through.value;
          var rows = data.items.filter(function (row) {
            var day = dateFormatter.format(new Date(row.created));
            if ((from && day < from) || (through && day > through)) return false;
            var values = [row.order, row.attempt, row.payment, row.certificate, row.buyer, row.recipient,
              row.amount / 100, row.nominal / 100, row.paymentLabel];
            if (query && !values.join(' ').toLowerCase().includes(query)) return false;
            switch (fields.status.value) {
              case 'paid': return row.confirmed && !row.refund;
              case 'declined': return row.state === 'DECLINE_OBSERVED';
              case 'cancelled': return row.state === 'CANCEL_OBSERVED';
              case 'pending': return !row.state || ['REGISTERING','REGISTERED','UNKNOWN'].includes(row.state);
              case 'receipt': return row.verified;
              case 'issued': return row.issued;
              case 'refund': return row.refund > 0;
              case 'hold': return row.held || row.blocked;
              case 'activated': return row.activations && row.activations.length;
              default: return true;
            }
          });
          content.querySelector('[role=status]').textContent = (from && through && from > through ?
            'Проверьте диапазон дат' : !data.items.length ? 'Заказов пока нет' : !rows.length ? 'Совпадений нет' :
              'Показано ' + rows.length + ' из ' + data.items.length) + ' · Обновлено ' + journalDate(data.checked) + (data.more ? ' · Для продаж показаны 100 недавно изменённых заказов' : '');
          var total = content.querySelector('[data-sales-total]');
          if (access.analytics && total) {
            var paid = rows.filter(function (row) { return row.confirmed && !row.refund; });
            total.hidden = !rows.length;
            total.textContent = 'В выборке оплачено ' + paid.length + ' на ' +
              journalAmountFormat.format(paid.reduce(function (sum, row) { return sum + row.amount; }, 0) / 100) +
              ' · Возвраты ' + journalAmountFormat.format(rows.reduce(function (sum, row) { return sum + row.refund; }, 0) / 100);
          }
          content.querySelector('[data-orders]').innerHTML = rows.map(registryCard).join('');
          attachDetails(content);
        }
        form.onsubmit = function (event) { event.preventDefault(); };
        form.oninput = filter;
        form.onreset = function () { setTimeout(filter, 0); };
        filter();
      } catch (error) {
        if (content.isConnected) content.innerHTML = '<p role="alert">' +
          escapeHtml(error.status === 401 || error.status === 403 ? error.message :
            'Не удалось загрузить рабочий реестр. Проверьте доступ и обновите данные.') + '</p>';
      }
    }

    var analyticsPeriod = {
      from: dateFormatter.format(new Date(Date.now() - 29 * 86400000)),
      through: dateFormatter.format(new Date())
    };

    function renderSummary() {
      section.innerHTML = '<div class="phab-gift-shell"><header class="phab-gift-page-head"><div>' +
        '<h2>Аналитика сертификатов</h2><p>Публичная витрина PadlHub · время московское</p></div></header>' +
        '<section class="phab-gift-card phab-gift-report">' + renderTabs() +
        '<form class="phab-gift-report-controls">' +
        '<label class="phab-gift-field">С<input type="date" name="from" required value="' + analyticsPeriod.from + '"></label>' +
        '<label class="phab-gift-field">По<input type="date" name="through" required value="' + analyticsPeriod.through + '"></label>' +
        '<button class="phab-gift-btn" type="submit">Показать</button>' +
        '<button class="phab-gift-btn secondary" type="button" data-today>Сегодня</button></form>' +
        '<label class="phab-gift-field phab-gift-report-design" hidden>Дизайн<select data-design-filter></select></label>' +
        '<p class="phab-gift-report-context" role="status"></p><div data-summary></div></section></div>';
      bindViewButtons();
      var form = section.querySelector('.phab-gift-report-controls');
      var status = section.querySelector('[role=status]');
      var result = section.querySelector('[data-summary]');
      var filter = section.querySelector('[data-design-filter]');
      function resetReport() {
        filter.parentElement.hidden = true;
        filter.onchange = null;
        result.replaceChildren();
      }
      var revision = 0;
      var percent = new Intl.NumberFormat('ru-RU', { style:'percent', maximumFractionDigits:1 });
      function conversion(row) {
        return row.openings ? percent.format(row.convertedOpenings / row.openings) : '—';
      }
      function field(label, value) {
        return '<article class="phab-gift-card"><span>' + label + '</span><strong>' + escapeHtml(value) + '</strong></article>';
      }
      async function load() {
        var request = ++revision;
        var from = form.elements.from.value;
        var through = form.elements.through.value;
        resetReport();
        if (!from || !through || from > through || Date.parse(through) - Date.parse(from) >= 366 * 86400000) {
          status.textContent = 'Проверьте даты. Можно выбрать период до 366 дней.';
          return;
        }
        analyticsPeriod = {from:from,through:through};
        status.textContent = 'Загружаем данные…';
        try {
          var report = await api.getSummary(from, through);
          if (!result.isConnected || revision !== request) return;
          var first = report.firstOpening && dateFormatter.format(new Date(report.firstOpening));
          var tracked = first && through >= first;
          status.textContent = (first ? 'Открытия учитываются с ' + journalDate(report.firstOpening) + '. ' :
            'Данных об открытиях пока нет. ') + 'Обновлено ' + journalDate(report.checked) + '.';
          function openings(row) {
            return tracked && row.designKey !== '_legacy' ? row.openings : '—';
          }
          function cells(row, title) {
            return '<tr><th scope="row">' + escapeHtml(title) + '</th><td>' + openings(row) +
              '</td><td>' + row.purchases + '</td><td>' + conversion(row) + '</td><td>' +
              journalAmountFormat.format(row.revenueMinor / 100) + '</td></tr>';
          }
          function designTitle(row) {
            var duplicate = report.rows.some(function (other) { return row !== other && row.title === other.title; });
            return duplicate ? row.title + ' (' + row.designKey + ')' : row.title;
          }
          function showMetrics() {
            var selected = report.rows.find(function (row) { return row.designKey === filter.value; });
            var rows = selected ? [selected] : report.rows;
            var totals = selected || report;
            result.innerHTML = '<div class="phab-gift-metrics">' +
              field('Открытия формы', openings(totals)) + field('Покупки', totals.purchases) +
              field('Конверсия', conversion(totals)) + field('Сумма покупок', journalAmountFormat.format(totals.revenueMinor / 100)) +
              '</div><p class="phab-gift-report-context">Заказов создано ' + totals.orders + ' · Выпущено ' + totals.issued +
              ' · Возвраты по покупкам периода ' + journalAmountFormat.format(totals.refunds / 100) + '</p>' +
              (rows.length ? '<div class="phab-gift-report-table" role="region" aria-label="По дизайнам" tabindex="0">' +
                '<table aria-label="Показатели по дизайнам"><thead><tr><th scope="col">Дизайн</th><th scope="col">Открытия</th>' +
                '<th scope="col">Покупки</th><th scope="col">Конверсия</th><th scope="col">Сумма</th></tr></thead><tbody>' +
                rows.map(function (row) { return cells(row,designTitle(row)); }).join('') +
                '</tbody><tfoot>' + cells(totals,'Итого') + '</tfoot></table></div>' :
                '<p>За выбранный период данных нет.</p>') +
              '<p class="phab-gift-report-context">Покупки считаются по дате оплаты без возвратов. Конверсия показывает, какая доля открытий привела к покупке в выбранном периоде. Обе даты включены.</p>';
          }
          var previous = filter.value;
          filter.replaceChildren(new Option('Все дизайны', ''));
          report.rows.forEach(function (row) { filter.add(new Option(designTitle(row), row.designKey)); });
          if (report.rows.some(function (row) { return row.designKey === previous; })) filter.value = previous;
          filter.parentElement.hidden = !report.rows.length;
          filter.onchange = showMetrics;
          showMetrics();
        } catch (_) {
          if (result.isConnected && revision === request) status.textContent = 'Не удалось получить данные. Повторите запрос.';
        }
      }
      form.onsubmit = function (event) { event.preventDefault(); void load(); };
      form.oninput = function () { revision++; resetReport(); status.textContent = 'Нажмите «Показать» для обновления.'; };
      form.querySelector('[data-today]').onclick = function () {
        form.elements.from.value = form.elements.through.value = dateFormatter.format(new Date());
        void load();
      };
      void load();
    }

    function availableViews() {
      var views = [];
      if (access.read) views.push(
        ['designs', 'Дизайны', state.catalog.designs.length],
        ['denominations', 'Номиналы', state.catalog.denominations.length],
        ['settings', 'Настройки']
      );
      if (giftBridge && access.analytics && access.localService) views.push(['analytics', 'Аналитика']);
      if (giftBridge && access.check) views.push(['lookup', 'Проверка сертификата']);
      if (giftBridge && access.salesRead) views.push(['registry', 'Реестр продаж']);
      if (giftBridge && access.salesRead && access.salesCopy && access.localService) views.push(['issued', 'Выпущенные сертификаты']);
      if (giftBridge && access.salesRead) views.push(['operator-history', 'Реестр обслуживания']);
      return views;
    }

    function renderTabs() {
      return '<div class="phab-gift-tabs" role="group" aria-label="Разделы сертификатов">' +
        availableViews().map(function (item) {
          var active = state.view === item[0];
          return '<button class="phab-gift-tab' + (active ? ' active' : '') + '" type="button" aria-pressed="' + active +
            '" data-gift-view="' + item[0] + '">' + item[1] +
            (item.length === 3 && (!previewBridge || !access.salesRead || state.catalogRequested) ? ' <strong>' + item[2] + '</strong>' : '') + '</button>';
        }).join('') + '</div>';
    }

    function operatorPanelHtml(item) {
      if (item.source !== 'GIFT04') return '';
      var labels = { BIND_PHONE: 'Привязка телефона', RESERVE: 'Резерв', ACTIVATE: 'Активация' };
      var history = (item.operatorActions || []).map(function (action) {
        return '<li>' + escapeHtml([journalDate(action.occurredAt), labels[action.kind],
          action.result === 'SUCCESS' ? 'Успешно' : 'Отказ', action.actorRef].join(' · ')) + '</li>';
      }).join('');
      var panel = history ? '<h4>История обслуживания</h4><ol>' + history + '</ol>' : '';
      if (item.serviceMessage) panel += '<p role="alert">' + escapeHtml(item.serviceMessage) + '</p>';
      var step = item.serviceStep;
      if (access.localService && access.activate === true && item.paymentStatus === 'PAID' && item.issuedAt &&
          item.activationStatus === 'NOT_ACTIVATED' && item.refundStatus === 'NONE' &&
          item.source === 'GIFT04' && item.amountMinor >= 1000 && item.currency === 'RUB' && item.certificateNumber &&
          ['bind-phone', 'reserve'].includes(step)) {
        panel += '<form class="phab-gift-operation" data-gift-operation="activate-local" method="post" autocomplete="off">' +
          '<h4>Активация сертификата</h4><p>Сверьте номер с клиентом. После активации повторно использовать код нельзя. Баланс клиента не изменится.</p>' +
          '<label class="phab-gift-field">Телефон клиента<input type="tel" name="phone" required maxlength="24" autocomplete="off" placeholder="+7 (___) ___-__-__"></label>' +
          '<p class="phab-gift-lookup-summary error" role="alert"></p>' +
          '<div class="phab-gift-actions"><button class="phab-gift-btn" type="submit">Активировать</button></div></form>';
      } else if (['busy','resume','activate'].includes(step)) {
        panel += '<p>Номинал уже в резерве. Проверьте историю обслуживания.</p>';
      }
      return panel ? '<section class="phab-gift-operator">' + panel + '</section>' : '';
    }

    function lookupResultHtml(item, readOnly) {
      var labels = {
        NOT_ACTIVATED: 'Не активирован',
        ACTIVATED: 'Активирован',
        EXPIRED: 'Срок истёк',
        VOIDED: 'Аннулирован',
        LEGACY_MARK_RECORDED: 'Есть отметка в реестре',
        LEGACY_MARK_MISSING: 'В реестре нет отметки об активации'
      };
      var dateFormat = new Intl.DateTimeFormat('ru-RU', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Europe/Moscow'
      });
      var validity = item.validUntil
        ? 'До ' + dateFormat.format(new Date(item.validUntil)) + ' МСК'
        : item.validityDays
          ? new Intl.NumberFormat('ru-RU', { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(item.validityDays) + ' с активации'
          : 'Срок не найден в реестре';
      var fields = [
        ['Оплата', item.paymentStatus === 'PAID' ? 'Подтверждена' : 'Не подтверждена'],
        ['Привязка телефона', item.bindingStatus === 'BOUND' ? 'Привязан' : item.bindingStatus === 'UNBOUND' ? 'Не привязан' : 'Нет данных'],
        ['Возврат', ({ NONE:'Нет', HOLD:'На проверке', PARTIAL:'Частичный', REFUNDED:'Выполнен' })[item.refundStatus] || 'Нет данных'],
        ['Статус активации', labels[item.status] || 'Неизвестен']
      ];
      if (item.validUntil || item.validityDays) fields.push(['Срок действия', validity]);
      if (item.activationDeadlineAt && !item.validUntil) {
        fields.push(['Крайний срок активации', dateFormat.format(new Date(item.activationDeadlineAt)) + ' МСК']);
      }
      var amount = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', minimumFractionDigits: 0 }).format(item.amountMinor / 100);
      return '<article class="phab-gift-card phab-gift-lookup-result"><h3>' + escapeHtml(amount) +
        ' · ' + escapeHtml(item.certificateNumber || 'Сумма сделки в Bitrix') + '</h3><dl class="phab-gift-grid">' + fields.map(function (field) {
          return '<div><dt>' + escapeHtml(field[0]) + '</dt><dd>' + escapeHtml(field[1]) + '</dd></div>';
        }).join('') + '</dl>' + (readOnly ? '' : operatorPanelHtml(item)) + '</article>';
    }

    function renderLookup() {
      section.innerHTML = '<div class="phab-gift-shell"><header class="phab-gift-page-head"><div><h2>Подарочные сертификаты</h2></div></header>' +
        '<section class="phab-gift-card phab-gift-manager">' + renderTabs() +
        '<form class="phab-gift-lookup-form" method="post" autocomplete="off">' +
        '<label class="phab-gift-field">Искать по<select name="lookupMode">' +
        '<option value="code">Коду сертификата</option><option value="phone">Телефону</option></select></label>' +
        '<label class="phab-gift-field"><span data-lookup-label>Код сертификата</span>' +
        '<input type="text" name="certificateCode" required maxlength="40" autocomplete="off" spellcheck="false" autocapitalize="characters"></label>' +
        '<button type="submit" class="phab-gift-btn">Найти</button></form>' +
        '<p class="phab-gift-note" data-phone-note hidden>По телефону доступен только просмотр. Номер может принадлежать покупателю. Для обслуживания введите код сертификата.</p>' +
        '<p class="phab-gift-lookup-summary" role="status"></p><div class="phab-gift-lookup-results"></div></section></div>';
      bindViewButtons();
      var form = section.querySelector('.phab-gift-lookup-form');
      var mode = form.elements.namedItem('lookupMode');
      var input = form.elements.namedItem('certificateCode');
      var label = form.querySelector('[data-lookup-label]');
      var note = section.querySelector('[data-phone-note]');
      var submit = form.querySelector('button');
      var summary = section.querySelector('.phab-gift-lookup-summary');
      var results = section.querySelector('.phab-gift-lookup-results');
      var selected;
      results.addEventListener('submit', async function (event) {
        event.preventDefault();
        var action = event.target;
        if (mode.value !== 'code' || !selected || submit.disabled || !action.matches('.phab-gift-operation')) return;
        var step = action.dataset.giftOperation;
        var error = action.querySelector('[role=alert]');
        var phone = action.elements.phone.value.replace(/[ ()-]/g, '');
        if (!/^(?:[+]7|7|8)[0-9]{10}$/.test(phone)) {
          error.textContent = 'Введите полный российский номер с +7 или 8.';
          return;
        }
        var payload = { code: selected.code, certificateId: selected.id, phone: '+7' + phone.slice(-10) };
        mode.disabled = submit.disabled = true;
        input.readOnly = true;
        var button = action.querySelector('button');
        button.disabled = true;
        error.textContent = '';
        summary.textContent = 'Сохраняем операцию…';
        try {
          var saved = await api.service(step, payload);
          if (!action.isConnected) return;
          if (saved.result !== 'SUCCESS') throw new Error();
          results.innerHTML = lookupResultHtml(saved.certificate);
          selected = null;
          summary.textContent = 'Сертификат активирован. Телефон клиента сохранён.';
        } catch (failure) {
          if (!action.isConnected) return;
          summary.textContent = '';
          if (failure.status === 400) {
            error.textContent = failure.message;
            button.disabled = false;
          } else {
            results.replaceChildren();
            summary.classList.add('error');
            summary.textContent = (failure.status && failure.status < 500 ? failure.message : 'Результат операции неизвестен.') +
              ' Проверьте код ещё раз перед повторной попыткой.';
          }
        } finally {
          mode.disabled = submit.disabled = false;
          input.readOnly = false;
        }
      });
      function resetLookup() {
        selected = null;
        summary.classList.remove('error');
        summary.textContent = '';
        results.replaceChildren();
      }
      input.addEventListener('input', resetLookup);
      mode.addEventListener('change', function () {
        resetLookup();
        var byPhone = mode.value === 'phone';
        input.value = '';
        input.type = byPhone ? 'tel' : 'text';
        input.maxLength = byPhone ? 32 : 40;
        input.placeholder = byPhone ? '+7 (___) ___-__-__' : '';
        label.textContent = byPhone ? 'Телефон клиента' : 'Код сертификата';
        note.hidden = !byPhone;
        input.focus();
      });
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (submit.disabled) return;
        resetLookup();
        var byPhone = mode.value === 'phone';
        var value = input.value.trim();
        if (byPhone) value = value.replace(/[ ()-]/g, '');
        if (!value || (byPhone && !/^(?:[+]7|7|8)[0-9]{10}$/.test(value))) {
          summary.classList.add('error');
          summary.textContent = byPhone ? 'Введите полный российский номер с +7 или 8.' : 'Введите код сертификата.';
          input.focus();
          return;
        }
        mode.disabled = submit.disabled = true;
        input.readOnly = true;
        if (byPhone) input.value = '';
        summary.textContent = 'Ищем сертификат…';
        try {
          var response = await api.lookupCertificates(byPhone ? { phone: '+7' + value.slice(-10) } : { code: value });
          if (!form.isConnected) return;
          var matches = response.certificates.filter(function (item) { return item.source !== 'LK2_PREVIEW' && item.source !== 'GIFT106'; });
          selected = !byPhone && matches.length === 1 ? { code: value, id: matches[0].certificateNumber } : null;
          results.innerHTML = matches.map(function (item) { return lookupResultHtml(item, byPhone); }).join('');
          summary.textContent = matches.length ? 'Найдено: ' + matches.length
            : byPhone ? 'По этому телефону сертификаты не найдены.' : 'По этому коду сертификаты не найдены.';
        } catch (error) {
          if (!form.isConnected) return;
          summary.classList.add('error');
          summary.textContent = error && error.message ? error.message : 'Не удалось проверить сертификат.';
        } finally {
          mode.disabled = submit.disabled = false;
          input.readOnly = false;
        }
      });
    }

    async function renderOperatorHistory(cursors) {
      section.innerHTML = '<div class="phab-gift-shell"><section class="phab-gift-card phab-gift-manager">' + renderTabs() +
        '<h2>История обслуживания · МСК</h2><div data-operator-history role="status">Загружаем операции…</div></section></div>';
      bindViewButtons();
      var list = section.querySelector('[data-operator-history]');
      try {
        var page = await api.history(cursors[cursors.length - 1]);
        if (!list.isConnected) return;
        var kinds = { BIND_PHONE: 'Привязка телефона', RESERVE: 'Резерв', ACTIVATE: 'Активация' };
        list.innerHTML = (page.items.map(function (row) {
          var description = [journalDate(row.occurredAt), journalAmountFormat.format(row.amountMinor / 100),
            row.result === 'SUCCESS' ? 'Успешно' : 'Отказ', row.reason].filter(Boolean).join(' · ');
          return '<article class="phab-gift-card" style="overflow-wrap:anywhere"><h3>' + escapeHtml(kinds[row.kind]) +
            '</h3><p>' + escapeHtml(description) + '</p><p>Сотрудник ' + escapeHtml(row.actor) + ' · Клиент ' +
            escapeHtml(row.client) + '</p><small>Заказ ' + escapeHtml(row.orderId) + '<br>Сертификат ' +
            escapeHtml(row.certificateId) + '</small></article>';
        }).join('') || '<p>Операций пока нет.</p>') +
          '<div class="phab-gift-actions"><button class="phab-gift-btn secondary" data-back>Назад</button>' +
          '<button class="phab-gift-btn" data-next>Далее</button></div>';
        var back = list.querySelector('[data-back]');
        var next = list.querySelector('[data-next]');
        back.disabled = cursors.length < 2;
        next.disabled = !page.next;
        back.onclick = function () { void renderOperatorHistory(cursors.slice(0, -1)); };
        next.onclick = function () { void renderOperatorHistory(cursors.concat(page.next)); };
      } catch (error) {
        list.textContent = 'Не удалось прочитать историю обслуживания. Проверьте права и откройте раздел ещё раз.';
      }
    }

    function renderEditor() {
      if (state.view === 'issued') { void renderIssued([null]); return; }
      if (state.view === 'registry') {
        void renderRegistry();
        return;
      }
      if (state.view === 'analytics') { void renderSummary(); return; }
      if (state.view === 'operator-history') {
        void renderOperatorHistory([null]);
        return;
      }
      if (state.view === 'lookup') {
        renderLookup();
        return;
      }
      var catalog = state.catalog;
      state.selectedDesign = Math.max(0, Math.min(state.selectedDesign, Math.max(0, catalog.designs.length - 1)));
      state.selectedDenomination = Math.max(0, Math.min(state.selectedDenomination, Math.max(0, catalog.denominations.length - 1)));
      var previewDesign = catalog.designs[state.selectedDesign] || catalog.designs.find(function (item) { return item.active; }) || catalog.designs[0];
      var previewDenomination = catalog.denominations.find(function (item) { return item.active; }) || catalog.denominations[0];
      var previewStyle = previewDesign && previewDesign.imageUrl
        ? ' style="background-image:url(&quot;' + escapeHtml(mediaUrl(previewDesign.imageUrl)) + '&quot;)"'
        : '';
      var previewAmount = artworkAmount(previewDenomination);
      var previewCodeStyle = previewDesign ? ' style="left:' + Number(previewDesign.codeXPercent) + '%;top:' + Number(previewDesign.codeYPercent) + '%;bottom:auto"' : '';
      var previewAmountStyle = previewDesign ? ' style="' + artworkAmountStyle(previewDesign, previewAmount) + '"' : ' hidden';
      var action = !access.manage ? '' : state.view === 'designs'
        ? '<button class="phab-gift-btn" type="button" data-gift-add-design>＋ Добавить дизайн</button>'
        : state.view === 'denominations'
          ? '<button class="phab-gift-btn" type="button" data-gift-add-denomination>＋ Добавить номинал</button>'
          : '';
      var managerContent = '';
      if (state.view === 'designs') {
        managerContent = '<div class="phab-gift-search"><span>⌕</span><input type="search" placeholder="Поиск по названию, ключу или аудитории" data-gift-search></div>' +
          '<div class="phab-gift-manager-grid"><div class="phab-gift-list">' + catalog.designs.map(designRowHtml).join('') + '</div>' +
          designHtml(catalog.designs[state.selectedDesign], state.selectedDesign) + '</div>';
      } else if (state.view === 'denominations') {
        managerContent = '<div class="phab-gift-search"><span>⌕</span><input type="search" placeholder="Поиск номинала" data-gift-search></div>' +
          '<div class="phab-gift-manager-grid"><div class="phab-gift-list">' + catalog.denominations.map(denominationRowHtml).join('') + '</div>' +
          denominationHtml(catalog.denominations[state.selectedDenomination], state.selectedDenomination) + '</div>';
      } else {
        managerContent = '<div class="phab-gift-settings">' +
          '<section class="phab-gift-card"><div class="phab-gift-card-head"><div><h3>Основные настройки</h3><p>Настройки относятся к выбранной версии каталога.</p></div></div>' +
          '<div class="phab-gift-grid"><label class="phab-gift-field phab-gift-wide">Заголовок витрины<input value="' + escapeHtml(catalog.title) + '" data-gift-field="title"></label>' +
          '<label class="phab-gift-field">Доступен с · ISO 8601<input value="' + escapeHtml(catalog.availableFrom || '') + '" placeholder="Без ограничения" data-gift-field="availableFrom"></label>' +
          '<label class="phab-gift-field">Доступен до · ISO 8601<input value="' + escapeHtml(catalog.availableTo || '') + '" placeholder="Без ограничения" data-gift-field="availableTo"></label>' +
          '<label class="phab-gift-check phab-gift-wide"><input type="checkbox" data-gift-field="publicEnabled"' + (catalog.publicEnabled ? ' checked' : '') + '>Открыть продажи после утверждения</label></div></section>' +
          '<section class="phab-gift-card"><div class="phab-gift-card-head"><div><h3>Срок действия и доставка</h3><p>' + (previewBridge ? 'Для новых заказов срок действия составляет 6 месяцев с выпуска. Покупатель и получатель получают письмо с кодом, инструкцией, изображением и PDF.' : 'Правило фиксируется в версии каталога и сертификате.') + '</p></div></div>' +
          (previewBridge ? '</section>' : '<div class="phab-gift-grid"><label class="phab-gift-field">Отсчёт срока<select data-policy-field="validityStart"><option value="ISSUE"' + (catalog.policy.validityStart === 'ISSUE' ? ' selected' : '') + '>С момента выдачи</option><option value="ACTIVATION"' + (catalog.policy.validityStart === 'ACTIVATION' ? ' selected' : '') + '>С момента активации</option></select></label>' +
          '<label class="phab-gift-field">Срок действия, дней<input type="number" min="1" max="3650" value="' + Number(catalog.policy.validityDays) + '" data-policy-field="validityDays"></label>' +
          (catalog.policy.validityStart === 'ACTIVATION' ? '<label class="phab-gift-field">Активировать в течение, дней<input type="number" min="1" max="3650" value="' + Number(catalog.policy.activationDeadlineDays || 90) + '" data-policy-field="activationDeadlineDays"></label>' : '') +
          '<label class="phab-gift-check"><input type="checkbox" data-policy-field="scheduledDeliveryEnabled"' + (catalog.policy.scheduledDeliveryEnabled ? ' checked' : '') + '>Разрешить отложенную доставку</label>' +
          '<label class="phab-gift-check"><input type="checkbox" data-policy-field="emailAttachmentEnabled"' + (catalog.policy.emailAttachmentEnabled ? ' checked' : '') + '>Прикладывать PDF к письму</label></div></section>') +
          '<section class="phab-gift-card"><div class="phab-gift-card-head"><div><h3>Структура оформления</h3><p>' + (previewBridge ? 'Дизайн задан ссылкой. Покупатель выбирает сумму и заполняет форму.' : 'Дизайн, номинал и проверка заказа обязательны.') + '</p></div></div><div class="phab-gift-flow">' +
          FLOW_STEPS.map(function (step) { return '<label class="phab-gift-check"><input type="checkbox" value="' + step[0] + '" data-gift-flow' + (catalog.flowSteps.indexOf(step[0]) >= 0 ? ' checked' : '') + (REQUIRED_STEPS.indexOf(step[0]) >= 0 ? ' disabled' : '') + '>' + step[1] + '</label>'; }).join('') +
          '</div></section></div>';
      }
      section.innerHTML =
        '<div class="phab-gift-shell"><header class="phab-gift-page-head"><div><h2>Подарочные сертификаты</h2><p>' + (previewBridge
          ? 'Сохраните изменения и утвердите версию каталога. После проверки файлов витрина обновится автоматически. Ссылки зависят от ключей дизайнов.'
          : 'Управляйте дизайнами, номиналами и правилами витрины.') + '</p></div><div class="phab-gift-toolbar">' +
        '<button class="phab-gift-btn secondary" type="button" data-gift-preview>◉ Предпросмотр</button>' +
        action + '</div></header>' +
        (previewBridge ? '<section class="phab-gift-card"><h3>В продаже сейчас</h3><div role="status" data-sale-catalog>Проверяем витрину…</div></section>' : '') +
        '<section class="phab-gift-card phab-gift-status"><span class="phab-gift-status-icon">✓</span><div class="phab-gift-status-copy"><strong>' +
        (state.published ? 'Версия каталога утверждена' : 'Каталог ещё не утверждён') + '</strong><span>' +
        (state.published ? 'В ЦУП утверждена версия ' + Number(state.published.catalogNumber) + '. Сохраняйте изменения в черновик перед утверждением.' : 'Заполните каталог, сохраните черновик и утвердите первую версию.') +
        '</span></div><div class="phab-gift-badges"><span class="phab-gift-badge' + (state.published ? ' live' : '') + '">' +
        (state.published ? 'Утверждено · v' + Number(state.published.catalogNumber) : 'Не утверждено') + '</span><span class="phab-gift-badge" data-gift-draft-badge>' +
        (state.dirty ? 'Есть изменения' : 'Черновик сохранён') + '</span></div></section>' +
        '<section class="phab-gift-card phab-gift-manager">' + renderTabs() + managerContent + '</section>' +
        (access.manage || access.publish ? '<footer class="phab-gift-actionbar"><div class="phab-gift-note" role="status" data-gift-validation></div><div class="phab-gift-actions">' +
        (access.manage ? '<button class="phab-gift-btn secondary" type="button" data-gift-save>Сохранить черновик</button>' : '') +
        (access.publish ? '<button class="phab-gift-btn" type="button" data-gift-publish>Утвердить версию</button>' : '') +
        '</div></footer>' : '') +
        (state.previewOpen ? '<div class="phab-gift-modal" data-gift-close-preview><section class="phab-gift-modal-card" role="dialog" aria-modal="true" aria-label="Предпросмотр сертификата"><div class="phab-gift-card-head"><div><h3>Первая страница сертификата</h3><p>На готовый дизайн наносятся только код и номинал по координатам выбранного фона.</p></div><button class="phab-gift-btn secondary" type="button" data-gift-close-preview>Закрыть</button></div><div class="phab-gift-certificate"' + previewStyle + '><span class="phab-gift-certificate-code"' + previewCodeStyle + '>FM15-NI*KZ4</span><span class="phab-gift-certificate-amount"' + previewAmountStyle + '>' + escapeHtml(previewAmount) + '</span></div></section></div>' : '') +
        '</div>';
      if (previewBridge) {
        section.querySelectorAll('[data-policy-field],[data-gift-flow]').forEach(function (element) { element.disabled = true; });
      }
      var live = section.querySelector('[data-sale-catalog]');
      if (live) {
        var remaining = 12;
        function readPublished() {
          if (!live.isConnected) return;
          fetch('/giftcard/api/v1/catalog', { credentials: 'omit', cache: 'no-store', redirect: 'error' })
            .then(function (response) { if (!response.ok) throw new Error(); return response.json(); })
            .then(function (value) {
              if (!live.isConnected) return;
              var matching = state.published && value.id === state.published.id;
              live.textContent = (matching ? 'На витрине версия ' + Number(state.published.catalogNumber) + '. ' : 'Витрина ещё не обновилась. ') +
                value.denominations.map(function (item) { return (item.amountMinor / 100).toLocaleString('ru-RU') + ' ₽'; }).join(', ');
              var links = document.createElement('div');
              links.className = 'phab-gift-toolbar';
              value.designs.forEach(function (item) {
                if (!/^[a-z][a-z0-9-]{1,62}$/.test(item.key)) return;
                var link = document.createElement('a');
                link.href = '/giftcard/?design=' + encodeURIComponent(item.key);
                link.textContent = item.title + ' ↗';
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.className = 'phab-gift-btn secondary';
                link.style.whiteSpace = 'normal';
                link.style.overflowWrap = 'anywhere';
                link.style.maxWidth = '100%';
                links.appendChild(link);
              });
              live.appendChild(links);
              if (!matching && remaining-- > 0) setTimeout(readPublished, 2500);
            }).catch(function () {
              if (!live.isConnected) return;
              live.textContent = state.published && !state.published.publicEnabled ? 'Продажи отключены.' : 'Продажи временно недоступны. Проверьте даты и изображения.';
              if (state.published && state.published.publicEnabled && remaining-- > 0) setTimeout(readPublished, 2500);
            });
        }
        readPublished();
      }
      if (!access.manage) {
        section.querySelectorAll('input:not([data-gift-search]), select, [data-gift-remove-design], [data-gift-remove-denomination]').forEach(function (control) {
          control.disabled = true;
        });
      }
      bindEditor();
      updateActionState();
    }

    function bindViewButtons() {
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-view]')).forEach(function (button) {
        button.addEventListener('click', function () {
          state.view = button.getAttribute('data-gift-view') || 'designs';
          state.previewOpen = false;
          if (previewBridge && access.salesRead && !state.catalogRequested &&
              ['designs','denominations','settings'].includes(state.view)) {
            state.catalogRequested = true;
            state.loaded = false;
            void ensureLoaded();
            return;
          }
          renderEditor();
          var activeTab = section.querySelector('.phab-gift-tabs [aria-pressed="true"]');
          if (activeTab) activeTab.focus();
        });
      });
    }

    function bindEditor() {
      bindViewButtons();
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-select-design]')).forEach(function (button) {
        button.addEventListener('click', function () {
          state.selectedDesign = Number(button.getAttribute('data-gift-select-design'));
          renderEditor();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-select-denomination]')).forEach(function (button) {
        button.addEventListener('click', function () {
          state.selectedDenomination = Number(button.getAttribute('data-gift-select-denomination'));
          renderEditor();
        });
      });
      var search = section.querySelector('[data-gift-search]');
      if (search) search.addEventListener('input', function () {
        var query = String(search.value || '').trim().toLocaleLowerCase('ru-RU');
        Array.prototype.slice.call(section.querySelectorAll('.phab-gift-row')).forEach(function (row) {
          row.style.display = String(row.getAttribute('data-gift-search-text') || '').toLocaleLowerCase('ru-RU').indexOf(query) >= 0 ? '' : 'none';
        });
      });
      var preview = section.querySelector('[data-gift-preview]');
      if (preview) preview.addEventListener('click', function () {
        state.previewOpen = true;
        renderEditor();
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-close-preview]')).forEach(function (element) {
        element.addEventListener('click', function (event) {
          if (event.target !== element) return;
          state.previewOpen = false;
          renderEditor();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-field]')).forEach(function (element) {
        element.addEventListener('change', function () {
          var field = element.getAttribute('data-gift-field');
          state.catalog[field] = element.type === 'checkbox' ? element.checked : (String(element.value || '').trim() || null);
          markDirty();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-policy-field]')).forEach(function (element) {
        element.addEventListener('change', function () {
          var field = element.getAttribute('data-policy-field');
          if (element.type === 'checkbox') state.catalog.policy[field] = element.checked;
          else if (field === 'validityStart') {
            state.catalog.policy.validityStart = element.value;
            state.catalog.policy.activationDeadlineDays = element.value === 'ACTIVATION' ? 90 : null;
            markDirty();
            renderEditor();
            return;
          } else state.catalog.policy[field] = Number(element.value);
          markDirty();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-flow]')).forEach(function (element) {
        element.addEventListener('change', function () {
          state.catalog.flowSteps = FLOW_STEPS.filter(function (step) {
            return REQUIRED_STEPS.indexOf(step[0]) >= 0 || Boolean(section.querySelector('[data-gift-flow][value="' + step[0] + '"]:checked'));
          }).map(function (step) { return step[0]; });
          markDirty();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-design]')).forEach(function (card) {
        var index = Number(card.getAttribute('data-gift-design'));
        Array.prototype.slice.call(card.querySelectorAll('[data-design-field]')).forEach(function (element) {
          if (element.getAttribute('data-design-field') === 'imageUrl') return;
          element.addEventListener(/Percent$/.test(element.getAttribute('data-design-field')) ? 'input' : 'change', function () {
            var field = element.getAttribute('data-design-field');
            state.catalog.designs[index][field] = element.type === 'checkbox'
              ? element.checked
              : field === 'sortOrder' || /Percent$/.test(field) ? Number(element.value) : String(element.value || '');
            if (/Percent$/.test(field)) {
              var isCode = field.indexOf('code') === 0;
              var isHorizontal = field.indexOf('XPercent') > 0;
              var target = card.querySelector('[data-gift-overlay="' + (isCode ? 'code' : 'amount') + '"]');
              var position = Number(element.value);
              if (!isCode) position = Math.min(position, isHorizontal ? 84.5 : 92.5);
              if (target) target.style[isHorizontal ? 'left' : 'top'] = position + '%';
            }
            markDirty();
          });
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-denomination]')).forEach(function (card) {
        var index = Number(card.getAttribute('data-gift-denomination'));
        Array.prototype.slice.call(card.querySelectorAll('[data-denomination-field]')).forEach(function (element) {
          element.addEventListener('change', function () {
            var field = element.getAttribute('data-denomination-field');
            if (field === 'active') state.catalog.denominations[index].active = element.checked;
            else if (field === 'amount') {
              var parts = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(element.value);
              state.catalog.denominations[index].amountMinor = parts ? Number(parts[1]) * 100 + Number(((parts[2] || '') + '00').slice(0, 2)) : 0;
            }
            else state.catalog.denominations[index].sortOrder = Number(element.value);
            markDirty();
          });
        });
      });
      var addDesign = section.querySelector('[data-gift-add-design]');
      if (addDesign) addDesign.addEventListener('click', function () {
        state.catalog.designs.push({ key: 'design-' + (state.catalog.designs.length + 1), audience: 'UNIVERSAL', title: 'Новый дизайн', description: null, imageUrl: '', alt: 'Подарочный сертификат ПаделХАБ', codeXPercent: 5.1, codeYPercent: 88, amountXPercent: 78.3, amountYPercent: 88, active: false, sortOrder: (state.catalog.designs.length + 1) * 10 });
        state.selectedDesign = state.catalog.designs.length - 1;
        markDirty();
        renderEditor();
      });
      var addDenomination = section.querySelector('[data-gift-add-denomination]');
      if (addDenomination) addDenomination.addEventListener('click', function () {
        state.catalog.denominations.push({ amountMinor: 500000, currency: 'RUB', active: false, sortOrder: (state.catalog.denominations.length + 1) * 10 });
        state.selectedDenomination = state.catalog.denominations.length - 1;
        markDirty();
        renderEditor();
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-remove-design]')).forEach(function (button) {
        button.addEventListener('click', function () {
          state.catalog.designs.splice(Number(button.getAttribute('data-gift-remove-design')), 1);
          state.selectedDesign = Math.max(0, state.selectedDesign - 1);
          markDirty();
          renderEditor();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-remove-denomination]')).forEach(function (button) {
        button.addEventListener('click', function () {
          state.catalog.denominations.splice(Number(button.getAttribute('data-gift-remove-denomination')), 1);
          state.selectedDenomination = Math.max(0, state.selectedDenomination - 1);
          markDirty();
          renderEditor();
        });
      });
      Array.prototype.slice.call(section.querySelectorAll('[data-gift-upload]')).forEach(function (input) {
        input.addEventListener('change', function () {
          var file = input.files && input.files[0];
          if (file) void upload(Number(input.getAttribute('data-gift-upload')), file);
        });
      });
      var saveButton = section.querySelector('[data-gift-save]');
      var publishButton = section.querySelector('[data-gift-publish]');
      if (saveButton) saveButton.addEventListener('click', function () { void save(); });
      if (publishButton) publishButton.addEventListener('click', function () { void publish(); });
    }

    async function ensureLoaded() {
      if (state.loading || state.loaded) return;
      state.loading = true;
      state.error = '';
      section.innerHTML = '<div class="phab-gift-shell"><div class="phab-gift-note" role="status">Загружаем каталог сертификатов…</div></div>';
      try {
        if (giftBridge) {
          var session = await api.getPreviewAccess();
          var sessionAccess = session && session.access ? session.access : {};
          access = Object.assign({}, access, sessionAccess, {
            localService: session.localService === true,
            read: (access && access.read === true) || sessionAccess.configure === true,
            manage: (access && access.manage === true) || sessionAccess.configure === true,
            publish: (access && access.publish === true) || sessionAccess.configure === true
          });
          if (previewBridge && access.salesRead && !state.catalogRequested) {
            state.view = 'registry';
            state.loaded = true;
            void renderRegistry();
            return;
          }
          if (!access.read) {
            var view = availableViews()[0];
            if (!view) throw new Error('Для этой роли пока нет доступных разделов сертификатов.');
            state.view = view[0];
            state.loaded = true;
            renderEditor();
            return;
          }
        }
        var response = await api.getCatalog();
        var source = response.draft || response.published;
        state.catalog = source ? toInput(source) : defaultCatalog();
        var adjusted = false;
        if (previewBridge) {
          var supported = defaultCatalog().policy;
          adjusted = Object.keys(supported).some(function (field) { return state.catalog.policy[field] !== supported[field]; });
          state.catalog.policy = supported;
          state.catalog.designs.forEach(function (item) {
            if (/^тестовый сертификат(?:\s|$)/iu.test(item.alt)) {
              item.alt = item.title;
              adjusted = true;
            }
          });
        }
        state.catalogId = response.draft ? String(response.draft.id) : '';
        state.revision = response.draft ? Number(response.draft.revision) : null;
        state.published = response.published || null;
        state.dirty = !source || adjusted;
        state.loaded = true;
        state.message = adjusted ? 'Сверьте подписи изображений и условия доставки, затем сохраните черновик.' : source ? '' : 'Каталог ещё не настроен.';
        renderEditor();
      } catch (error) {
        state.loaded = false;
        section.innerHTML = '<div class="phab-gift-shell"><div class="phab-gift-note error" role="alert">' +
          escapeHtml(error && error.message ? error.message : 'Не удалось загрузить каталог.') +
          '</div><div class="phab-gift-actions"><button type="button" class="phab-gift-btn secondary" data-gift-retry>Повторить</button></div></div>';
        section.querySelector('[data-gift-retry]').addEventListener('click', function () { void ensureLoaded(); });
        if (previewBridge && access.salesRead && state.catalogRequested) {
          var back = document.createElement('button');
          back.className = 'phab-gift-btn secondary';
          back.type = 'button';
          back.textContent = 'Вернуться в реестр';
          back.onclick = function () {
            state.catalogRequested = false;
            void ensureLoaded();
          };
          section.querySelector('.phab-gift-actions').appendChild(back);
        }
      } finally {
        state.loading = false;
      }
    }

    async function upload(index, file) {
      if (!access.manage) return;
      state.busy = 'upload';
      state.error = '';
      state.message = 'Загружаем изображение…';
      updateActionState();
      try {
        var result = await api.uploadMedia(file);
        state.catalog.designs[index].imageUrl = String(result.mediaUrl || '');
        state.dirty = true;
        state.message = 'Изображение загружено в PadlHub.';
        renderEditor();
      } catch (error) {
        state.error = error && error.message ? error.message : 'Не удалось загрузить изображение.';
        updateActionState();
      } finally {
        state.busy = '';
        updateActionState();
      }
    }

    async function save() {
      if (!access.manage || validationIssues().length) return;
      state.busy = 'save';
      state.error = '';
      state.message = 'Сохраняем черновик…';
      updateActionState();
      try {
        var saved = await api.saveDraft(state.revision, state.catalog);
        state.catalog = toInput(saved);
        state.catalogId = String(saved.id);
        state.revision = Number(saved.revision);
        state.dirty = false;
        state.message = saved.replayed ? 'Черновик уже был сохранён.' : 'Черновик сохранён.';
        renderEditor();
      } catch (error) {
        state.error = error && error.message ? error.message : 'Не удалось сохранить черновик.';
      } finally {
        state.busy = '';
        updateActionState();
      }
    }

    async function publish() {
      if (!access.publish || !state.catalogId || state.revision === null || state.dirty) return;
      state.busy = 'publish';
      state.error = '';
      state.message = 'Утверждаем каталог…';
      updateActionState();
      try {
        var published = await api.publish(state.catalogId, state.revision);
        state.published = published;
        state.catalog = toInput(published);
        state.catalogId = '';
        state.revision = null;
        state.dirty = false;
        state.message = 'Версия каталога утверждена.';
        renderEditor();
      } catch (error) {
        state.error = error && error.message ? error.message : 'Не удалось утвердить каталог.';
      } finally {
        state.busy = '';
        updateActionState();
      }
    }
  }

  global.PHABGiftCertificatesAdmin = { mount: mount };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})(window);
