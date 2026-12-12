(function () {
  'use strict';

  var MOUNT_RETRY_MS = 50;
  var MAX_MOUNT_ATTEMPTS = 120;
  var EVENT_LIMIT = 20;
  var GRADE_BANDS = [
    { grade: 'D', below: 2 },
    { grade: 'D+', below: 3 },
    { grade: 'C', below: 3.5 },
    { grade: 'C+', below: 4 },
    { grade: 'B', below: 4.7 },
    { grade: 'B+', below: 5.5 },
    { grade: 'A', below: null }
  ];
  var GAME_MODES = [
    { id: 'OFF', title: 'OFF — выключено', hint: 'Ограничения игр не применяются. Подтверждённые участия и оплаты не меняются.' },
    { id: 'SHADOW', title: 'SHADOW — наблюдение', hint: 'Решение рассчитывается, но новая запись продолжается; режим для сверки перед включением.' },
    { id: 'ENFORCE', title: 'ENFORCE — проверка включена', hint: 'Отказ по уровню блокирует новую запись. Существующие участия, оплаты и replay сохраняются.' }
  ];
  var GAME_CORRIDOR_MAX = 6;

  if (window.__PHAB_TRAINING_RESTRICTIONS_BOOTSTRAPPED__) return;
  window.__PHAB_TRAINING_RESTRICTIONS_BOOTSTRAPPED__ = true;

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function gradeFor(value) {
    var numeric = Number(value);
    if (!Number.isFinite(numeric)) return '';
    for (var i = 0; i < GRADE_BANDS.length; i += 1) {
      if (GRADE_BANDS[i].below === null || numeric < GRADE_BANDS[i].below) {
        return GRADE_BANDS[i].grade;
      }
    }
    return 'A';
  }

  function formatNumber(value) {
    var numeric = Number(value);
    if (!Number.isFinite(numeric)) return '';
    return String(Math.round(numeric * 100000) / 100000);
  }

  function rangeLabel(rule) {
    if (!rule) return 'Без ограничения';
    return gradeFor(rule.minLevel) + ' — ' + gradeFor(rule.maxLevel) +
      ' (' + formatNumber(rule.minLevel) + '–' + formatNumber(rule.maxLevel) + ')';
  }


  function gameModeMeta(mode) {
    for (var i = 0; i < GAME_MODES.length; i += 1) {
      if (GAME_MODES[i].id === mode) return GAME_MODES[i];
    }
    return GAME_MODES[0];
  }

  function roundLevel(value) {
    return Math.round(Number(value) * 100000) / 100000;
  }

  function gameRange(organizerLevel, corridor) {
    var level = Number(organizerLevel);
    if (!Number.isFinite(level) || level < 1 || level > 7 || !corridor) return null;
    var lower = Number(corridor.lowerOffset);
    var upper = Number(corridor.upperOffset);
    if (!Number.isFinite(lower) || !Number.isFinite(upper)) return null;
    var rawMin = roundLevel(level - lower);
    var rawMax = roundLevel(level + upper);
    var minLevel = Math.max(1, rawMin);
    var maxLevel = Math.min(7, rawMax);
    return {
      organizerLevel: level,
      minLevel: minLevel,
      maxLevel: maxLevel,
      minGrade: gradeFor(minLevel),
      maxGrade: gradeFor(maxLevel),
      clampedLower: rawMin < 1,
      clampedUpper: rawMax > 7
    };
  }

  function gameRangeLabel(range) {
    if (!range) return 'Коридор не задан';
    return gradeFor(range.minLevel) + ' — ' + gradeFor(range.maxLevel) +
      ' (' + formatNumber(range.minLevel) + '–' + formatNumber(range.maxLevel) + ')';
  }

  function corridorLabel(corridor) {
    if (!corridor) return 'Коридор не задан';
    return '−' + formatNumber(corridor.lowerOffset) + ' / +' + formatNumber(corridor.upperOffset);
  }

  function formatTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function randomKey() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (_error) {
      // fall through
    }
    return 'ui-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  function ensureStyles() {
    if (document.getElementById('phab-tr-styles')) return;
    var style = document.createElement('style');
    style.id = 'phab-tr-styles';
    style.textContent = [
      '.phab-tr-subnav{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 2px 14px}',
      '.phab-tr-subnav-btn{appearance:none;border:1px solid rgba(51,0,32,.16);background:rgba(255,255,255,.72);color:#330020;border-radius:999px;padding:8px 16px;font:700 12px/1 "Unbounded","Manrope",sans-serif;cursor:pointer}',
      '.phab-tr-subnav-btn[aria-current="true"]{background:#330020;border-color:#330020;color:#fff}',
      '.phab-tr-subnav-note{margin-left:auto;color:rgba(51,0,32,.6);font:500 11px/1.4 "Manrope",sans-serif}',
      '.phab-tr-page{height:100%;min-height:0;overflow:auto;padding:0 2px 40px;color:#330020;font-family:"Manrope","Helvetica Neue",sans-serif}',
      '.phab-tr-hero{display:flex;gap:16px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:18px 20px;margin-bottom:14px;border:1px solid rgba(51,0,32,.12);border-radius:18px;background:radial-gradient(circle at 92% 0,rgba(221,200,252,.55),transparent 38%),linear-gradient(135deg,rgba(255,255,255,.96),rgba(182,253,255,.24));box-shadow:0 12px 28px rgba(51,0,32,.08)}',
      '.phab-tr-hero h2{margin:0;font:800 21px/1.15 "Druk Wide","Unbounded","Arial Black",sans-serif;letter-spacing:-.01em}',
      '.phab-tr-hero p{margin:7px 0 0;max-width:640px;color:rgba(51,0,32,.68);font-size:12px;line-height:1.5}',
      '.phab-tr-chips{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}',
      '.phab-tr-chip{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:999px;background:rgba(255,255,255,.82);border:1px solid rgba(51,0,32,.12);font-size:10px;font-weight:800;letter-spacing:.04em;text-transform:uppercase}',
      '.phab-tr-chip[data-tone="ok"]{background:rgba(80,190,120,.16);border-color:rgba(40,150,90,.3);color:#1d6b41}',
      '.phab-tr-chip[data-tone="warn"]{background:rgba(255,200,90,.24);border-color:rgba(190,140,20,.3);color:#7a5403}',
      '.phab-tr-chip[data-tone="bad"]{background:rgba(255,90,90,.16);border-color:rgba(190,40,40,.3);color:#8f1f1f}',
      '.phab-tr-toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px}',
      '.phab-tr-status{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 12px;padding:10px 14px;border:1px solid rgba(51,0,32,.12);border-radius:12px;background:rgba(255,255,255,.72);font-size:11px;line-height:1.4;color:rgba(51,0,32,.7)}',
      '.phab-tr-status strong{font-weight:800;color:#330020}',
      '.phab-tr-status[data-tone="warn"]{border-color:rgba(190,140,20,.3);background:rgba(255,200,90,.14)}',
      '.phab-tr-status[data-tone="bad"]{border-color:rgba(190,40,40,.3);background:rgba(255,90,90,.08)}',
      '.phab-tr-status-error{color:#8f1f1f;font-weight:700}',
      '.phab-tr-search{flex:1 1 240px;min-width:180px;display:flex;align-items:center;gap:8px;background:#fff;border:1px solid rgba(51,0,32,.16);border-radius:12px;padding:8px 12px}',
      '.phab-tr-search input{border:0;outline:0;flex:1;font:500 13px/1.3 "Manrope",sans-serif;color:#330020;background:transparent}',
      '.phab-tr-select{appearance:none;border:1px solid rgba(51,0,32,.16);border-radius:12px;background:#fff;color:#330020;padding:9px 12px;font:600 12px/1.2 "Manrope",sans-serif}',
      '.phab-tr-btn{appearance:none;border:0;border-radius:12px;padding:10px 16px;font:700 12px/1.1 "Unbounded","Manrope",sans-serif;cursor:pointer;background:#330020;color:#fff;transition:transform .12s ease,opacity .12s ease}',
      '.phab-tr-btn.secondary{background:rgba(51,0,32,.08);color:#330020}',
      '.phab-tr-btn.danger{background:#8f1f1f}',
      '.phab-tr-btn:disabled{opacity:.5;cursor:default;transform:none}',
      '.phab-tr-btn:not(:disabled):hover{transform:translateY(-1px)}',
      '.phab-tr-card{background:rgba(255,255,255,.94);border:1px solid rgba(51,0,32,.12);border-radius:18px;box-shadow:0 10px 24px rgba(51,0,32,.06);overflow:hidden}',
      '.phab-tr-state{padding:22px;text-align:center;color:rgba(51,0,32,.66);font-size:13px}',
      '.phab-tr-state strong{display:block;color:#330020;font-size:14px;margin-bottom:6px}',
      '.phab-tr-table{width:100%;border-collapse:collapse;font-size:12px}',
      '.phab-tr-table th{text-align:left;padding:12px 14px;background:rgba(51,0,32,.04);font:800 10px/1.2 "Manrope",sans-serif;letter-spacing:.06em;text-transform:uppercase;color:rgba(51,0,32,.62);white-space:nowrap}',
      '.phab-tr-table td{padding:12px 14px;border-top:1px solid rgba(51,0,32,.08);vertical-align:middle}',
      '.phab-tr-type{display:flex;flex-direction:column;gap:3px;min-width:180px}',
      '.phab-tr-type strong{font-size:13px;font-weight:800;color:#330020}',
      '.phab-tr-type span{font-size:10px;color:rgba(51,0,32,.55);letter-spacing:.03em}',
      '.phab-tr-range{display:inline-flex;align-items:center;gap:6px;font-weight:800}',
      '.phab-tr-range.empty{color:rgba(51,0,32,.5);font-weight:600}',
      '.phab-tr-dot{width:7px;height:7px;border-radius:50%;background:#2f9e63}',
      '.phab-tr-dot.off{background:rgba(51,0,32,.24)}',
      '.phab-tr-actions{display:flex;gap:6px;flex-wrap:wrap}',
      '.phab-tr-mini{appearance:none;border:1px solid rgba(51,0,32,.2);background:#fff;border-radius:9px;padding:6px 10px;font:700 11px/1 "Manrope",sans-serif;color:#330020;cursor:pointer;white-space:nowrap}',
      '.phab-tr-mini.danger{color:#8f1f1f;border-color:rgba(143,31,31,.3)}',
      '.phab-tr-mini:disabled{opacity:.45;cursor:default}',
      '.phab-tr-audit{margin-top:16px}',
      '.phab-tr-audit-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;border-bottom:1px solid rgba(51,0,32,.08)}',
      '.phab-tr-audit-head h3{margin:0;font:800 14px/1.2 "Druk Wide","Unbounded",sans-serif}',
      '.phab-tr-audit-list{display:flex;flex-direction:column}',
      '.phab-tr-audit-row{display:grid;grid-template-columns:92px 1fr auto;gap:10px;align-items:start;padding:11px 16px;border-top:1px solid rgba(51,0,32,.07)}',
      '.phab-tr-audit-row:first-child{border-top:0}',
      '.phab-tr-audit-action{font:800 10px/1.4 "Manrope",sans-serif;letter-spacing:.06em;text-transform:uppercase;padding:4px 8px;border-radius:999px;background:rgba(51,0,32,.08);text-align:center}',
      '.phab-tr-audit-action[data-action="RESET"]{background:rgba(143,31,31,.12);color:#8f1f1f}',
      '.phab-tr-audit-body{font-size:12px;line-height:1.45;color:rgba(51,0,32,.78);min-width:0}',
      '.phab-tr-audit-body strong{color:#330020}',
      '.phab-tr-audit-body small{display:block;color:rgba(51,0,32,.5);font-size:10px;margin-top:2px;overflow-wrap:anywhere}',
      '.phab-tr-audit-time{font-size:10px;color:rgba(51,0,32,.5);white-space:nowrap}',
      '.phab-tr-toast{position:sticky;bottom:10px;margin-top:12px;padding:10px 14px;border-radius:12px;background:#330020;color:#fff;font-size:12px;box-shadow:0 10px 24px rgba(51,0,32,.24)}',
      '.phab-tr-modal{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(20,4,14,.46);backdrop-filter:blur(3px)}',
      '.phab-tr-modal[hidden]{display:none}',
      '.phab-tr-editor{width:min(560px,100%);max-height:90vh;overflow:auto;background:#fff;border-radius:20px;box-shadow:0 30px 70px rgba(20,4,14,.35);padding:20px}',
      '.phab-tr-editor h3{margin:0;font:800 18px/1.2 "Druk Wide","Unbounded",sans-serif}',
      '.phab-tr-editor .phab-tr-sub{margin:6px 0 16px;color:rgba(51,0,32,.6);font-size:12px}',
      '.phab-tr-field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}',
      '.phab-tr-field label{font:800 10px/1.2 "Manrope",sans-serif;letter-spacing:.06em;text-transform:uppercase;color:rgba(51,0,32,.6)}',
      '.phab-tr-field input,.phab-tr-field textarea{width:100%;border:1px solid rgba(51,0,32,.18);border-radius:12px;padding:10px 12px;font:500 13px/1.4 "Manrope",sans-serif;color:#330020;background:#fff;outline:none;box-sizing:border-box}',
      '.phab-tr-field textarea{min-height:74px;resize:vertical}',
      '.phab-tr-field input:focus,.phab-tr-field textarea:focus{border-color:#330020;box-shadow:0 0 0 3px rgba(51,0,32,.08)}',
      '.phab-tr-two{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
      '.phab-tr-grade-preview{display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:12px;background:rgba(182,253,255,.35);font-size:12px;font-weight:700}',
      '.phab-tr-hint{font-size:11px;color:rgba(51,0,32,.56);line-height:1.45}',
      '.phab-tr-error{color:#8f1f1f;font-size:12px;font-weight:700;min-height:16px;margin:6px 0}',
      '.phab-tr-editor-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;margin-top:14px}',
      '.phab-tr-settings-grid{display:grid;grid-template-columns:minmax(220px,1fr) minmax(260px,1fr);gap:14px}',
      '.phab-tr-settings-panel{padding:16px}',
      '.phab-tr-settings-panel h3{margin:0 0 4px;font:800 15px/1.2 "Druk Wide","Unbounded",sans-serif}',
      '.phab-tr-settings-panel p{margin:0 0 12px;font-size:11px;line-height:1.45;color:rgba(51,0,32,.62)}',
      '.phab-tr-segmented{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}',
      '.phab-tr-segmented label{display:flex;align-items:center;gap:6px;border:1px solid rgba(51,0,32,.16);border-radius:999px;padding:7px 10px;font-size:11px;font-weight:700;cursor:pointer;background:#fff}',
      '.phab-tr-segmented input{accent-color:#330020}',
      '.phab-tr-corridor-row{display:grid;grid-template-columns:1fr 1fr;gap:10px}',
      '.phab-tr-preview-box{padding:12px;border-radius:14px;background:rgba(182,253,255,.3);border:1px solid rgba(51,0,32,.1)}',
      '.phab-tr-preview-box strong{display:block;font-size:16px;margin-bottom:2px}',
      '.phab-tr-preview-box small{display:block;color:rgba(51,0,32,.6);font-size:10px;line-height:1.4}',
      '.phab-tr-inline-note{margin:10px 0 0;padding:10px 12px;border-radius:12px;background:rgba(255,200,90,.16);border:1px solid rgba(190,140,20,.24);font-size:11px;line-height:1.45;color:rgba(51,0,32,.72)}',
      '.phab-tr-check{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;margin:4px 0 10px}',
      '.phab-tr-check input{accent-color:#330020}',
      '.phab-tr-cat-row{background:rgba(51,0,32,.03)}',
      '.phab-tr-type-title{display:flex;align-items:center;gap:8px;min-width:0}',
      '.phab-tr-expand{appearance:none;width:24px;height:24px;flex:0 0 24px;border:1px solid rgba(51,0,32,.2);border-radius:7px;background:#fff;color:#330020;font:800 13px/1 "Manrope",sans-serif;cursor:pointer}',
      '.phab-tr-expand[aria-expanded="true"]{background:#330020;color:#fff;border-color:#330020}',
      '.phab-tr-dir-row{background:#fff}',
      '.phab-tr-dir-row td:first-child{padding-left:38px}',
      '.phab-tr-dir-row .phab-tr-type strong{font-weight:700}',
      '.phab-tr-dir-row .phab-tr-type span{font-size:10px}',
      '.phab-tr-dir-empty td{padding-left:38px;color:rgba(51,0,32,.55);font-size:11px;line-height:1.5}',
      '.phab-tr-legacy-row td{padding:0 14px 12px}',
      '.phab-tr-legacy{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;padding:10px 12px;border:1px solid rgba(190,140,20,.28);border-radius:12px;background:rgba(255,200,90,.14);font-size:11px;line-height:1.45;color:rgba(51,0,32,.76)}',
      '.phab-tr-legacy strong{color:#7a5403}',
      '.phab-tr-badge{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;background:rgba(190,140,20,.18);color:#7a5403;font:800 9px/1.2 "Manrope",sans-serif;letter-spacing:.04em;text-transform:uppercase}',
      '.phab-tr-badge.missing{background:rgba(143,31,31,.12);color:#8f1f1f}',
      '@media(max-width:820px){.phab-tr-table thead{display:none}.phab-tr-table tr{display:grid;grid-template-columns:1fr;gap:2px;padding:12px 14px;border-top:1px solid rgba(51,0,32,.08)}.phab-tr-table td{border:0;padding:2px 0}.phab-tr-actions{margin-top:6px}.phab-tr-hero{padding:16px}.phab-tr-chips{justify-content:flex-start}.phab-tr-audit-row{grid-template-columns:1fr;gap:4px}.phab-tr-audit-time{white-space:normal}.phab-tr-two{grid-template-columns:1fr}.phab-tr-settings-grid{grid-template-columns:1fr}.phab-tr-corridor-row{grid-template-columns:1fr}.phab-tr-cat-row,.phab-tr-dir-row{grid-template-columns:1fr}.phab-tr-dir-row td:first-child{padding-left:0}.phab-tr-dir-empty td{padding-left:0}.phab-tr-legacy-row td{padding:0 0 12px}}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function mount(attempt) {
    var cfg = window.__PHAB_ADMIN_CONFIG__ || {};
    var trainingEnabled = Boolean(cfg.trainingRestrictionsAdminEnabled);
    var gamesEnabled = Boolean(cfg.gameRestrictionsAdminEnabled);
    if (!trainingEnabled && !gamesEnabled) return;
    var root = document.querySelector(cfg.mountSelector || '#phab-admin-root');
    var shell = root && root.querySelector('.phab-admin-player-ratings-section');
    if (!root || !shell) {
      if (attempt < MAX_MOUNT_ATTEMPTS) window.setTimeout(function () { mount(attempt + 1); }, MOUNT_RETRY_MS);
      return;
    }
    if (root.querySelector('.phab-tr-subnav')) return;

    ensureStyles();
    var ratingsSection = shell.parentElement;
    var permissions = Array.isArray(cfg.permissions) ? cfg.permissions : [];
    var roles = Array.isArray(cfg.roles) ? cfg.roles : [];
    var isSuperAdmin = permissions.indexOf('*') >= 0 || roles.indexOf('SUPER_ADMIN') >= 0;
    var isManager = roles.indexOf('MANAGER') >= 0;
    var canReadTraining = trainingEnabled &&
      (isSuperAdmin || permissions.indexOf('training-restrictions:read') >= 0 || isManager);
    var canWriteTraining = trainingEnabled &&
      (isSuperAdmin || permissions.indexOf('training-restrictions:write') >= 0);
    var canReadGames = gamesEnabled &&
      (isSuperAdmin || permissions.indexOf('game-restrictions:read') >= 0);
    var canWriteGames = gamesEnabled &&
      (isSuperAdmin || permissions.indexOf('game-restrictions:write') >= 0);
    if (!canReadTraining && !canReadGames) return;

    var apiBase = String(cfg.apiBaseUrl || '').replace(/\/+$/, '');

    function buildHeaders(extra) {
      var headers = Object.assign({
        'x-user-id': cfg.userId,
        'x-user-roles': roles.join(','),
        'x-station-ids': (cfg.stationIds || []).join(','),
        'x-connector-routes': (cfg.connectorRoutes || []).join(',')
      }, cfg.authHeaders || {}, extra || {});
      if (cfg.authToken && !headers.Authorization) headers.Authorization = 'Bearer ' + cfg.authToken;
      return headers;
    }

    function readError(payload, fallback, status) {
      if (payload && typeof payload === 'object') {
        if (Array.isArray(payload.message)) return payload.message.map(String).join('; ');
        if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
        if (payload.message && typeof payload.message === 'object' && payload.message.message) {
          return String(payload.message.message);
        }
      }
      return fallback || ('HTTP ' + status);
    }

    async function apiRequest(path, options) {
      var opts = options || {};
      var headers = buildHeaders(opts.body ? { 'Content-Type': 'application/json' } : {});
      var response = await fetch(apiBase + path, {
        method: opts.method || 'GET',
        headers: headers,
        credentials: 'same-origin',
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
      var contentType = response.headers.get('content-type') || '';
      var payload = contentType.indexOf('application/json') >= 0
        ? await response.json().catch(function () { return null; })
        : null;
      if (!response.ok) {
        var error = new Error(readError(payload, 'HTTP ' + response.status, response.status));
        error.status = response.status;
        error.code = payload && payload.code ? String(payload.code) : '';
        error.payload = payload;
        throw error;
      }
      return payload;
    }

    var state = {
      loading: false,
      loaded: false,
      error: '',
      refreshing: false,
      refreshRequest: null,
      refreshError: '',
      overview: null,
      search: '',
      filter: 'group',
      events: [],
      eventsLoading: false,
      eventsError: '',
      eventsBefore: null,
      eventsTypeId: null,
      eventsDirectionId: null,
      expanded: {},
      editor: null,
      toast: '',
      toastTimer: null,
      game: {
        loading: false,
        loaded: false,
        error: '',
        overview: null,
        events: [],
        eventsLoading: false,
        eventsError: '',
        eventsBefore: null,
        form: null,
        previewLevel: '4',
        saving: false,
        formError: ''
      }
    };

    var subnav = document.createElement('div');
    subnav.className = 'phab-tr-subnav';
    subnav.innerHTML =
      '<button type="button" class="phab-tr-subnav-btn" data-tr-view="players" aria-current="true">Игроки</button>' +
      (canReadTraining
        ? '<button type="button" class="phab-tr-subnav-btn" data-tr-view="restrictions" aria-current="false">Ограничения тренировок</button>'
        : '') +
      (canReadGames
        ? '<button type="button" class="phab-tr-subnav-btn" data-tr-view="games" aria-current="false">Ограничения игр</button>'
        : '') +
      '<span class="phab-tr-subnav-note">' +
      (canReadGames
        ? 'Ограничения игр и тренировок независимы'
        : 'Правило действует на направление внутри категории Viva') +
      '</span>';
    ratingsSection.insertBefore(subnav, shell);

    var page = document.createElement('div');
    page.className = 'phab-tr-page';
    page.hidden = true;
    ratingsSection.appendChild(page);

    var gamePage = document.createElement('div');
    gamePage.className = 'phab-tr-page';
    gamePage.hidden = true;
    ratingsSection.appendChild(gamePage);

    var lastFocus = null;

    function setView(view) {
      var restrictions = view === 'restrictions';
      var games = view === 'games';
      shell.style.display = restrictions || games ? 'none' : '';
      page.hidden = !restrictions;
      gamePage.hidden = !games;
      Array.prototype.forEach.call(subnav.querySelectorAll('[data-tr-view]'), function (button) {
        button.setAttribute('aria-current', button.getAttribute('data-tr-view') === view ? 'true' : 'false');
      });
      if (restrictions && !state.loaded && !state.loading) void loadOverview(false);
      if (games && !state.game.loaded && !state.game.loading) void loadGame(false);
    }

    subnav.addEventListener('click', function (event) {
      var button = event.target.closest('[data-tr-view]');
      if (!button) return;
      setView(button.getAttribute('data-tr-view'));
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.editor) closeEditor();
    });

    function showToast(message) {
      state.toast = message;
      if (state.toastTimer) window.clearTimeout(state.toastTimer);
      state.toastTimer = window.setTimeout(function () {
        state.toast = '';
        render();
        if (!gamePage.hidden) renderGame();
      }, 4200);
      render();
      if (!gamePage.hidden) renderGame();
    }

    function catalogTone(view) {
      if (!view) return 'bad';
      if (view.source === 'LIVE') return 'ok';
      if (view.source === 'CACHED') return 'warn';
      return 'bad';
    }

    function modeLabel(flags) {
      if (!flags) return 'Выключено';
      if (flags.guardEnabled && flags.shadow) return 'Наблюдение';
      if (flags.guardEnabled) return 'Проверка включена';
      if (flags.shadow) return 'Наблюдение';
      return 'Выключено';
    }

    function visibleTypes() {
      if (!state.overview) return [];
      var query = state.search.trim().toLowerCase();
      return state.overview.types.filter(function (type) {
        if (state.filter === 'restricted' && !type.restricted) return false;
        if (state.filter === 'unrestricted' && type.restricted) return false;
        if (state.filter === 'group' && String(type.format).toUpperCase() !== 'GROUP' && !type.restricted) return false;
        if (!query) return true;
        if (String(type.name).toLowerCase().indexOf(query) >= 0 || String(type.typeId).indexOf(query) >= 0) return true;
        return (type.directions || []).some(function (direction) {
          return String(direction.name).toLowerCase().indexOf(query) >= 0 ||
            String(direction.directionId).indexOf(query) >= 0;
        });
      });
    }

    function directionById(type, directionId) {
      if (!type) return null;
      return (type.directions || []).find(function (direction) {
        return direction.directionId === directionId;
      }) || null;
    }

    function categorySummary(type) {
      if (!type.directionsAvailable) {
        return type.restrictedDirectionCount > 0
          ? type.restrictedDirectionCount + ' ограничены · список направлений не сохранён'
          : 'список направлений не сохранён';
      }
      if (!type.directionCount) {
        return type.restrictedDirectionCount > 0
          ? type.restrictedDirectionCount + ' ограничены (вне каталога)'
          : 'направлений нет';
      }
      return type.restrictedDirectionCount + ' из ' + type.directionCount + ' ограничены';
    }

    function renderDirectionRows(type, expanded) {
      if (!expanded) return '';
      var rows = '';
      if (!type.directionsAvailable) {
        rows += '<tr class="phab-tr-dir-row phab-tr-dir-empty" data-type-id="' + type.typeId + '"><td colspan="3">' +
          'Список направлений этой категории не сохранён в снимке каталога. Нажмите «Обновить», чтобы загрузить направления; ' +
          'сохранённые правила по ID не удаляются и показаны ниже.</td></tr>';
      }
      if (!type.directions || !type.directions.length) {
        if (type.directionsAvailable) {
          rows += '<tr class="phab-tr-dir-row phab-tr-dir-empty" data-type-id="' + type.typeId + '"><td colspan="3">' +
            'В этой категории пока нет направлений. Новое направление появится после обновления каталога и будет без ограничения.</td></tr>';
        }
      } else {
        rows += type.directions.map(function (direction) {
          var rule = direction.rule;
          var canEdit = canWriteTraining && direction.catalogued && !direction.deleted;
          var canReset = canWriteTraining && Boolean(rule);
          var status = !direction.catalogued
            ? '<span class="phab-tr-badge missing">нет в каталоге</span>'
            : direction.deleted
              ? '<span class="phab-tr-badge missing">удалено</span>'
              : '';
          return '<tr class="phab-tr-dir-row" data-direction-row data-type-id="' + type.typeId +
            '" data-direction-id="' + direction.directionId + '">' +
            '<td><div class="phab-tr-type"><strong>' + escapeHtml(direction.name) + ' ' + status + '</strong>' +
            '<span>Направление ID ' + direction.directionId + '</span></div></td>' +
            '<td><span class="phab-tr-range' + (rule ? '' : ' empty') + '">' +
            '<i class="phab-tr-dot' + (rule ? '' : ' off') + '"></i>' + escapeHtml(rangeLabel(rule)) + '</span>' +
            (rule ? '<div class="phab-tr-hint">Обновлено ' + escapeHtml(formatTime(rule.updatedAt)) + '</div>' : '') +
            '</td>' +
            '<td><div class="phab-tr-actions">' +
            '<button type="button" class="phab-tr-mini" data-tr-edit-direction="' + type.typeId + ':' + direction.directionId + '"' +
            (canEdit ? '' : ' disabled') + '>' + (rule ? 'Изменить' : 'Задать') + '</button>' +
            (rule ? '<button type="button" class="phab-tr-mini danger" data-tr-reset-direction="' +
              type.typeId + ':' + direction.directionId + '"' + (canReset ? '' : ' disabled') + '>Снять</button>' : '') +
            '</div></td></tr>';
        }).join('');
      }
      if (type.legacyRule) {
        rows += '<tr class="phab-tr-legacy-row"><td colspan="3"><div class="phab-tr-legacy">' +
          '<strong>Правило категории (legacy):</strong> ' + escapeHtml(rangeLabel(type.legacyRule)) +
          '. Оно больше не применяется ко всем направлениям автоматически: guard читает только правило конкретного ' +
          'направления. Настройка сохранена; перенесите её на нужные направления вручную или выполните согласованную ' +
          'миграцию, чтобы не потерять ограничение.</div></td></tr>';
      }
      return rows;
    }

    function renderRows() {
      var types = visibleTypes();
      if (!types.length) {
        var unavailable = state.overview && state.overview.catalog && state.overview.catalog.source === 'UNAVAILABLE';
        return unavailable
          ? '<div class="phab-tr-state"><strong>Каталог Viva недоступен</strong>Обновите каталог после восстановления доступа; сохранённые правила по ID продолжают действовать.</div>'
          : '<div class="phab-tr-state"><strong>Ничего не найдено</strong>Измените поиск или фильтр.</div>';
      }
      var rows = types.map(function (type) {
        var expanded = Boolean(state.expanded[type.typeId]);
        var summary = categorySummary(type);
        var range = type.restrictedDirectionCount > 0
          ? '<span class="phab-tr-range"><i class="phab-tr-dot"></i>' + escapeHtml(summary) + '</span>'
          : '<span class="phab-tr-range empty"><i class="phab-tr-dot off"></i>' + escapeHtml(summary) + '</span>';
        return '<tr class="phab-tr-cat-row" data-type-id="' + type.typeId + '">' +
          '<td><div class="phab-tr-type"><div class="phab-tr-type-title">' +
          '<button type="button" class="phab-tr-expand" data-tr-toggle="' + type.typeId +
          '" aria-expanded="' + (expanded ? 'true' : 'false') +
          '" aria-label="' + (expanded ? 'Свернуть' : 'Раскрыть') + ' направления категории ' + escapeHtml(type.name) + '">' +
          (expanded ? '−' : '+') + '</button>' +
          '<strong>' + escapeHtml(type.name) + '</strong></div>' +
          '<span>ID ' + type.typeId + ' · ' + escapeHtml(type.format || 'UNKNOWN') +
          ' · направлений: ' + Number(type.directionCount || 0) +
          (type.legacyRule ? ' · <span class="phab-tr-badge">legacy</span>' : '') + '</span></div></td>' +
          '<td>' + range + '</td>' +
          '<td><div class="phab-tr-actions">' +
          '<button type="button" class="phab-tr-mini" data-tr-toggle="' + type.typeId +
          '" aria-expanded="' + (expanded ? 'true' : 'false') + '">' +
          (expanded ? 'Свернуть' : 'Направления') + '</button>' +
          '</div></td></tr>' + renderDirectionRows(type, expanded);
      }).join('');
      return '<table class="phab-tr-table"><thead><tr><th>Категория Viva</th><th>Ограничения</th><th>Действия</th></tr></thead><tbody>' + rows + '</tbody></table>';
    }

    function renderAudit() {
      var body;
      if (state.eventsLoading) {
        body = '<div class="phab-tr-state">Загружаем журнал…</div>';
      } else if (state.eventsError) {
        body = '<div class="phab-tr-state"><strong>Журнал недоступен</strong>' + escapeHtml(state.eventsError) + '</div>';
      } else if (!state.events.length) {
        body = '<div class="phab-tr-state"><strong>Изменений пока нет</strong>Журнал заполнится после первого сохранения или снятия ограничения.</div>';
      } else {
        body = '<div class="phab-tr-audit-list">' + state.events.map(function (event) {
          var before = event.before ? rangeLabel(event.before) : 'без ограничения';
          var after = event.after ? rangeLabel(event.after) : 'без ограничения';
          var actor = event.actor && (event.actor.title || event.actor.login || event.actor.id) || 'неизвестно';
          var target = event.directionId === null || event.directionId === undefined
            ? 'Тип ' + event.typeId + ' (legacy)'
            : 'Тип ' + event.typeId + ' · направление ' + event.directionId;
          return '<div class="phab-tr-audit-row">' +
            '<span class="phab-tr-audit-action" data-action="' + escapeHtml(event.action) + '">' +
            (event.action === 'RESET' ? 'Снятие' : 'Диапазон') + '</span>' +
            '<div class="phab-tr-audit-body"><strong>' + escapeHtml(target) + ':</strong> ' +
            escapeHtml(before) + ' → ' + escapeHtml(after) +
            '<small>' + escapeHtml(actor) + ' · ' + escapeHtml(event.reason) + '</small></div>' +
            '<span class="phab-tr-audit-time">' + escapeHtml(formatTime(event.occurredAt)) + '</span>' +
            '</div>';
        }).join('') + '</div>';
        if (state.eventsBefore) {
          body += '<div style="padding:12px 16px"><button type="button" class="phab-tr-btn secondary" data-tr-more-events>Показать ещё</button></div>';
        }
      }
      return '<section class="phab-tr-card phab-tr-audit"><div class="phab-tr-audit-head"><h3>Журнал изменений</h3>' +
        '<span class="phab-tr-hint">actor, время и причина без персональных данных</span></div>' + body + '</section>';
    }

    function renderEditor() {
      if (!state.editor) return '';
      var editor = state.editor;
      var min = editor.min;
      var max = editor.max;
      var preview = '';
      if (min !== '' && max !== '') {
        var minValue = Number(min);
        var maxValue = Number(max);
        if (Number.isFinite(minValue) && Number.isFinite(maxValue) && minValue >= 1 && maxValue <= 7 && minValue <= maxValue) {
          preview = 'Диапазон: ' + gradeFor(minValue) + ' — ' + gradeFor(maxValue) + ' (включительно)';
        }
      }
      return '<div class="phab-tr-modal" data-tr-modal>' +
        '<div class="phab-tr-editor" role="dialog" aria-modal="true" aria-labelledby="phab-tr-editor-title">' +
        '<h3 id="phab-tr-editor-title">Ограничение направления</h3>' +
        '<p class="phab-tr-sub">' + escapeHtml(editor.categoryName) + ' · направление ID ' + editor.directionId +
        (editor.name ? ' · ' + escapeHtml(editor.name) : '') + '</p>' +
        '<div class="phab-tr-two">' +
        '<div class="phab-tr-field"><label for="phab-tr-min">Минимальный уровень (1–7)</label>' +
        '<input id="phab-tr-min" data-tr-field="min" type="number" min="1" max="7" step="0.01" value="' + escapeHtml(min) + '" inputmode="decimal"></div>' +
        '<div class="phab-tr-field"><label for="phab-tr-max">Максимальный уровень (1–7)</label>' +
        '<input id="phab-tr-max" data-tr-field="max" type="number" min="1" max="7" step="0.01" value="' + escapeHtml(max) + '" inputmode="decimal"></div>' +
        '</div>' +
        '<div class="phab-tr-grade-preview">' + (preview || 'Обе границы обязательны: без них ограничения нет') + '</div>' +
        '<div class="phab-tr-field" style="margin-top:12px"><label for="phab-tr-reason">Причина изменения (минимум 10 символов)</label>' +
        '<textarea id="phab-tr-reason" data-tr-field="reason" maxlength="1000">' + escapeHtml(editor.reason) + '</textarea></div>' +
        '<div class="phab-tr-error" data-tr-editor-error>' + escapeHtml(editor.error || '') + '</div>' +
        '<div class="phab-tr-editor-actions">' +
        (editor.hasRule ? '<button type="button" class="phab-tr-btn danger" data-tr-editor-reset' + (canWriteTraining ? '' : ' disabled') + '>Снять ограничение</button>' : '') +
        '<button type="button" class="phab-tr-btn secondary" data-tr-editor-cancel>Отмена</button>' +
        '<button type="button" class="phab-tr-btn" data-tr-editor-save' + (editor.busy ? ' disabled' : '') + (canWriteTraining ? '' : ' disabled') + '>' + (editor.busy ? 'Сохраняем…' : 'Сохранить') + '</button>' +
        '</div></div></div>';
    }

    function renderCatalogStatus(overview) {
      var catalog = overview.catalog;
      var tone = catalog.source === 'LIVE' ? 'ok' : (catalog.source === 'CACHED' ? 'warn' : 'bad');
      var parts = [];
      if (state.refreshing) {
        parts.push('<strong>Обновляем каталог Viva…</strong>');
      } else {
        parts.push(catalog.fetchedAt
          ? '<strong>Последнее успешное обновление:</strong> ' + escapeHtml(formatTime(catalog.fetchedAt))
          : '<strong>Каталог ещё не обновлялся</strong>');
        if (catalog.source === 'CACHED') parts.push('показан сохранённый снимок — Viva недоступна');
        if (catalog.source === 'UNAVAILABLE') parts.push('сохранённые правила продолжают действовать');
        if (catalog.directionsReady === false) parts.push('список направлений не сохранён — нажмите «Обновить»');
      }
      if (state.refreshError) {
        parts.push('<span class="phab-tr-status-error">Ошибка обновления: ' + escapeHtml(state.refreshError) + '</span>');
      }
      return '<div class="phab-tr-status" data-tr-status data-tone="' + (state.refreshError ? 'bad' : tone) + '" role="status" aria-live="polite">' + parts.join(' · ') + '</div>';
    }

    function render() {
      var overview = state.overview;
      var header = '<div class="phab-tr-hero"><div><h2>Уровень → Ограничения тренировок</h2>' +
        '<p>Каноническая шкала ЦУП: 1–7 (D, D+, C, C+, B, B+, A). Ограничение задаётся отдельно для каждого направления внутри категории Viva. Границы включительные; новое направление без правила доступно всем. Ключ — устойчивая пара «категория + направление», переименование не меняет правило, а правило соседнего направления не применяется.</p></div>' +
        '<div class="phab-tr-chips">' +
        (overview ? '<span class="phab-tr-chip" data-tone="' + catalogTone(overview.catalog) + '">Каталог ' + escapeHtml(overview.catalog.source) + (overview.catalog.stale ? ' · устарел' : '') + '</span>' +
        '<span class="phab-tr-chip">Ревизия ' + Number(overview.revision) + '</span>' +
        '<span class="phab-tr-chip" data-tone="' + (overview.flags.guardEnabled ? 'ok' : 'warn') + '">' + escapeHtml(modeLabel(overview.flags)) + '</span>' : '') +
        '</div></div>';

      var body;
      if (state.loading && !overview) {
        body = '<div class="phab-tr-card"><div class="phab-tr-state">Загружаем типы и правила Viva…</div></div>';
      } else if (state.error && !overview) {
        body = '<div class="phab-tr-card"><div class="phab-tr-state"><strong>Не удалось загрузить ограничения</strong>' +
          escapeHtml(state.error) + '<div style="margin-top:12px"><button type="button" class="phab-tr-btn" data-tr-retry>Повторить</button></div></div></div>';
      } else if (overview) {
        var catalogWarning = overview.catalog.source !== 'LIVE'
          ? '<div class="phab-tr-card" style="margin-bottom:12px"><div class="phab-tr-state" style="text-align:left"><strong>Каталог типов Viva не обновлён</strong>' +
            escapeHtml(overview.catalog.errorCode || 'источник недоступен') +
            (overview.catalog.observedAt ? ' · последнее наблюдение ' + escapeHtml(formatTime(overview.catalog.observedAt)) : '') +
            '. Новые категории и направления могут отсутствовать в списке, но правила по сохранённым ID продолжают действовать.</div></div>'
          : (overview.catalog.directionsReady === false
            ? '<div class="phab-tr-card" style="margin-bottom:12px"><div class="phab-tr-state" style="text-align:left"><strong>Список направлений не сохранён</strong>' +
              'Снимок каталога создан до появления гранулярности по направлениям. Нажмите «Обновить», чтобы прочитать направления; ' +
              'сохранённые правила по ID не удаляются, а guard до обновления откажет в допуске по направлению.</div></div>'
            : '');
        var toolbar = '<div class="phab-tr-toolbar">' +
          '<label class="phab-tr-search"><input type="search" data-tr-search placeholder="Поиск по категории, направлению или ID" aria-label="Поиск категории, направления или ID" value="' + escapeHtml(state.search) + '"></label>' +
          '<select class="phab-tr-select" data-tr-filter aria-label="Фильтр типов">' +
          '<option value="all"' + (state.filter === 'all' ? ' selected' : '') + '>Все типы</option>' +
          '<option value="group"' + (state.filter === 'group' ? ' selected' : '') + '>Только GROUP</option>' +
          '<option value="restricted"' + (state.filter === 'restricted' ? ' selected' : '') + '>С ограничением</option>' +
          '<option value="unrestricted"' + (state.filter === 'unrestricted' ? ' selected' : '') + '>Без ограничения</option>' +
          '</select>' +
          '<button type="button" class="phab-tr-btn" data-tr-refresh-catalog aria-label="Обновить каталог типов Viva"' + (canWriteTraining && !state.refreshing && !state.loading ? '' : ' disabled') + (state.refreshing ? ' aria-busy="true"' : '') + '>' + (state.refreshing ? 'Обновляем…' : 'Обновить') + '</button>' +
          '<button type="button" class="phab-tr-btn secondary" data-tr-reload' + (state.refreshing ? ' disabled' : '') + '>Перечитать</button>' +
          '</div>';
        var table = '<div class="phab-tr-card">' + (state.loading ? '<div class="phab-tr-state">Обновляем…</div>' : renderRows()) + '</div>';
        body = catalogWarning + toolbar + renderCatalogStatus(overview) + table + renderAudit();
      } else {
        body = '';
      }

      var toast = state.toast ? '<div class="phab-tr-toast" role="status">' + escapeHtml(state.toast) + '</div>' : '';
      page.innerHTML = header + body + toast + renderEditor();
      bind();
    }


    function gameForm() {
      if (!state.game.form) {
        state.game.form = {
          mode: 'OFF',
          lowerOffset: '',
          upperOffset: '',
          reason: ''
        };
      }
      return state.game.form;
    }

    function gameFormFromOverview(overview) {
      return {
        mode: overview && overview.mode ? overview.mode : 'OFF',
        lowerOffset: overview && overview.corridor ? formatNumber(overview.corridor.lowerOffset) : '',
        upperOffset: overview && overview.corridor ? formatNumber(overview.corridor.upperOffset) : '',
        reason: ''
      };
    }

    function gamePreviewRange() {
      var form = gameForm();
      if (form.lowerOffset === '' || form.upperOffset === '') return null;
      var lower = Number(form.lowerOffset);
      var upper = Number(form.upperOffset);
      if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower < 0 || upper < 0 ||
          lower > GAME_CORRIDOR_MAX || upper > GAME_CORRIDOR_MAX) {
        return null;
      }
      return gameRange(Number(state.game.previewLevel), { lowerOffset: lower, upperOffset: upper });
    }

    function gamePreviewHtml() {
      var form = gameForm();
      if (form.lowerOffset === '' || form.upperOffset === '') {
        return '<strong>Укажите обе границы</strong><small>Нижняя и верхняя границы — от 0 до 6 уровней.</small>';
      }
      var range = gamePreviewRange();
      if (!range) {
        return '<strong>Проверьте границы</strong><small>Границы должны быть числами от 0 до 6, шкала 1–7.</small>';
      }
      var notes = [];
      if (range.clampedLower) notes.push('нижняя граница ограничена уровнем 1');
      if (range.clampedUpper) notes.push('верхняя граница ограничена уровнем 7');
      return '<strong>' + escapeHtml(gameRangeLabel(range)) + '</strong>' +
        '<small>Организатор ' + escapeHtml(formatNumber(range.organizerLevel)) +
        ': −' + escapeHtml(formatNumber(form.lowerOffset)) + ' / +' + escapeHtml(formatNumber(form.upperOffset)) +
        '; границы включительные' + (notes.length ? ' · ' + escapeHtml(notes.join('; ')) : '') +
        '. Это сетевой коридор: индивидуальное правило игры может быть только уже, но не шире.</small>';
    }

    function renderGameAudit() {
      var body;
      if (state.game.eventsLoading) {
        body = '<div class="phab-tr-state">Загружаем журнал…</div>';
      } else if (state.game.eventsError) {
        body = '<div class="phab-tr-state"><strong>Журнал недоступен</strong>' + escapeHtml(state.game.eventsError) + '</div>';
      } else if (!state.game.events.length) {
        body = '<div class="phab-tr-state"><strong>Изменений пока нет</strong>Журнал заполнится после первого сохранения настроек.</div>';
      } else {
        body = '<div class="phab-tr-audit-list">' + state.game.events.map(function (event) {
          var before = event.before
            ? event.before.mode + ', ' + corridorLabel(event.before.corridor)
            : 'настройки не заданы';
          var after = event.after.mode + ', ' + corridorLabel(event.after.corridor);
          var actor = event.actor && (event.actor.title || event.actor.login || event.actor.id) || 'неизвестно';
          return '<div class="phab-tr-audit-row">' +
            '<span class="phab-tr-audit-action">Настройки</span>' +
            '<div class="phab-tr-audit-body"><strong>Ревизия ' + Number(event.revisionBefore) + ' → ' +
            Number(event.revisionAfter) + ':</strong> ' + escapeHtml(before) + ' → ' + escapeHtml(after) +
            '<small>' + escapeHtml(actor) + ' · ' + escapeHtml(event.reason) + '</small></div>' +
            '<span class="phab-tr-audit-time">' + escapeHtml(formatTime(event.occurredAt)) + '</span>' +
            '</div>';
        }).join('') + '</div>';
        if (state.game.eventsBefore) {
          body += '<div style="padding:12px 16px"><button type="button" class="phab-tr-btn secondary" data-game-more-events>Показать ещё</button></div>';
        }
      }
      return '<section class="phab-tr-card phab-tr-audit"><div class="phab-tr-audit-head"><h3>Журнал изменений</h3>' +
        '<span class="phab-tr-hint">actor, время и причина без персональных данных</span></div>' + body + '</section>';
    }

    function renderGameSettings() {
      var form = gameForm();
      var meta = gameModeMeta(form.mode);
      var modes = GAME_MODES.map(function (mode) {
        return '<label><input type="radio" name="phab-game-mode" data-game-mode="' + mode.id + '"' +
          (form.mode === mode.id ? ' checked' : '') + '>' + escapeHtml(mode.title) + '</label>';
      }).join('');
      return '<div class="phab-tr-settings-grid">' +
        '<section class="phab-tr-card"><div class="phab-tr-settings-panel">' +
        '<h3>Глобальный переключатель</h3>' +
        '<p>Это существующий режим GAME. Отдельного флага ограничений игр нет; тренировки и турниры управляются независимо.</p>' +
        '<div class="phab-tr-segmented" role="radiogroup" aria-label="Режим ограничений игр">' + modes + '</div>' +
        '<div class="phab-tr-hint" data-game-mode-hint>' + escapeHtml(meta.hint) + '</div>' +
        '<div class="phab-tr-inline-note">OFF не удаляет сохранённые настройки и не отменяет подтверждённые участия. SHADOW считает решение, но не блокирует новую запись.</div>' +
        '</div></section>' +
        '<section class="phab-tr-card"><div class="phab-tr-settings-panel">' +
        '<h3>Сетевой коридор присоединения</h3>' +
        '<p>Единый коридор задаётся администраторами ЦУП на всю сеть PadlHub. Нижняя и верхняя границы ' +
        'отсчитываются от канонического уровня организатора. Например, −0.5 / +0.5 вокруг 4.0 даёт 3.5–4.5. ' +
        'Организатор не может расширить или отключить сетевое ограничение, а отдельной настройки по станциям нет.</p>' +
        '<div class="phab-tr-corridor-row">' +
        '<div class="phab-tr-field"><label for="phab-game-lower">Нижняя граница (−)</label>' +
        '<input id="phab-game-lower" data-game-lower type="number" min="0" max="6" step="0.01" value="' +
        escapeHtml(form.lowerOffset) + '" inputmode="decimal"></div>' +
        '<div class="phab-tr-field"><label for="phab-game-upper">Верхняя граница (+)</label>' +
        '<input id="phab-game-upper" data-game-upper type="number" min="0" max="6" step="0.01" value="' +
        escapeHtml(form.upperOffset) + '" inputmode="decimal"></div>' +
        '</div>' +
        '<div class="phab-tr-two" style="margin-top:12px">' +
        '<div class="phab-tr-field"><label for="phab-game-preview-level">Уровень организатора для предпросмотра</label>' +
        '<input id="phab-game-preview-level" data-game-preview-level type="number" min="1" max="7" step="0.01" value="' +
        escapeHtml(state.game.previewLevel) + '" inputmode="decimal"></div>' +
        '<div class="phab-tr-preview-box" data-game-preview-box>' + gamePreviewHtml() + '</div>' +
        '</div></div></section>' +
        '</div>' +
        '<section class="phab-tr-card" style="margin-top:12px"><div class="phab-tr-settings-panel">' +
        '<h3>Сохранение</h3>' +
        '<p>Переключатель и коридор сохраняются одной ревизией. ENFORCE требует заданного коридора: ' +
        'иначе ограничение выглядело бы включённым, но никого не ограничивало. OFF сохраняет настройку, но снимает запрет.</p>' +
        '<div class="phab-tr-field"><label for="phab-game-reason">Причина изменения (минимум 10 символов)</label>' +
        '<textarea id="phab-game-reason" data-game-reason maxlength="1000">' + escapeHtml(form.reason) + '</textarea></div>' +
        '<div class="phab-tr-error" data-game-error>' + escapeHtml(state.game.formError || '') + '</div>' +
        '<div class="phab-tr-editor-actions">' +
        '<button type="button" class="phab-tr-btn" data-game-save' +
        (state.game.saving ? ' disabled' : '') + (canWriteGames ? '' : ' disabled') + '>' +
        (state.game.saving ? 'Сохраняем…' : 'Сохранить настройки') + '</button>' +
        '</div></div></section>';
    }

    function renderGame() {
      var overview = state.game.overview;
      var header = '<div class="phab-tr-hero"><div><h2>Уровень → Ограничения игр</h2>' +
        '<p>Каноническая шкала ЦУП: 1–7 (D, D+, C, C+, B, B+, A). Коридор задаётся относительно уровня организатора и показывается в предпросмотре. Глобальный переключатель использует существующие GAME OFF/SHADOW/ENFORCE; ограничения тренировок и турниров не меняются.</p></div>' +
        '<div class="phab-tr-chips">' +
        (overview
          ? '<span class="phab-tr-chip" data-tone="' + (overview.mode === 'ENFORCE' ? 'ok' : overview.mode === 'SHADOW' ? 'warn' : '') + '">GAME ' + escapeHtml(overview.mode) + '</span>' +
            '<span class="phab-tr-chip">Ревизия ' + Number(overview.revision) + '</span>' +
            '<span class="phab-tr-chip">' + escapeHtml(corridorLabel(overview.corridor)) + '</span>' +
            (overview.modeSource === 'ENVIRONMENT'
              ? '<span class="phab-tr-chip" data-tone="warn">Источник: окружение</span>'
              : '<span class="phab-tr-chip" data-tone="ok">Источник: настройка ЦУП</span>') +
            (overview.flags && overview.flags.environmentModeValid === false
              ? '<span class="phab-tr-chip" data-tone="bad">ENV режим некорректен</span>'
              : '')
          : '') +
        '</div></div>';

      var body;
      if (state.game.loading && !overview) {
        body = '<div class="phab-tr-card"><div class="phab-tr-state">Загружаем настройки ограничений игр…</div></div>';
      } else if (state.game.error && !overview) {
        body = '<div class="phab-tr-card"><div class="phab-tr-state"><strong>Не удалось загрузить настройки</strong>' +
          escapeHtml(state.game.error) + '<div style="margin-top:12px"><button type="button" class="phab-tr-btn" data-game-retry>Повторить</button></div></div></div>';
      } else if (overview) {
        body = '<div class="phab-tr-status" role="status">' +
          '<strong>Коридор — обязательное сетевое правило (LEVEL-D04).</strong> ' +
          'Он задаётся администраторами ЦУП на всю сеть и применяется сервером; организатор не может его расширить или отключить. ' +
          'При ENFORCE индивидуальное правило игры может только дополнительно сузить диапазон. ' +
          'Ограничения тренировок и турниров независимы.</div>' +
          (state.game.loading ? '<div class="phab-tr-status" role="status">Обновляем…</div>' : '') +
          renderGameSettings() + renderGameAudit();
      } else {
        body = '';
      }
      var toast = state.toast ? '<div class="phab-tr-toast" role="status">' + escapeHtml(state.toast) + '</div>' : '';
      gamePage.innerHTML = header + body + toast;
      bindGame();
    }

    function updateGamePreview() {
      var box = gamePage.querySelector('[data-game-preview-box]');
      if (box) box.innerHTML = gamePreviewHtml();
      var hint = gamePage.querySelector('[data-game-mode-hint]');
      if (hint) hint.textContent = gameModeMeta(gameForm().mode).hint;
    }

    function bindGame() {
      var retry = gamePage.querySelector('[data-game-retry]');
      if (retry) retry.addEventListener('click', function () { void loadGame(false); });
      var more = gamePage.querySelector('[data-game-more-events]');
      if (more) more.addEventListener('click', function () { void loadGameEvents(true); });
      Array.prototype.forEach.call(gamePage.querySelectorAll('[data-game-mode]'), function (input) {
        input.addEventListener('change', function () {
          if (!input.checked) return;
          gameForm().mode = input.getAttribute('data-game-mode');
          updateGamePreview();
        });
      });
      Array.prototype.forEach.call(gamePage.querySelectorAll('[data-game-lower],[data-game-upper]'), function (input) {
        input.addEventListener('input', function () {
          if (input.hasAttribute('data-game-lower')) gameForm().lowerOffset = input.value;
          else gameForm().upperOffset = input.value;
          updateGamePreview();
        });
      });
      var previewLevel = gamePage.querySelector('[data-game-preview-level]');
      if (previewLevel) previewLevel.addEventListener('input', function () {
        state.game.previewLevel = previewLevel.value;
        updateGamePreview();
      });
      var reason = gamePage.querySelector('[data-game-reason]');
      if (reason) reason.addEventListener('input', function () {
        gameForm().reason = reason.value;
      });
      var save = gamePage.querySelector('[data-game-save]');
      if (save) save.addEventListener('click', function () { void saveGame(); });
    }

    function gameFormError(message) {
      state.game.formError = message || '';
      var node = gamePage.querySelector('[data-game-error]');
      if (node) node.textContent = state.game.formError;
    }

    function validateGameForm() {
      var form = gameForm();
      if (!GAME_MODES.some(function (mode) { return mode.id === form.mode; })) return 'Выберите режим ограничений игр';
      var hasCorridor = form.lowerOffset !== '' || form.upperOffset !== '';
      if (hasCorridor) {
        if (form.lowerOffset === '' || form.upperOffset === '') return 'Укажите обе границы коридора';
        var lower = Number(form.lowerOffset);
        var upper = Number(form.upperOffset);
        if (!Number.isFinite(lower) || !Number.isFinite(upper)) return 'Границы коридора должны быть числами';
        if (lower < 0 || upper < 0 || lower > GAME_CORRIDOR_MAX || upper > GAME_CORRIDOR_MAX) {
          return 'Границы коридора должны быть в диапазоне 0–6';
        }
      }
      // LEVEL-D04: ENFORCE without a corridor would be a silent bypass.
      if (form.mode === 'ENFORCE' && !hasCorridor) return 'Для режима ENFORCE задайте сетевой коридор';
      if (String(form.reason || '').trim().length < 10) return 'Причина должна содержать минимум 10 символов';
      return '';
    }

    async function saveGame() {
      if (state.game.saving) return;
      var invalid = validateGameForm();
      if (invalid) { gameFormError(invalid); return; }
      var form = gameForm();
      state.game.saving = true;
      state.game.formError = '';
      var save = gamePage.querySelector('[data-game-save]');
      if (save) { save.disabled = true; save.textContent = 'Сохраняем…'; }
      var overview = state.game.overview;
      try {
        await apiRequest('/admin/game-restrictions', {
          method: 'PUT',
          body: {
            mode: form.mode,
            corridor: form.lowerOffset !== '' && form.upperOffset !== ''
              ? { lowerOffset: Number(form.lowerOffset), upperOffset: Number(form.upperOffset) }
              : null,
            expectedRevision: overview ? Number(overview.revision) : 0,
            idempotencyKey: randomKey(),
            reason: String(form.reason).trim()
          }
        });
        state.game.saving = false;
        await loadGame(true);
        showToast('Настройки ограничений игр сохранены');
      } catch (error) {
        state.game.saving = false;
        if (error && error.status === 409 && error.code === 'GAME_RESTRICTIONS_REVISION_CONFLICT') {
          // Keep the user's draft. Reloading the form here would silently discard
          // the edit, and a second click would submit the server state as "saved".
          try {
            state.game.overview = await apiRequest('/admin/game-restrictions');
          } catch (_reloadError) {
            // Keep the old revision; the next save will surface the conflict again.
          }
          state.game.formError = 'Настройки изменились параллельно. Черновик сохранён; проверьте данные и сохраните ещё раз.';
          showToast('Настройки изменились параллельно — черновик не отправлен');
          return;
        }
        gameFormError(error && error.message ? error.message : 'Не удалось сохранить настройки');
        if (save) { save.disabled = false; save.textContent = 'Сохранить настройки'; }
      }
    }

    async function loadGame(silent) {
      if (state.game.loading) return;
      state.game.loading = true;
      state.game.error = '';
      if (!silent) renderGame();
      try {
        var overview = await apiRequest('/admin/game-restrictions');
        state.game.overview = overview;
        state.game.loaded = true;
        state.game.form = gameFormFromOverview(overview);
        state.game.formError = '';
      } catch (error) {
        state.game.error = error && error.message ? error.message : 'Не удалось загрузить настройки';
      } finally {
        state.game.loading = false;
        renderGame();
      }
      if (state.game.overview) await loadGameEvents(false);
    }

    async function loadGameEvents(append) {
      if (state.game.eventsLoading) return;
      state.game.eventsLoading = true;
      state.game.eventsError = '';
      if (!append) {
        state.game.events = [];
        state.game.eventsBefore = null;
      }
      try {
        var query = '?limit=' + EVENT_LIMIT +
          (append && state.game.eventsBefore ? '&before=' + encodeURIComponent(state.game.eventsBefore) : '');
        var result = await apiRequest('/admin/game-restrictions/events' + query);
        state.game.events = append ? state.game.events.concat(result.items || []) : (result.items || []);
        state.game.eventsBefore = result.nextBefore || null;
      } catch (error) {
        state.game.eventsError = error && error.message ? error.message : 'Не удалось загрузить журнал';
      } finally {
        state.game.eventsLoading = false;
        renderGame();
      }
    }

    function bind() {
      var search = page.querySelector('[data-tr-search]');
      if (search) {
        search.addEventListener('input', function () {
          state.search = search.value;
          var table = page.querySelector('.phab-tr-table');
          var card = table && table.closest('.phab-tr-card');
          if (card) card.innerHTML = renderRows();
          bindRowActions();
        });
      }
      var filter = page.querySelector('[data-tr-filter]');
      if (filter) {
        filter.addEventListener('change', function () {
          state.filter = filter.value;
          render();
        });
      }
      var retry = page.querySelector('[data-tr-retry]');
      if (retry) retry.addEventListener('click', function () { void loadOverview(false); });
      var reload = page.querySelector('[data-tr-reload]');
      if (reload) reload.addEventListener('click', function () { void loadOverview(false); });
      var refreshCatalog = page.querySelector('[data-tr-refresh-catalog]');
      if (refreshCatalog) refreshCatalog.addEventListener('click', function () {
        if (!canWriteTraining || state.refreshing) return;
        void refreshCatalogAction();
      });
      var more = page.querySelector('[data-tr-more-events]');
      if (more) more.addEventListener('click', function () { void loadEvents(true); });
      bindRowActions();

      var modal = page.querySelector('[data-tr-modal]');
      if (modal) {
        modal.addEventListener('click', function (event) {
          if (event.target === modal || event.target.closest('[data-tr-editor-cancel]')) {
            closeEditor();
          }
        });
        Array.prototype.forEach.call(modal.querySelectorAll('[data-tr-field]'), function (input) {
          input.addEventListener('input', function () {
            var field = input.getAttribute('data-tr-field');
            state.editor[field] = input.value;
            if (field === 'min' || field === 'max') updateEditorPreview();
          });
        });
        var save = modal.querySelector('[data-tr-editor-save]');
        if (save) save.addEventListener('click', function () { void saveEditor(); });
        var reset = modal.querySelector('[data-tr-editor-reset]');
        if (reset) reset.addEventListener('click', function () { void resetFromEditor(); });
        var first = modal.querySelector('[data-tr-field="min"]');
        if (first) first.focus();
      }
    }

    function bindRowActions() {
      Array.prototype.forEach.call(page.querySelectorAll('[data-tr-toggle]'), function (button) {
        button.addEventListener('click', function () {
          var typeId = Number(button.getAttribute('data-tr-toggle'));
          state.expanded[typeId] = !state.expanded[typeId];
          render();
        });
      });
      Array.prototype.forEach.call(page.querySelectorAll('[data-tr-edit-direction]'), function (button) {
        button.addEventListener('click', function () {
          var pair = String(button.getAttribute('data-tr-edit-direction')).split(':');
          openEditor(Number(pair[0]), Number(pair[1]));
        });
      });
      Array.prototype.forEach.call(page.querySelectorAll('[data-tr-reset-direction]'), function (button) {
        button.addEventListener('click', function () {
          var pair = String(button.getAttribute('data-tr-reset-direction')).split(':');
          void resetDirection(Number(pair[0]), Number(pair[1]));
        });
      });
    }

    function updateEditorPreview() {
      var preview = page.querySelector('.phab-tr-grade-preview');
      if (!preview || !state.editor) return;
      var minValue = Number(state.editor.min);
      var maxValue = Number(state.editor.max);
      if (state.editor.min === '' || state.editor.max === '' || !Number.isFinite(minValue) || !Number.isFinite(maxValue)) {
        preview.textContent = 'Обе границы обязательны: без них ограничения нет';
        return;
      }
      preview.textContent = 'Диапазон: ' + gradeFor(minValue) + ' — ' + gradeFor(maxValue) + ' (включительно)';
    }

    function typeById(typeId) {
      if (!state.overview) return null;
      return state.overview.types.find(function (type) { return type.typeId === typeId; }) || null;
    }

    function openEditor(typeId, directionId) {
      var type = typeById(typeId);
      var direction = directionById(type, directionId);
      if (!type || !direction || !direction.catalogued || direction.deleted) return;
      lastFocus = document.activeElement;
      state.expanded[type.typeId] = true;
      state.editor = {
        typeId: type.typeId,
        directionId: direction.directionId,
        categoryName: type.name,
        name: direction.name,
        hasRule: Boolean(direction.rule),
        min: direction.rule ? formatNumber(direction.rule.minLevel) : '',
        max: direction.rule ? formatNumber(direction.rule.maxLevel) : '',
        reason: '',
        error: '',
        busy: false
      };
      render();
      void loadEventsForType(type.typeId, direction.directionId);
    }

    function closeEditor() {
      state.editor = null;
      state.eventsDirectionId = null;
      render();
      if (state.eventsTypeId) void loadEvents(false);
      if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
    }

    function editorError(message) {
      if (!state.editor) return;
      state.editor.error = message || '';
      state.editor.busy = false;
      var errorNode = page.querySelector('[data-tr-editor-error]');
      if (errorNode) errorNode.textContent = state.editor.error;
      var save = page.querySelector('[data-tr-editor-save]');
      if (save) { save.disabled = false; save.textContent = 'Сохранить'; }
      var reset = page.querySelector('[data-tr-editor-reset]');
      if (reset) reset.disabled = false;
    }

    function validateEditor() {
      if (!state.editor) return 'Редактор закрыт';
      var minValue = Number(state.editor.min);
      var maxValue = Number(state.editor.max);
      if (state.editor.min === '' || state.editor.max === '') return 'Укажите обе границы диапазона';
      if (!Number.isFinite(minValue) || !Number.isFinite(maxValue)) return 'Уровень должен быть числом';
      if (minValue < 1 || minValue > 7 || maxValue < 1 || maxValue > 7) return 'Уровень должен быть в диапазоне 1–7';
      if (minValue > maxValue) return 'Минимальный уровень не может быть больше максимального';
      if (String(state.editor.reason || '').trim().length < 10) return 'Причина должна содержать минимум 10 символов';
      return '';
    }

    async function saveEditor() {
      if (!state.editor || state.editor.busy) return;
      var invalid = validateEditor();
      if (invalid) { editorError(invalid); return; }
      state.editor.busy = true;
      var save = page.querySelector('[data-tr-editor-save]');
      if (save) { save.disabled = true; save.textContent = 'Сохраняем…'; }
      var overview = state.overview;
      try {
        await apiRequest('/admin/training-restrictions/' + state.editor.typeId +
          '/directions/' + state.editor.directionId, {
          method: 'PUT',
          body: {
            minLevel: Number(state.editor.min),
            maxLevel: Number(state.editor.max),
            expectedRevision: overview ? Number(overview.revision) : 0,
            idempotencyKey: randomKey(),
            reason: String(state.editor.reason).trim()
          }
        });
        state.editor = null;
        state.eventsDirectionId = null;
        await loadOverview(true);
        showToast('Ограничение сохранено');
      } catch (error) {
        if (error && error.status === 409 && error.code === 'TRAINING_RULE_REVISION_CONFLICT') {
          state.editor = null;
          await loadOverview(true);
          showToast('Правила изменились параллельно — данные обновлены, повторите сохранение');
          return;
        }
        editorError(error && error.message ? error.message : 'Не удалось сохранить ограничение');
      }
    }

    async function resetFromEditor() {
      if (!state.editor || !canWriteTraining) return;
      await resetDirection(
        state.editor.typeId,
        state.editor.directionId,
        String(state.editor.reason || '').trim()
      );
    }

    async function resetDirection(typeId, directionId, reasonFromEditor) {
      var type = typeById(typeId);
      var direction = directionById(type, directionId);
      if (!type || !direction || !direction.rule) return;
      var reason = reasonFromEditor && reasonFromEditor.length >= 10
        ? reasonFromEditor
        : window.prompt('Причина снятия ограничения (минимум 10 символов)');
      if (!reason || reason.trim().length < 10) return;
      var confirmed = window.confirm('Снять ограничение уровня для направления «' + direction.name +
        '» категории «' + type.name + '»? Соседние направления не изменятся, новые записи на это направление станут доступны всем уровням.');
      if (!confirmed) return;
      var overview = state.overview;
      try {
        await apiRequest('/admin/training-restrictions/' + typeId + '/directions/' + directionId, {
          method: 'DELETE',
          body: {
            expectedRevision: overview ? Number(overview.revision) : 0,
            idempotencyKey: randomKey(),
            reason: reason.trim()
          }
        });
        state.editor = null;
        state.eventsDirectionId = null;
        await loadOverview(true);
        showToast('Ограничение направления снято');
      } catch (error) {
        if (error && error.status === 409 && error.code === 'TRAINING_RULE_REVISION_CONFLICT') {
          state.editor = null;
          await loadOverview(true);
          showToast('Правила изменились параллельно — данные обновлены, повторите');
          return;
        }
        if (state.editor) editorError(error && error.message ? error.message : 'Не удалось снять ограничение');
        else showToast(error && error.message ? error.message : 'Не удалось снять ограничение');
      }
    }

    async function loadOverview(silent) {
      if (state.refreshRequest) {
        if (!silent) return;
        await state.refreshRequest.catch(function () {});
      }
      if (state.loading) return;
      state.loading = true;
      state.error = '';
      if (!silent) render();
      try {
        var overview = await apiRequest('/admin/training-restrictions');
        state.overview = overview;
        state.loaded = true;
        state.error = '';
        state.refreshError = '';
        (overview.types || []).forEach(function (type) {
          if (state.expanded[type.typeId] === undefined &&
              (type.restrictedDirectionCount > 0 || Boolean(type.legacyRule))) {
            state.expanded[type.typeId] = true;
          }
        });
      } catch (error) {
        state.error = error && error.message ? error.message : 'Не удалось загрузить ограничения';
      } finally {
        state.loading = false;
        render();
      }
      if (state.overview) {
        await loadEvents(false);
      }
    }

    async function refreshCatalogAction() {
      if (!canWriteTraining || state.refreshing || state.loading) return;
      // The refresh only re-reads the catalogue and the persisted rules: an error here
      // must never clear state.overview, so saved ranges stay visible and intact.
      state.refreshing = true;
      state.refreshError = '';
      render();
      try {
        state.refreshRequest = apiRequest('/admin/training-restrictions/catalog/refresh', { method: 'POST', body: {} });
        var overview = await state.refreshRequest;
        state.overview = overview;
        state.loaded = true;
        state.error = '';
        state.refreshError = '';
        showToast(overview.catalog.source === 'LIVE'
          ? 'Каталог Viva обновлён'
          : overview.catalog.source === 'CACHED'
            ? 'Viva недоступна — показан сохранённый каталог, правила сохранены'
            : 'Viva недоступна — каталог не получен, правила сохранены');
      } catch (error) {
        state.refreshError = error && error.message ? error.message : 'Не удалось обновить каталог';
        showToast(state.refreshError);
      } finally {
        state.refreshRequest = null;
        state.refreshing = false;
        render();
      }
      if (state.overview) await loadEvents(false);
    }

    async function loadEventsForType(typeId, directionId) {
      state.eventsTypeId = typeId;
      state.eventsDirectionId = directionId || null;
      state.events = [];
      state.eventsBefore = null;
      await loadEvents(false);
      if (state.editor && state.editor.typeId === typeId &&
          state.editor.directionId === directionId) render();
    }

    async function loadEvents(append) {
      if (state.eventsLoading) return;
      state.eventsLoading = true;
      state.eventsError = '';
      if (!append) {
        state.events = [];
        state.eventsBefore = null;
      }
      try {
        var query = '?limit=' + EVENT_LIMIT + (state.eventsTypeId ? '&typeId=' + state.eventsTypeId : '') +
          (state.eventsDirectionId ? '&directionId=' + state.eventsDirectionId : '') +
          (append && state.eventsBefore ? '&before=' + encodeURIComponent(state.eventsBefore) : '');
        var result = await apiRequest('/admin/training-restrictions/events' + query);
        state.events = append ? state.events.concat(result.items || []) : (result.items || []);
        state.eventsBefore = result.nextBefore || null;
      } catch (error) {
        state.eventsError = error && error.message ? error.message : 'Не удалось загрузить журнал';
      } finally {
        state.eventsLoading = false;
        render();
      }
    }

    render();
  }

  function start() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { mount(0); });
    } else {
      mount(0);
    }
  }

  start();
})();
