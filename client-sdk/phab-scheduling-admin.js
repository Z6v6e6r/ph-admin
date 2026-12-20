(function () {
  'use strict';

  var MOUNT_RETRY_MS = 50;
  var MAX_MOUNT_ATTEMPTS = 400;
  var POLL_MS = 15000;
  var STYLE_ID = 'phab-scheduling-admin-style';

  var TYPE_META = {
    COURT_RENTAL: { label: 'Аренда корта', tone: 'rental', group: 'rental' },
    OPEN_GAME: { label: 'Открытая игра', tone: 'game', group: 'game' },
    PERSONAL_TRAINING: { label: 'Персональная тренировка', tone: 'training', group: 'training' },
    GROUP_TRAINING: { label: 'Групповая тренировка', tone: 'training', group: 'training' },
    TOURNAMENT: { label: 'Турнир', tone: 'tournament', group: 'tournament' },
    TECHNICAL_CLOSURE: { label: 'Техническое закрытие', tone: 'closure', group: 'closure' }
  };

  var PAYMENT_META = {
    PAID: 'Оплачено',
    PARTIAL: 'Частичная оплата',
    UNPAID: 'Не оплачено',
    FREE: 'Без оплаты'
  };

  if (window.__PHAB_SCHEDULING_ADMIN_BOOTSTRAPPED__) return;
  window.__PHAB_SCHEDULING_ADMIN_BOOTSTRAPPED__ = true;

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatTime(minute) {
    var total = Math.max(0, Math.min(1440, Math.round(Number(minute) || 0)));
    return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
  }

  function formatRange(startMinute, durationMinutes) {
    return formatTime(startMinute) + '–' + formatTime(startMinute + durationMinutes);
  }

  function todayMoscow() {
    try {
      var parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Moscow',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(new Date());
      var map = {};
      parts.forEach(function (part) { map[part.type] = part.value; });
      if (map.year && map.month && map.day) return map.year + '-' + map.month + '-' + map.day;
    } catch (_error) {
      // fall back to local calendar date
    }
    var now = new Date();
    return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
  }

  function moscowNowMinute() {
    try {
      var parts = new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Europe/Moscow',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(new Date());
      var map = {};
      parts.forEach(function (part) { map[part.type] = part.value; });
      var hours = Number(map.hour || 0) % 24;
      var minutes = Number(map.minute || 0);
      if (Number.isFinite(hours) && Number.isFinite(minutes)) return hours * 60 + minutes;
    } catch (_error) {
      // fall back to local clock
    }
    var now = new Date();
    return now.getHours() * 60 + now.getMinutes();
  }

  function addDays(date, delta) {
    var parts = String(date || todayMoscow()).split('-').map(Number);
    var value = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1, parts[2] || 1));
    value.setUTCDate(value.getUTCDate() + delta);
    return value.toISOString().slice(0, 10);
  }

  function formatDateLabel(date) {
    var parts = String(date || '').split('-').map(Number);
    if (parts.length !== 3) return String(date || '');
    var value = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12));
    try {
      return value.toLocaleDateString('ru-RU', {
        weekday: 'short',
        day: 'numeric',
        month: 'long',
        timeZone: 'UTC'
      }).replace('.', '');
    } catch (_error) {
      return String(date || '');
    }
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    var value = new Date(iso);
    if (Number.isNaN(value.getTime())) return String(iso);
    try {
      return value.toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (_error) {
      return value.toLocaleString('ru-RU');
    }
  }

  function randomKey() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (_error) {
      // fall through
    }
    return 'sch-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  function typeMeta(type) {
    return TYPE_META[type] || { label: String(type || 'Событие'), tone: 'rental', group: 'other' };
  }

  function paymentLabel(value) {
    return PAYMENT_META[value] || String(value || '—');
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#phab-schedule-section{flex:1 1 auto;min-height:0;overflow:auto;-webkit-overflow-scrolling:touch}',
      '.phab-sch{--sch-wine:#330020;--sch-line:rgba(51,0,32,.14);--sch-soft:rgba(51,0,32,.055);--sch-card:rgba(255,255,255,.94);color:#330020;font-family:"Manrope","Helvetica Neue",sans-serif;display:flex;flex-direction:column;gap:12px;min-height:0;padding-bottom:24px}',
      '.phab-sch button,.phab-sch select,.phab-sch input,.phab-sch textarea{font:inherit;color:inherit}',
      '.phab-sch button{cursor:pointer}',
      '.phab-sch-command{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--sch-line);border-radius:18px;background:radial-gradient(circle at 92% 0,rgba(221,200,252,.42),transparent 36%),linear-gradient(135deg,rgba(255,255,255,.96),rgba(182,253,255,.2));box-shadow:0 10px 26px rgba(51,0,32,.07)}',
      '.phab-sch-command-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.phab-sch-title{display:flex;flex-direction:column;line-height:1.15;margin-right:8px}',
      '.phab-sch-title span{font-size:10px;font-weight:800;letter-spacing:.1em;color:rgba(51,0,32,.55)}',
      '.phab-sch-title strong{font-family:"Unbounded","Manrope",sans-serif;font-size:16px;font-weight:800}',
      '.phab-sch-spacer{flex:1 1 auto}',
      '.phab-sch-mode{display:inline-flex;gap:2px;padding:3px;border-radius:999px;background:rgba(51,0,32,.08)}',
      '.phab-sch-mode button{border:0;background:transparent;border-radius:999px;padding:7px 12px;font-size:11px;font-weight:800;font-family:"Unbounded","Manrope",sans-serif}',
      '.phab-sch-mode button.is-active{background:#330020;color:#fff}',
      '.phab-sch-mode b{font-weight:800}',
      '.phab-sch-date-nav{display:flex;align-items:center;gap:4px}',
      '.phab-sch-date-nav button,.phab-sch-btn{border:1px solid rgba(51,0,32,.18);background:rgba(255,255,255,.86);border-radius:10px;padding:8px 11px;font-size:12px;font-weight:700}',
      '.phab-sch-date-nav input[type="date"]{border:1px solid rgba(51,0,32,.16);background:#fff;border-radius:10px;padding:7px 9px;font-size:12px;font-weight:700}',
      '.phab-sch-btn:hover:not(:disabled){border-color:rgba(51,0,32,.36)}',
      '.phab-sch-btn:disabled{opacity:.5;cursor:default}',
      '.phab-sch-btn.is-primary{background:#330020;border-color:#330020;color:#fff}',
      '.phab-sch-btn.is-danger{background:#8f1f1f;border-color:#8f1f1f;color:#fff}',
      '.phab-sch-btn.is-active{background:rgba(51,0,32,.1);border-color:rgba(51,0,32,.34)}',
      '.phab-sch-field{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:700;color:rgba(51,0,32,.7)}',
      '.phab-sch-field select,.phab-sch-field input{border:1px solid rgba(51,0,32,.16);background:#fff;border-radius:10px;padding:8px 10px;font-size:12px;font-weight:600;min-width:0}',
      '.phab-sch-search{flex:1 1 190px;min-width:150px;display:flex;align-items:center;gap:6px;border:1px solid rgba(51,0,32,.16);background:#fff;border-radius:10px;padding:0 10px}',
      '.phab-sch-search input{border:0;outline:0;background:transparent;padding:8px 0;flex:1;font-size:12px}',
      '.phab-sch-status{font-size:11px;font-weight:600;color:rgba(51,0,32,.6);white-space:nowrap}',
      '.phab-sch-status.is-error{color:#8f1f1f}',
      '.phab-sch-kpis{display:flex;gap:8px;align-items:stretch;flex-wrap:wrap}',
      '.phab-sch-kpi{display:flex;flex-direction:column;gap:2px;align-items:flex-start;border:1px solid var(--sch-line);background:var(--sch-card);border-radius:14px;padding:10px 13px;text-align:left;min-width:150px}',
      '.phab-sch-kpi strong{font-size:12px;font-weight:800}',
      '.phab-sch-kpi span{font-size:10px;line-height:1.35;color:rgba(51,0,32,.62)}',
      '.phab-sch-kpi.is-warning{border-color:rgba(190,40,40,.35);background:rgba(255,235,235,.9)}',
      '.phab-sch-kpi.is-static{cursor:default;min-width:0}',
      '.phab-sch-fresh{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:rgba(51,0,32,.6);padding:0 4px}',
      '.phab-sch-fresh i{width:7px;height:7px;border-radius:50%;background:#3fa56b;display:inline-block}',
      '.phab-sch-fresh.is-stale i{background:#c88a1a}',
      '.phab-sch-workspace{display:grid;grid-template-columns:minmax(0,1fr) 370px;gap:12px;align-items:start;min-height:0}',
      '.phab-sch-board{min-width:0;border:1px solid var(--sch-line);border-radius:18px;background:var(--sch-card);box-shadow:0 10px 26px rgba(51,0,32,.07);overflow:hidden}',
      '.phab-sch-empty{padding:14px 16px;border-bottom:1px solid var(--sch-line);font-size:12px;color:rgba(51,0,32,.68);display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}',
      '.phab-sch-grid-scroll{overflow:auto;max-height:min(70vh,760px);min-height:440px}',
      '.phab-sch-grid{display:grid;min-width:100%;position:relative}',
      '.phab-sch-corner,.phab-sch-court-head{position:sticky;top:0;z-index:3;background:rgba(255,255,255,.97);border-bottom:1px solid var(--sch-line);padding:9px 8px;text-align:left;font-size:11px;font-weight:800}',
      '.phab-sch-corner{grid-column:1;left:0;z-index:4;color:rgba(51,0,32,.55);font-size:10px;line-height:1.3}',
      '.phab-sch-corner small{display:block;font-weight:600}',
      '.phab-sch-court-head strong{display:block;font-size:11px;font-weight:800}',
      '.phab-sch-court-head small{display:block;margin-top:2px;font-size:9px;font-weight:600;color:rgba(51,0,32,.55)}',
      '.phab-sch-time-axis{position:relative;border-right:1px solid var(--sch-line)}',
      '.phab-sch-time-label{position:absolute;right:6px;font-size:9px;font-weight:700;color:rgba(51,0,32,.5);transform:translateY(-50%)}',
      '.phab-sch-col{position:relative;border-right:1px solid rgba(51,0,32,.08);background-image:repeating-linear-gradient(to bottom,transparent 0,transparent calc(var(--slot-h) - 1px),rgba(51,0,32,.075) calc(var(--slot-h) - 1px),rgba(51,0,32,.075) var(--slot-h))}',
      '.phab-sch-col:last-child{border-right:0}',
      '.phab-sch-not-offered{position:absolute;left:0;right:0;pointer-events:none;background:repeating-linear-gradient(135deg,rgba(86,57,79,.04) 0 6px,rgba(86,57,79,.09) 6px 8px)}',
      '.phab-sch-event{position:absolute;left:3px;right:3px;border:1px solid rgba(51,0,32,.16);border-left:4px solid #2f7f83;border-radius:8px;padding:4px 6px;text-align:left;background:#e7f7f7;color:#142d2f;overflow:hidden;display:flex;flex-direction:column;gap:2px;box-shadow:0 2px 6px rgba(51,0,32,.08);z-index:2}',
      '.phab-sch-event:hover{border-color:rgba(51,0,32,.4)}',
      '.phab-sch-event.is-training{background:#f1e8fb;border-left-color:#8055b6;color:#2b1745}',
      '.phab-sch-event.is-tournament{background:#e7dcf9;border-left-color:#5b2b9e;color:#25113d}',
      '.phab-sch-event.is-closure{background:repeating-linear-gradient(135deg,rgba(51,0,32,.07) 0 6px,rgba(255,255,255,.8) 6px 12px);border-left-color:#8a6b12;color:#3a2c04}',
      '.phab-sch-event.is-rental{background:#e2ecff;border-left-color:#3865b5;color:#142444}',
      '.phab-sch-event.is-lunda{background:#eee9ff;border-left-color:#6b49b8;color:#36216c}',
      '.phab-sch-event.is-lunda.is-closure{background:repeating-linear-gradient(135deg,#f4f1ff 0 7px,#e6def9 7px 10px)}',
      '.phab-sch-event.is-paired{right:calc(50% + 1px)}.phab-sch-event.is-paired.is-lunda{left:calc(50% + 1px);right:3px}',
      '.phab-sch-event.is-viva{background:#e2f5ee;border-left-color:#12785a;color:#104736}',
      '.phab-sch-event.is-viva.is-closure{background:repeating-linear-gradient(135deg,#edf0f3 0 7px,#e3e7ec 7px 10px);border-left-color:#667085;color:#344054}',
      '.phab-sch-event.is-viva.is-overlap{background:#fff0eb;border-left-color:#bd4331;color:#852718}',
      '.phab-sch-col .phab-sch-not-offered.is-unavailable{background:rgba(255,195,77,.18)}',
      '.phab-sch-col .phab-sch-not-offered.is-offered{background:rgba(224,246,255,.55);box-shadow:inset 3px 0 #4087a8}',
      '.phab-sch-event.is-overlap{background:#fff0eb;border-left-color:#bd4331;color:#852718}',
      '.phab-sch-viva-note{font-size:12px;line-height:1.55;color:#593549;margin:0}',
      '.phab-sch-viva-note.is-error{color:#932918;font-weight:700}',
      '.phab-sch-grid.is-viva-grid .phab-sch-now{z-index:1;opacity:.65}',
      '.phab-sch-grid.is-viva-grid .phab-sch-now span{display:none}',
      '.phab-sch-grid.is-viva-grid .phab-sch-time-label:first-child{transform:none}',
      '.phab-sch-grid.is-viva-grid .phab-sch-event-title{font-size:11px}',
      '.phab-sch-grid.is-viva-grid .phab-sch-event:not(.is-short) .phab-sch-event-title{white-space:normal;overflow-wrap:anywhere}',
      '.phab-sch-offers{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:12px;line-height:1.45;margin:6px 0 0}.phab-sch-offers dd{margin:0;text-align:right;font-weight:650}',
      '.phab-sch-grid.is-viva-grid .phab-sch-event-time{font-size:10px}',
      '.phab-sch-grid.is-viva-grid .phab-sch-event.is-short{padding:2px 5px;gap:0}',
      '.phab-sch-grid.is-unknown .phab-sch-col{background-color:#f6f1f3;background-image:repeating-linear-gradient(135deg,transparent 0 7px,rgba(51,0,32,.035) 7px 10px)}',
      '.phab-sch-event.has-issue{border-color:rgba(170,30,45,.55);box-shadow:0 0 0 1px rgba(170,30,45,.16),0 2px 6px rgba(51,0,32,.08)}',
      '.phab-sch-event.is-selected{outline:2px solid #330020;outline-offset:1px}',
      '.phab-sch-event-time{font-size:9px;font-weight:800;line-height:1.1;opacity:.78}',
      '.phab-sch-event-title{font-size:10px;font-weight:800;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.phab-sch-event-meta{font-size:9px;line-height:1.25;opacity:.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.phab-sch-event-issue{font-size:9px;font-weight:800;color:#9a1b2b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.phab-sch-event.is-short .phab-sch-event-meta,.phab-sch-event.is-short .phab-sch-event-issue{display:none}',
      '.phab-sch-now{position:absolute;left:0;right:0;height:0;border-top:2px solid #d23b4d;z-index:5;pointer-events:none}',
      '.phab-sch-now span{position:absolute;left:2px;top:-14px;font-size:9px;font-weight:800;color:#b32235;background:#fff;padding:1px 3px;border-radius:3px}',
      '.phab-sch-drawer{border:1px solid var(--sch-line);border-radius:18px;background:var(--sch-card);box-shadow:0 10px 26px rgba(51,0,32,.07);padding:14px;display:flex;flex-direction:column;gap:12px;min-height:220px;max-height:min(78vh,820px);overflow:auto;position:sticky;top:0}',
      '.phab-sch-drawer-empty{padding:22px 8px;text-align:center;color:rgba(51,0,32,.55);font-size:12px;line-height:1.45}',
      '.phab-sch-drawer-empty strong{display:block;font-size:13px;color:#330020;margin-bottom:4px}',
      '.phab-sch-drawer-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}',
      '.phab-sch-kicker{margin:0 0 4px;font-size:9px;font-weight:800;letter-spacing:.1em;color:rgba(51,0,32,.55)}',
      '.phab-sch-drawer h2{margin:0;font-family:"Unbounded","Manrope",sans-serif;font-size:15px;line-height:1.25}',
      '.phab-sch-subtitle{margin:5px 0 0;font-size:11px;line-height:1.4;color:rgba(51,0,32,.65)}',
      '.phab-sch-close{border:0;background:rgba(51,0,32,.08);width:28px;height:28px;border-radius:50%;font-size:16px;line-height:1;flex:0 0 auto}',
      '.phab-sch-badge{display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border-radius:999px;font-size:9px;font-weight:800;background:rgba(51,0,32,.08)}',
      '.phab-sch-badge.is-good{background:rgba(60,160,100,.16);color:#1f6b40}',
      '.phab-sch-badge.is-warn{background:rgba(255,196,80,.28);color:#735004}',
      '.phab-sch-badge.is-bad{background:rgba(255,90,90,.18);color:#8f1f1f}',
      '.phab-sch-card{border:1px solid var(--sch-line);border-radius:12px;padding:10px 12px;background:rgba(255,255,255,.65)}',
      '.phab-sch-card h3{margin:0 0 7px;font-size:11px;font-weight:800}',
      '.phab-sch-card.is-warning{border-color:rgba(190,40,40,.32);background:rgba(255,238,238,.7)}',
      '.phab-sch-detail{display:grid;grid-template-columns:96px 1fr;gap:5px 8px;font-size:11px;line-height:1.35}',
      '.phab-sch-detail span{color:rgba(51,0,32,.55)}',
      '.phab-sch-detail strong{font-weight:700;overflow-wrap:anywhere}',
      '.phab-sch-actions{display:flex;gap:7px;flex-wrap:wrap;align-items:center}',
      '.phab-sch-actions .phab-sch-spacer{flex:1 1 auto}',
      '.phab-sch-form{display:flex;flex-direction:column;gap:10px}',
      '.phab-sch-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}',
      '.phab-sch-form-grid.is-wide{grid-template-columns:1fr}',
      '.phab-sch-form-field{display:flex;flex-direction:column;gap:4px;font-size:10px;font-weight:700;color:rgba(51,0,32,.66)}',
      '.phab-sch-form-field input,.phab-sch-form-field select,.phab-sch-form-field textarea{border:1px solid rgba(51,0,32,.18);border-radius:10px;padding:8px 9px;background:#fff;font-size:12px;font-weight:600;color:#330020}',
      '.phab-sch-form-field textarea{min-height:64px;resize:vertical}',
      '.phab-sch-form-field.is-full{grid-column:1/-1}',
      '.phab-sch-form-error{min-height:16px;font-size:11px;font-weight:700;color:#8f1f1f}',
      '.phab-sch-history{display:flex;flex-direction:column;gap:6px}',
      '.phab-sch-history-item{font-size:10px;line-height:1.35;padding:6px 8px;border-radius:8px;background:rgba(51,0,32,.045)}',
      '.phab-sch-history-item strong{display:block;font-size:10px}',
      '.phab-sch-list{display:flex;flex-direction:column;gap:6px}',
      '.phab-sch-list-item{display:flex;flex-direction:column;gap:2px;align-items:flex-start;border:1px solid var(--sch-line);border-radius:10px;padding:8px 10px;background:#fff;text-align:left;font-size:11px}',
      '.phab-sch-list-item strong{font-size:11px;font-weight:800}',
      '.phab-sch-list-item small{font-size:10px;color:rgba(51,0,32,.6)}',
      '.phab-sch-toast{position:fixed;left:50%;bottom:26px;transform:translate(-50%,14px);opacity:0;pointer-events:none;background:#330020;color:#fff;padding:10px 16px;border-radius:999px;font-size:12px;font-weight:700;z-index:2147483005;transition:opacity .18s ease,transform .18s ease;max-width:min(520px,90vw);text-align:center}',
      '.phab-sch-toast.is-visible{opacity:1;transform:translate(-50%,0)}',
      '.phab-sch-toast.is-error{background:#8f1f1f}',
      '.phab-sch-loading{padding:26px 16px;text-align:center;font-size:12px;color:rgba(51,0,32,.62)}',
      '.phab-sch-error{padding:16px;border:1px solid rgba(190,40,40,.32);border-radius:12px;background:rgba(255,238,238,.8);font-size:12px;color:#8f1f1f;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}',
      '@media (max-width: 1080px){.phab-sch-workspace{grid-template-columns:1fr}.phab-sch-drawer{position:static;max-height:none}}',
      '@media (max-width: 640px){.phab-sch-command{padding:12px}.phab-sch-command-row{gap:8px}.phab-sch-title{width:100%}.phab-sch-spacer{display:none}.phab-sch-form-grid{grid-template-columns:1fr}.phab-sch-grid-scroll{max-height:62vh}.phab-sch-drawer{padding:12px}}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function mount(attempt) {
    var cfg = window.__PHAB_ADMIN_CONFIG__ || {};
    var host = document.querySelector(cfg.mountSelector || '#phab-admin-root');
    var section = document.getElementById('phab-schedule-section');
    if (!host || !section) {
      if (attempt < MAX_MOUNT_ATTEMPTS) window.setTimeout(function () { mount(attempt + 1); }, MOUNT_RETRY_MS);
      return;
    }
    if (window.PHABScheduleAdmin && window.PHABScheduleAdmin._mounted) return;
    ensureStyles();
    boot(cfg, section);
  }

  function boot(cfg, section) {
    var apiBase = String(cfg.apiBaseUrl || '').replace(/\/+$/, '');
    var roles = Array.isArray(cfg.roles) ? cfg.roles : [];
    var permissions = Array.isArray(cfg.permissions) ? cfg.permissions : [];
    var hasPermissions = cfg.permissionsAuthoritative === true || permissions.length > 0;

    function hasPermission(permission) {
      if (hasPermissions) {
        return permissions.indexOf('*') >= 0 || permissions.indexOf(permission) >= 0;
      }
      var legacy = {
        'schedule:read': ['SUPER_ADMIN', 'MANAGER', 'STATION_ADMIN', 'SUPPORT', 'GAME_MANAGER', 'TOURNAMENT_MANAGER'],
        'schedule:write': ['SUPER_ADMIN', 'MANAGER', 'STATION_ADMIN'],
        'schedule:cancel': ['SUPER_ADMIN', 'MANAGER', 'STATION_ADMIN']
      };
      var allowed = legacy[permission] || [];
      return roles.some(function (role) { return allowed.indexOf(role) >= 0; });
    }

    if (!hasPermission('schedule:read')) return;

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
      if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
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
      saving: false,
      stationId: '',
      date: todayMoscow(),
      stations: [],
      resources: [],
      occurrences: [],
      summary: null,
      workday: { startMinute: 480, endMinute: 1380, slotMinutes: 30 },
      permissions: { read: true, write: hasPermission('schedule:write'), cancel: hasPermission('schedule:cancel') },
      mode: 'normal',
      filter: 'all',
      search: '',
      hourHeight: 72,
      selectedId: null,
      drawer: null,
      history: null,
      historyLoading: false,
      historyError: '',
      pending: null,
      lastLoadedAt: 0,
      loadToken: 0,
      checkToken: 0,
      reloadQueued: false,
      toastTimer: null,
      observer: null,
      pollTimer: null,
      active: false
    };

    var root = document.createElement('div');
    root.className = 'phab-sch';
    section.innerHTML = '';
    section.appendChild(root);

    root.innerHTML =
      '<section class="phab-sch-command">' +
        '<div class="phab-sch-command-row">' +
          '<div class="phab-sch-title"><span>РАСПИСАНИЕ</span><strong data-sch-station-title>—</strong></div>' +
          '<div class="phab-sch-mode" role="group" aria-label="Режим расписания">' +
            '<button type="button" data-sch-action="mode" data-mode="normal">Расписание</button>' +
            '<button type="button" data-sch-action="mode" data-mode="attention">Проблемы <b data-sch-attention-count>0</b></button>' +
          '</div>' +
          '<div class="phab-sch-date-nav">' +
            '<button type="button" data-sch-action="prev-day" aria-label="Предыдущий день">←</button>' +
            '<button type="button" data-sch-action="today">Сегодня</button>' +
            '<input type="date" data-sch-date aria-label="Дата расписания">' +
            '<button type="button" data-sch-action="next-day" aria-label="Следующий день">→</button>' +
          '</div>' +
          '<div class="phab-sch-spacer"></div>' +
          '<span class="phab-sch-status" data-sch-status role="status">Готово</span>' +
          '<button type="button" class="phab-sch-btn" data-sch-action="refresh">Обновить</button>' +
        '</div>' +
        '<div class="phab-sch-command-row">' +
          '<label class="phab-sch-field">Станция<select data-sch-station aria-label="Станция расписания"></select></label>' +
          '<label class="phab-sch-field">Тип<select data-sch-filter aria-label="Фильтр по типу события">' +
            '<option value="all">Все события</option>' +
            '<option value="game">Игры</option>' +
            '<option value="training">Тренировки</option>' +
            '<option value="rental">Аренда корта</option>' +
            '<option value="tournament">Турниры</option>' +
            '<option value="closure">Технические закрытия</option>' +
          '</select></label>' +
          '<label class="phab-sch-search"><span aria-hidden="true">⌕</span><input type="search" data-sch-search placeholder="Найти запись" aria-label="Поиск по расписанию"></label>' +
          '<label class="phab-sch-field">Масштаб<select data-sch-scale aria-label="Масштаб сетки">' +
            '<option value="56">Компактно</option>' +
            '<option value="72" selected>Комфортно</option>' +
            '<option value="96">Подробно</option>' +
          '</select></label>' +
          '<button type="button" class="phab-sch-btn" data-sch-action="find-slot">Найти слот</button>' +
          '<button type="button" class="phab-sch-btn is-primary" data-sch-action="create" data-sch-create-button>＋ Создать</button>' +
        '</div>' +
      '</section>' +
      '<section class="phab-sch-kpis" data-sch-kpis aria-label="Сводка дня"></section>' +
      '<section class="phab-sch-workspace">' +
        '<div class="phab-sch-board">' +
          '<div data-sch-empty></div>' +
          '<div class="phab-sch-grid-scroll" data-sch-grid-scroll>' +
            '<div class="phab-sch-grid" data-sch-grid></div>' +
          '</div>' +
        '</div>' +
        '<aside class="phab-sch-drawer" data-sch-drawer aria-live="polite" aria-label="Карточка события"></aside>' +
      '</section>' +
      '<div class="phab-sch-toast" data-sch-toast role="status"></div>';

    var els = {
      stationTitle: root.querySelector('[data-sch-station-title]'),
      stationSelect: root.querySelector('[data-sch-station]'),
      dateInput: root.querySelector('[data-sch-date]'),
      filterSelect: root.querySelector('[data-sch-filter]'),
      searchInput: root.querySelector('[data-sch-search]'),
      scaleSelect: root.querySelector('[data-sch-scale]'),
      status: root.querySelector('[data-sch-status]'),
      kpis: root.querySelector('[data-sch-kpis]'),
      empty: root.querySelector('[data-sch-empty]'),
      gridScroll: root.querySelector('[data-sch-grid-scroll]'),
      grid: root.querySelector('[data-sch-grid]'),
      drawer: root.querySelector('[data-sch-drawer]'),
      toast: root.querySelector('[data-sch-toast]'),
      createButton: root.querySelector('[data-sch-create-button]'),
      attentionCount: root.querySelector('[data-sch-attention-count]'),
      modeButtons: Array.prototype.slice.call(root.querySelectorAll('[data-sch-action="mode"]'))
    };

    function isVisible() {
      return !section.classList.contains('phab-admin-hidden');
    }

    function stationName() {
      var found = state.stations.find(function (item) { return item.id === state.stationId; });
      return found ? found.name : (state.stationId || '—');
    }

    function resourceById(id) {
      return state.resources.find(function (item) { return item.id === id; }) || null;
    }

    function resourceName(id) {
      var resource = resourceById(id);
      return resource ? resource.name : id;
    }

    function occurrenceById(id) {
      return state.occurrences.find(function (item) { return item.id === id; }) || null;
    }

    function visibleOccurrences() {
      return state.occurrences.filter(function (item) {
        if (state.mode === 'attention' && !item.issue) return false;
        if (state.filter !== 'all' && typeMeta(item.type).group !== state.filter) return false;
        if (state.search) {
          var haystack = [item.title, item.meta, typeMeta(item.type).label, item.notes].join(' ').toLowerCase();
          if (haystack.indexOf(state.search.toLowerCase()) === -1) return false;
        }
        return true;
      });
    }

    function setStatus(text, isError) {
      if (!els.status) return;
      els.status.textContent = text || '';
      els.status.className = 'phab-sch-status' + (isError ? ' is-error' : '');
    }

    function showToast(message, isError) {
      if (!els.toast) return;
      els.toast.textContent = String(message || '');
      els.toast.className = 'phab-sch-toast is-visible' + (isError ? ' is-error' : '');
      window.clearTimeout(state.toastTimer);
      state.toastTimer = window.setTimeout(function () {
        els.toast.className = 'phab-sch-toast';
      }, isError ? 5200 : 3000);
    }

    function lundaLabel(item) {
      return { PENDING: 'Лунда · ожидаем подтверждение', SYNCED: 'Лунда · корт заблокирован',
        CONFLICT: 'Лунда · конфликт', REVIEW: 'Лунда · нужна сверка' }[item.lundaSync] || 'Лунда · нет связи с бронью';
    }

    function updateStatusLine() {
      if (state.loading) {
        setStatus('Загружаем расписание…', false);
        return;
      }
      if (state.error) {
        setStatus('Не удалось загрузить: ' + state.error, true);
        return;
      }
      if (!state.lastLoadedAt) {
        setStatus('Готово', false);
        return;
      }
      if (state.viva && (!state.viva.available || Date.now() - state.lastLoadedAt > 60000)) {
        setStatus('Занятость Viva не подтверждена', true);
        return;
      }
      if (state.lunda && !state.lunda.available) {
        setStatus(state.viva ? 'Лунда недоступна · сверка неполная' : 'Лунда недоступна · запись приостановлена', true);
        return;
      }
      if (state.viva && state.viva.coverage === 'admin' && !state.viva.closuresVerified) {
        setStatus('Нет данных о закрытиях Viva', true);
        return;
      }
      var seconds = Math.max(0, Math.round((Date.now() - state.lastLoadedAt) / 1000));
      setStatus((state.viva && state.viva.coverage === 'published' ? 'Только публичные занятия' : state.viva && state.lunda ? 'Viva + ЦУП + Лунда' : 'Данные актуальны') + ' · ' + seconds + ' сек.', false);
    }

    function renderStationOptions() {
      var list = state.stations.slice();
      if (state.stationId && !list.some(function (item) { return item.id === state.stationId; })) {
        list.unshift({ id: state.stationId, name: stationName() });
      }
      els.stationSelect.innerHTML = list.map(function (item) {
        return '<option value="' + escapeHtml(item.id) + '"' + (item.id === state.stationId ? ' selected' : '') + '>' +
          escapeHtml(item.name) + '</option>';
      }).join('');
      if (!list.length) {
        els.stationSelect.innerHTML = '<option value="">Нет доступных станций</option>';
      }
      els.stationTitle.textContent = stationName();
      if (document.activeElement !== els.dateInput) els.dateInput.value = state.date;
      if (document.activeElement !== els.filterSelect) els.filterSelect.value = state.filter;
      if (document.activeElement !== els.searchInput) els.searchInput.value = state.search;
      if (document.activeElement !== els.scaleSelect) els.scaleSelect.value = String(state.hourHeight);
      els.modeButtons.forEach(function (button) {
        button.classList.toggle('is-active', button.getAttribute('data-mode') === state.mode);
      });
      var canWrite = state.permissions && state.permissions.write;
      els.createButton.style.display = canWrite || state.viva ? '' : 'none';
      els.createButton.textContent = state.viva ? 'Проверить время' : '＋ Создать';
      els.attentionCount.textContent = String(state.summary ? state.summary.attentionCount : 0);
    }

    function renderKpis() {
      var summary = state.summary;
      els.kpis.style.display = state.viva ? 'none' : '';
      if (!summary) {
        els.kpis.innerHTML = '';
        return;
      }
      var occupiedHours = Math.round((summary.occupiedMinutes / 60) * 10) / 10;
      var sellableHours = Math.round((summary.sellableMinutes / 60) * 10) / 10;
      var attentionParts = [];
      if (summary.attention.roster) attentionParts.push(summary.attention.roster + ' недобор');
      if (summary.attention.payment) attentionParts.push(summary.attention.payment + ' оплат');
      var fresh = Date.now() - state.lastLoadedAt;
      var link = state.lunda;
      var offline = (link && !link.available) || (state.viva && (!state.viva.available || state.error || fresh > 60000));
      var reviewing = state.viva && state.viva.mode !== 'primary';
      var stale = fresh > 60000 || offline;
      section.querySelector('.phab-sch-command [data-sch-action="find-slot"]').disabled =
        Boolean(offline || reviewing || (state.viva && !Array.isArray(state.viva.rentalStarts)));
      if (state.viva) { els.kpis.innerHTML = ''; return; }
      var source = link ? '<span role="status" class="phab-sch-kpi is-static' +
        (!link.available || link.review ? ' is-warning' : '') + '"><strong>ЦУП + Лунда' +
        (link.mode === 'observe' ? ' · просмотр' : '') + '</strong><span>' +
        (!link.available ? 'Занятость не проверена' : 'В очереди ' + link.pending + ' · На сверку ' + link.review) +
        '</span></span>' : '<span class="phab-sch-kpi is-static"><strong>Источник</strong><span>ЦУП · слоты 30 минут · Europe/Moscow</span></span>';
      els.kpis.innerHTML =
        '<button type="button" class="phab-sch-kpi" data-sch-action="scroll-top">' +
          '<strong>' + (offline ? 'Загрузка ЦУП' : 'Загрузка ' + summary.loadPercent + '%') + '</strong>' +
          '<span>' + occupiedHours + ' из ' + sellableHours + ' корт-часов' + '</span>' +
        '</button>' +
        '<button type="button" class="phab-sch-kpi' + (summary.attentionCount ? ' is-warning' : '') + '" data-sch-action="mode" data-mode="attention">' +
          '<strong>' + (summary.attentionCount ? '⚠ Требуют внимания ' + summary.attentionCount : link ? 'Оплаты и составы' : 'Проблем нет') + '</strong>' +
          '<span>' + (attentionParts.length ? attentionParts.join(' · ') : 'Очередь проблем пуста') + '</span>' +
        '</button>' +
        '<button type="button" class="phab-sch-kpi" data-sch-action="find-slot"' + (offline || reviewing ? ' disabled' : '') + '>' +
          '<strong>' + (offline ? 'Свободные окна неизвестны' : summary.freeWindowCount + ' окон от 60 минут') + '</strong>' +
          '<span>' + (link ? 'Событий ЦУП' : 'Событий за день') + ': ' + summary.occurrenceCount + '</span>' +
        '</button>' +
        source +
        '<span class="phab-sch-fresh' + (stale ? ' is-stale' : '') + '"><i></i>' +
          (state.error ? 'Ошибка загрузки' : stale ? 'Данные устарели' : 'Данные актуальны') +
        '</span>';
    }

    function renderEmptyState() {
      var visible = visibleOccurrences();
      if (state.mode === 'attention' && visible.length === 0 && !vivaWarnings().length) {
        els.empty.innerHTML = '<div>Событий, требующих внимания, нет.</div>';
        els.empty.style.display = '';
        return;
      }
      if (state.filter !== 'all' || state.search) {
        if (!visible.length) {
          els.empty.innerHTML = '<div>По выбранному фильтру событий нет.</div>';
          els.empty.style.display = '';
        } else {
          els.empty.style.display = 'none';
        }
        return;
      }
      els.empty.innerHTML = '';
      els.empty.style.display = 'none';
    }

    function vivaWarnings() {
      if (!state.viva || state.viva.coverage !== 'admin') return [];
      var warnings = [];
      if (state.lunda && !state.lunda.available) warnings.push('Занятость в Лунде не проверена. Предложения аренды скрыты.');
      if (state.lunda && (state.mode === 'attention' || !state.viva.available)) (state.lunda.intersections || []).forEach(function (item) {
        warnings.push(resourceName(item.courtId) + ' · ' + formatRange(item.startMinute, item.durationMinutes) +
          ' · Пересечение с Лундой (' + (item.source === 'VIVA' ? 'Viva' : 'ЦУП') + '). Сверьте обе записи.');
      });
      if (!state.viva.closuresVerified) warnings.push('Закрытия Viva не подтверждены. Проверьте расписание в кабинете клуба.');
      return warnings.concat((state.viva.offerConflicts || []).map(function (item) {
        return resourceName(item.courtId) + ' · ' + formatRange(item.startMinute, item.durationMinutes) +
          ' · Viva предлагает аренду в занятое время. Считаем корт занятым.';
      }));
    }

    function offerList() {
      if (!state.viva || (state.lunda && !state.lunda.available) || state.viva.coverage !== 'admin' || !state.viva.closuresVerified ||
          !state.viva.available || state.error || Date.now() - state.lastLoadedAt > 60000) return '';
      var midnight = Date.parse(state.date + 'T00:00:00+03:00');
      var starts = (state.viva.mode === 'primary' ? state.viva.rentalStarts : state.viva.reviewStarts) || [];
      var rows = state.resources.map(function (court) {
        var ranges = [];
        starts.forEach(function (slot) {
          if (slot.courtId !== court.id || midnight + slot.startMinute * 60000 <= Date.now()) return;
          var last = ranges[ranges.length - 1];
          if (last && last.start + last.duration === slot.startMinute) last.duration += 30;
          else ranges.push({ start: slot.startMinute, duration: 30 });
        });
        if (!ranges.length) return '';
        return '<dt>' + escapeHtml(court.name) + '</dt><dd>' +
          ranges.map(function (r) { return formatRange(r.start, r.duration); }).join(', ') + '</dd>';
      }).join('');
      return rows ? '<div class="phab-sch-card"><h3>Предложения Viva по 30 мин</h3><dl class="phab-sch-offers">' +
        rows + '</dl></div>' : '';
    }

    var lastAvailabilityMinute;
    function renderGrid() {
      var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
      var start = workday.startMinute;
      var end = workday.endMinute;
      var hourHeight = state.hourHeight;
      var totalHeight = ((end - start) / 60) * hourHeight;
      var resources = state.resources;
      var visible = visibleOccurrences();
      var scrollTop = els.gridScroll.scrollTop;
      var scrollLeft = els.gridScroll.scrollLeft;
      if (!resources.length) {
        els.grid.style.gridTemplateColumns = '1fr';
        els.grid.innerHTML = '<div class="phab-sch-loading">Корты не настроены</div>';
        renderEmptyState();
        return;
      }
      var unknown = state.viva && (!state.viva.available || state.error);
      lastAvailabilityMinute = Math.floor(Date.now() / 60000);
      var showRentals = state.viva && !unknown && state.viva.coverage === 'admin';
      var verified = showRentals && (!state.lunda || state.lunda.available) && state.viva.closuresVerified && Date.now() - state.lastLoadedAt <= 60000;
      var starts = verified ? (state.viva.mode === 'primary' ? state.viva.rentalStarts : state.viva.reviewStarts) || [] : [];
      var midnight = Date.parse(state.date + 'T00:00:00+03:00');
      var now = Date.now();
      function hasOffer(id, minute) {
        return midnight + minute * 60000 > now && starts.some(function (s) {
          return s.courtId === id && s.startMinute === minute && s.durationMinutes >= 30;
        });
      }
      els.grid.classList.toggle('is-unknown', Boolean(unknown));
      els.grid.classList.toggle('is-viva-grid', Boolean(state.viva));
      els.grid.classList.toggle('has-verified-slots', Boolean(verified));
      var columns = '64px repeat(' + resources.length + ', minmax(176px, 1fr))';
      els.grid.style.gridTemplateColumns = columns;
      var html = '<div class="phab-sch-corner">МСК<small>' + workday.slotMinutes + ' мин</small></div>';
      resources.forEach(function (resource) {
        var count = (state.viva ? state.occurrences : visible).filter(function (item) { return item.courtId === resource.id; }).length;
        var note = unknown ? 'Нет данных Viva' : count ? count + ' событ.' : state.viva ? 'Нет видимых записей' : 'Свободно';
        if (showRentals) {
          var closedUntil = 660;
          state.occurrences.filter(function (item) {
            return item.courtId === resource.id && item.type === 'TECHNICAL_CLOSURE';
          }).sort(function (a,b) { return a.startMinute - b.startMinute; }).forEach(function (item) {
            if (item.startMinute <= closedUntil) closedUntil = Math.max(closedUntil, item.startMinute + item.durationMinutes);
          });
          if (closedUntil >= 1380) note = 'Закрыт весь день';
          else if (!verified || (state.viva.unverifiedCourts || []).indexOf(resource.id) >= 0) note = 'Аренда не проверена';
          else if (!starts.some(function (s) { return s.courtId === resource.id && hasOffer(resource.id, s.startMinute); })) note = 'Нет окон аренды';
          else if (!count) note = 'Есть предложения Viva';
        }
        html += '<div class="phab-sch-court-head"><strong>' + escapeHtml(resource.name) + '</strong>' +
          '<small>' + note + '</small></div>';
      });
      html += '<div class="phab-sch-time-axis" style="height:' + totalHeight + 'px">';
      for (var minute = start; minute <= end; minute += 60) {
        var top = ((minute - start) / 60) * hourHeight;
        if (minute < end) {
          html += '<span class="phab-sch-time-label" style="top:' + top + 'px">' + formatTime(minute) + '</span>';
        }
      }
      html += '</div>';
      var nowMinute = moscowNowMinute();
      var showNow = state.date === todayMoscow() && nowMinute >= start && nowMinute <= end;
      var nowTop = showNow ? ((nowMinute - start) / 60) * hourHeight : 0;
      resources.forEach(function (resource, resourceIndex) {
        var items = visible
          .filter(function (item) { return item.courtId === resource.id; })
          .sort(function (a, b) { return a.startMinute - b.startMinute; });
        html += '<div class="phab-sch-col" data-court-id="' + escapeHtml(resource.id) + '" ' +
          'style="height:' + totalHeight + 'px;--slot-h:' + (hourHeight / 2) + 'px">';
        if (showRentals) {
          var checked = verified && (state.viva.unverifiedCourts || []).indexOf(resource.id) < 0;
          for (var t = start; t < end; t += 30) {
            var pending = !checked || t < 660 || t >= 1380 || midnight + t * 60000 <= now;
            var tone = pending ? '' : hasOffer(resource.id, t) ? ' is-offered' : ' is-unavailable';
            html += '<span class="phab-sch-not-offered' + tone + '" aria-hidden="true" style="top:' +
              ((t - start) / 60 * hourHeight) + 'px;height:' + (hourHeight / 2) + 'px"></span>';
          }
        }
        items.forEach(function (item) {
          var visibleStart = Math.max(item.startMinute, start);
          var visibleEnd = Math.min(end, item.startMinute + item.durationMinutes);
          if (visibleEnd <= visibleStart) return;
          var top = ((visibleStart - start) / 60) * hourHeight + 2;
          var height = Math.max(24, ((visibleEnd - visibleStart) / 60) * hourHeight - 4);
          var meta = typeMeta(item.type);
          var classes = ['phab-sch-event', 'is-' + meta.tone];
          if (item.source === 'VIVA') classes.push('is-viva');
          if (state.viva && item.source === 'LUNDA') classes.push('is-lunda');
          if (item.paired) classes.push('is-paired');
          if (item.issueType === 'overlap') classes.push('is-overlap');
          if (item.issue || (item.lundaSync && item.lundaSync !== 'SYNCED')) classes.push('has-issue');
          if (item.id === state.selectedId) classes.push('is-selected');
          if (height < 46) classes.push('is-short');
          html += '<button type="button" class="' + classes.join(' ') + '" data-sch-action="open-event" ' +
            'data-event-id="' + escapeHtml(item.id) + '" style="top:' + top + 'px;height:' + height + 'px" ' +
            'aria-label="' + escapeHtml((item.source === 'LUNDA' || item.source === 'VIVA' ? '' : meta.label + ' ') + item.title + ' ' + (item.lundaSync ? lundaLabel(item) + ' ' : '') + formatRange(item.startMinute, item.durationMinutes)) + '">' +
            '<span class="phab-sch-event-time">' + formatRange(item.startMinute, item.durationMinutes) + '</span>' +
            '<span class="phab-sch-event-title">' + escapeHtml((item.lundaSync && item.lundaSync !== 'SYNCED' ? lundaLabel(item) + ' · ' : '') + item.title) + '</span>' +
            (item.meta ? '<span class="phab-sch-event-meta">' + escapeHtml(item.meta) + '</span>' : '') +
            (item.issue ? '<span class="phab-sch-event-issue">⚠ ' + escapeHtml(item.paired ? 'Сверить' : item.issue) + '</span>' : '') +
          '</button>';
        });
        if (showNow) {
          html += '<div class="phab-sch-now" style="top:' + nowTop + 'px">' +
            (resourceIndex === 0 ? '<span>' + formatTime(nowMinute) + '</span>' : '') + '</div>';
        }
        html += '</div>';
      });
      els.grid.innerHTML = html;
      els.gridScroll.scrollTop = scrollTop;
      els.gridScroll.scrollLeft = scrollLeft;
      renderEmptyState();
    }

    function timeOptions(selected, includeEnd) {
      var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
      var result = '';
      for (var minute = workday.startMinute; minute < workday.endMinute; minute += workday.slotMinutes) {
        if (includeEnd && minute > includeEnd) break;
        result += '<option value="' + minute + '"' + (Number(selected) === minute ? ' selected' : '') + '>' +
          formatTime(minute) + '</option>';
      }
      return result;
    }

    function durationOptions(selected) {
      var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
      var max = Math.min(480, workday.endMinute - workday.startMinute);
      var result = '';
      for (var value = workday.slotMinutes; value <= max; value += workday.slotMinutes) {
        result += '<option value="' + value + '"' + (Number(selected) === value ? ' selected' : '') + '>' +
          (value % 60 === 0 ? (value / 60) + ' ч' : value + ' мин') + '</option>';
      }
      return result;
    }

    function courtOptions(selected) {
      return state.resources.map(function (resource) {
        return '<option value="' + escapeHtml(resource.id) + '"' + (resource.id === selected ? ' selected' : '') + '>' +
          escapeHtml(resource.name) + '</option>';
      }).join('');
    }

    function typeOptions(selected) {
      return Object.keys(TYPE_META).map(function (key) {
        return '<option value="' + key + '"' + (key === selected ? ' selected' : '') + '>' +
          escapeHtml(TYPE_META[key].label) + '</option>';
      }).join('');
    }

    function paymentOptions(selected) {
      return ['UNPAID', 'PARTIAL', 'PAID', 'FREE'].map(function (key) {
        return '<option value="' + key + '"' + (key === selected ? ' selected' : '') + '>' +
          escapeHtml(PAYMENT_META[key]) + '</option>';
      }).join('');
    }

    function openVivaCheck(courtId, minute) {
      if (!state.viva || !state.loaded) return;
      state.selectedId = null;
      state.drawer = { kind: 'check', courtId: courtId || state.resources[0].id,
        minute: Math.max(660, Math.min(1350, minute || 660)) };
      renderDrawer();
      renderGrid();
      var first = els.drawer.querySelector('select');
      if (first) first.focus();
    }

    function vivaCheckForm() {
      var draft = state.drawer;
      var times = '';
      for (var t = 660; t < 1380; t += 30) {
        times += '<option value="' + t + '"' + (t === draft.minute ? ' selected' : '') + '>' + formatTime(t) + '</option>';
      }
      els.drawer.innerHTML = '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ЗАВИДОВО · МСК</p>' +
        '<h2>Проверить время</h2><p class="phab-sch-subtitle">' + escapeHtml(formatDateLabel(state.date)) +
        '</p></div><button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
        '<form class="phab-sch-form" data-sch-form="check"><div class="phab-sch-form-grid">' +
        '<label class="phab-sch-form-field is-full">Корт<select data-sch-field="courtId">' + courtOptions(draft.courtId) + '</select></label>' +
        '<label class="phab-sch-form-field">Начало<select data-sch-field="startMinute">' + times + '</select></label>' +
        '<label class="phab-sch-form-field">Длительность<select data-sch-field="durationMinutes">' +
        durationOptions(draft.minute === 1350 ? 30 : 60) + '</select></label></div>' +
        '<button type="submit" class="phab-sch-btn is-primary" data-sch-submit>' +
        (state.lunda ? 'Сверить с Viva и Лундой' : 'Сверить с Viva') + '</button>' +
        '<p class="phab-sch-viva-note" role="status" data-check-result></p></form>' +
        '<p class="phab-sch-viva-note">Проверка не резервирует корт. ' +
        (state.lunda ? 'Брони в ЦУП, Viva и Лунде не создаются.' : 'Бронь и оплату подтверждайте в Viva.') + '</p>';
    }

    async function checkViva(form) {
      var fields = readFormValues(form);
      if (!state.viva || !state.loaded || !form.isConnected) return;
      var params = new URLSearchParams(Object.assign({ date: state.date, stationId: state.stationId }, fields));
      var request = ++state.checkToken;
      var result = form.querySelector('[data-check-result]');
      var submit = form.querySelector('[data-sch-submit]');
      result.className = 'phab-sch-viva-note';
      result.textContent = 'Сверяем расписания…';
      submit.disabled = true;
      try {
        var reply = await apiRequest('/admin/scheduling/check?' + params.toString(), { method: 'GET' });
        if (state.checkToken !== request || !form.isConnected) return;
        if (reply.status === 'BUSY') {
          result.classList.add('is-error');
          var sources = reply.sources.map(function (s) { return s === 'LUNDA' ? 'Лунда' : s === 'CUP' ? 'ЦУП' : 'Viva'; }).join(' и ');
          result.textContent = !reply.closed ? 'Время занято · ' + sources :
            sources === 'Viva' ? 'Техническое закрытие · Viva. Аренда недоступна.' :
              'Время занято · ' + sources + '. Есть техническое закрытие.';
        } else if (reply.status === 'NO_OVERLAP' && reply.reserved === false && reply.checkedAt) {
          result.textContent = 'Пересечений в сетке нет · ' + formatDateTime(reply.checkedAt) + '. Корт не забронирован.';
          window.setTimeout(function () {
            if (request === state.checkToken && form.isConnected) result.textContent = 'Обновите проверку перед записью.';
          }, 15000);
        } else if (reply.status === 'UNVERIFIED' && reply.reason === 'NOT_OFFERED') {
          result.textContent = 'Viva не предлагает аренду на этот интервал. Выберите другое время.';
        } else if (reply.status === 'UNVERIFIED' && reply.reason === 'UNAVAILABLE') {
          result.textContent = state.lunda ? 'Доступность не подтверждена. Проверьте Viva и Лунду.' :
            'Доступность не подтверждена. Проверьте расписание в Viva.';
        } else if (reply.status === 'UNVERIFIED' && reply.offered === true && reply.reserved === false && reply.checkedAt) {
          result.textContent = state.lunda ? 'Viva предлагает аренду. Пересечений с Лундой и ЦУП нет. Корт не забронирован.' :
            'Viva предлагает аренду на весь интервал. Корт не забронирован.';
          window.setTimeout(function () {
            if (request === state.checkToken && form.isConnected) result.textContent = 'Обновите проверку перед записью.';
          }, 15000);
        } else if (reply.status === 'UNVERIFIED' && reply.checkedAt) {
          result.textContent = 'Видимых пересечений нет. Доступность подтвердите в Viva.';
        } else throw new Error('unverified');
      } catch (error) {
        if (state.checkToken !== request || !form.isConnected) return;
        result.classList.add('is-error');
        result.textContent = error && error.status === 400 ? 'Выберите интервал с 11:00 до 23:00.' :
          state.lunda ? 'Проверка не завершена. Уточните занятость в Viva и Лунде.' : 'Проверка не завершена. Уточните занятость в Viva.';
      } finally {
        if (form.isConnected) submit.disabled = false;
      }
    }

    function renderDrawer() {
      if (state.viva && state.drawer && state.drawer.kind === 'check') {
        vivaCheckForm();
        return;
      }
      if (state.drawer && state.drawer.kind === 'create') {
        var draft = state.drawer.draft;
        var court = resourceById(draft.courtId);
        els.drawer.innerHTML =
          '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">НОВОЕ СОБЫТИЕ</p>' +
          '<h2>Быстрое создание</h2><p class="phab-sch-subtitle">' + escapeHtml(formatDateLabel(state.date)) +
          ' · ' + escapeHtml(court ? court.name : draft.courtId) + '</p></div>' +
          '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
          '<form class="phab-sch-form" data-sch-form="create">' +
            '<div class="phab-sch-form-grid">' +
              '<label class="phab-sch-form-field is-full">Тип события<select data-sch-field="type">' + typeOptions(draft.type) + '</select></label>' +
              '<label class="phab-sch-form-field is-full">Название<input type="text" maxlength="200" required data-sch-field="title" value="' + escapeHtml(draft.title) + '"></label>' +
              '<label class="phab-sch-form-field is-full">Краткое описание<input type="text" maxlength="240" data-sch-field="meta" value="' + escapeHtml(draft.meta || '') + '"></label>' +
              '<label class="phab-sch-form-field">Корт<select data-sch-field="courtId">' + courtOptions(draft.courtId) + '</select></label>' +
              '<label class="phab-sch-form-field">Начало<select data-sch-field="startMinute">' + timeOptions(draft.startMinute) + '</select></label>' +
              '<label class="phab-sch-form-field">Длительность<select data-sch-field="durationMinutes">' + durationOptions(draft.durationMinutes) + '</select></label>' +
              '<label class="phab-sch-form-field">Оплата<select data-sch-field="paymentStatus">' + paymentOptions(draft.paymentStatus) + '</select></label>' +
              '<label class="phab-sch-form-field">Вместимость<input type="number" min="0" max="200" step="1" data-sch-field="capacity" value="' + escapeHtml(draft.capacity === '' ? '' : draft.capacity) + '"></label>' +
              '<label class="phab-sch-form-field">Участников<input type="number" min="0" max="200" step="1" data-sch-field="participants" value="' + escapeHtml(draft.participants) + '"></label>' +
              '<label class="phab-sch-form-field is-full">Комментарий<textarea maxlength="2000" data-sch-field="notes">' + escapeHtml(draft.notes || '') + '</textarea></label>' +
            '</div>' +
            '<div class="phab-sch-form-error" data-sch-form-error role="alert"></div>' +
            '<div class="phab-sch-actions">' +
              '<button type="submit" class="phab-sch-btn is-primary" data-sch-submit>Создать' + (state.pending ? ' (повтор)' : '') + '</button>' +
              '<button type="button" class="phab-sch-btn" data-sch-action="close-drawer">Отмена</button>' +
            '</div>' +
          '</form>';
        return;
      }
      if (state.drawer && state.drawer.kind === 'edit') {
        var editItem = occurrenceById(state.drawer.id);
        if (!editItem) { state.drawer = null; renderDrawer(); return; }
        els.drawer.innerHTML =
          '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ИЗМЕНЕНИЕ СОБЫТИЯ</p>' +
          '<h2>' + escapeHtml(editItem.title) + '</h2><p class="phab-sch-subtitle">' +
          escapeHtml(formatRange(editItem.startMinute, editItem.durationMinutes)) + ' · ' + escapeHtml(resourceName(editItem.courtId)) + '</p></div>' +
          '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
          '<form class="phab-sch-form" data-sch-form="edit" data-sch-id="' + escapeHtml(editItem.id) + '">' +
            '<input type="hidden" data-sch-field="expectedVersion" value="' + editItem.version + '">' +
            '<div class="phab-sch-form-grid">' +
              '<label class="phab-sch-form-field is-full">Тип события<select data-sch-field="type">' + typeOptions(editItem.type) + '</select></label>' +
              '<label class="phab-sch-form-field is-full">Название<input type="text" maxlength="200" required data-sch-field="title" value="' + escapeHtml(editItem.title) + '"></label>' +
              '<label class="phab-sch-form-field is-full">Краткое описание<input type="text" maxlength="240" data-sch-field="meta" value="' + escapeHtml(editItem.meta || '') + '"></label>' +
              '<label class="phab-sch-form-field">Оплата<select data-sch-field="paymentStatus">' + paymentOptions(editItem.paymentStatus) + '</select></label>' +
              '<label class="phab-sch-form-field">Вместимость<input type="number" min="0" max="200" step="1" data-sch-field="capacity" value="' + escapeHtml(editItem.capacity === null ? '' : editItem.capacity) + '"></label>' +
              '<label class="phab-sch-form-field">Участников<input type="number" min="0" max="200" step="1" data-sch-field="participants" value="' + editItem.participants + '"></label>' +
              '<label class="phab-sch-form-field is-full">Комментарий<textarea maxlength="2000" data-sch-field="notes">' + escapeHtml(editItem.notes || '') + '</textarea></label>' +
            '</div>' +
            '<div class="phab-sch-form-error" data-sch-form-error role="alert"></div>' +
            '<div class="phab-sch-actions">' +
              '<button type="submit" class="phab-sch-btn is-primary" data-sch-submit>Сохранить' + (state.pending ? ' (повтор)' : '') + '</button>' +
              '<button type="button" class="phab-sch-btn" data-sch-action="open-event" data-event-id="' + escapeHtml(editItem.id) + '">Назад</button>' +
            '</div>' +
          '</form>';
        return;
      }
      if (state.drawer && state.drawer.kind === 'move') {
        var moveItem = occurrenceById(state.drawer.id);
        if (!moveItem) { state.drawer = null; renderDrawer(); return; }
        els.drawer.innerHTML =
          '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ПЕРЕНОС СОБЫТИЯ</p>' +
          '<h2>' + escapeHtml(moveItem.title) + '</h2><p class="phab-sch-subtitle">Сейчас: ' +
          escapeHtml(formatDateLabel(moveItem.date) + ' · ' + formatRange(moveItem.startMinute, moveItem.durationMinutes) + ' · ' + resourceName(moveItem.courtId)) +
          '</p></div><button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
          '<form class="phab-sch-form" data-sch-form="move" data-sch-id="' + escapeHtml(moveItem.id) + '">' +
            '<input type="hidden" data-sch-field="expectedVersion" value="' + moveItem.version + '">' +
            '<div class="phab-sch-form-grid">' +
              '<label class="phab-sch-form-field">Новая дата<input type="date" data-sch-field="date" value="' + escapeHtml(moveItem.date) + '"></label>' +
              '<label class="phab-sch-form-field">Корт<select data-sch-field="courtId">' + courtOptions(moveItem.courtId) + '</select></label>' +
              '<label class="phab-sch-form-field">Начало<select data-sch-field="startMinute">' + timeOptions(moveItem.startMinute) + '</select></label>' +
              '<label class="phab-sch-form-field">Длительность<select data-sch-field="durationMinutes">' + durationOptions(moveItem.durationMinutes) + '</select></label>' +
            '</div>' +
            '<div class="phab-sch-form-error" data-sch-form-error role="alert"></div>' +
            '<div class="phab-sch-actions">' +
              '<button type="submit" class="phab-sch-btn is-primary" data-sch-submit>Перенести' + (state.pending ? ' (повтор)' : '') + '</button>' +
              '<button type="button" class="phab-sch-btn" data-sch-action="open-event" data-event-id="' + escapeHtml(moveItem.id) + '">Назад</button>' +
            '</div>' +
          '</form>';
        return;
      }
      if (state.drawer && state.drawer.kind === 'cancel') {
        var cancelItem = occurrenceById(state.drawer.id);
        if (!cancelItem) { state.drawer = null; renderDrawer(); return; }
        els.drawer.innerHTML =
          '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ОТМЕНА СОБЫТИЯ</p>' +
          '<h2>' + escapeHtml(cancelItem.title) + '</h2><p class="phab-sch-subtitle">' +
          escapeHtml(formatDateTime(cancelItem.updatedAt) + ' · ' + resourceName(cancelItem.courtId)) + '</p></div>' +
          '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
          '<form class="phab-sch-form" data-sch-form="cancel" data-sch-id="' + escapeHtml(cancelItem.id) + '">' +
            '<input type="hidden" data-sch-field="expectedVersion" value="' + cancelItem.version + '">' +
            '<label class="phab-sch-form-field">Причина отмены<textarea maxlength="500" data-sch-field="reason"></textarea></label>' +
            '<div class="phab-sch-form-error" data-sch-form-error role="alert"></div>' +
            '<div class="phab-sch-actions">' +
              '<button type="submit" class="phab-sch-btn is-danger" data-sch-submit>Подтвердить отмену' + (state.pending ? ' (повтор)' : '') + '</button>' +
              '<button type="button" class="phab-sch-btn" data-sch-action="open-event" data-event-id="' + escapeHtml(cancelItem.id) + '">Назад</button>' +
            '</div>' +
          '</form>';
        return;
      }
      if (state.drawer && state.drawer.kind === 'event') {
        var item = occurrenceById(state.drawer.id);
        if (!item) { state.drawer = null; renderDrawer(); return; }
        var meta = typeMeta(item.type);
        if (item.source === 'VIVA') {
          els.drawer.innerHTML = '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">VIVA · ТОЛЬКО ПРОСМОТР</p>' +
            '<h2>' + escapeHtml(item.title) + '</h2></div><button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
            '<p class="phab-sch-viva-note">' + escapeHtml(formatDateLabel(item.date) + ' · ' + resourceName(item.courtId) + ' · ' +
              formatRange(item.startMinute, item.durationMinutes)) + '</p>' +
            (item.issue ? '<p class="phab-sch-viva-note is-error">' + escapeHtml(item.issue) + '</p>' : '') +
            (item.type === 'TECHNICAL_CLOSURE' ? '<p class="phab-sch-viva-note">Корт закрыт в Viva. Аренда недоступна.</p>' :
              '<p class="phab-sch-viva-note">Этот интервал занят. Перенос и отмена доступны в Viva.</p>');
          return;
        }
        if (item.source === 'LUNDA') {
          els.drawer.innerHTML = '<div class="phab-sch-drawer-head"><h2>' + escapeHtml(item.title) + '</h2>' +
            '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
            '<p>' + escapeHtml(resourceName(item.courtId) + ' · ' + formatRange(item.startMinute, item.durationMinutes)) +
            '</p>' + (item.issue ? '<p class="phab-sch-viva-note is-error">' + escapeHtml(item.issue) + '</p>' : '') + '<p>Только просмотр. Управление этой бронью доступно в Лунде.</p>';
          return;
        }
        var ready = !item.lundaSync || (state.lunda && item.lundaSync === 'SYNCED');
        var canWrite = ready && state.permissions && state.permissions.write;
        var canCancel = ready && state.permissions && state.permissions.cancel;
        var rows = [
          ['Дата', formatDateLabel(item.date)],
          ['Время', formatRange(item.startMinute, item.durationMinutes)],
          ['Корт', resourceName(item.courtId)],
          ['Тип', meta.label],
          ['Источник', item.source || 'ЦУП'],
          ['Оплата', paymentLabel(item.paymentStatus)],
          ['Версия', 'v' + item.version]
        ];
        if ((state.lunda && !state.viva) || item.lundaSync) rows.push(['Синхронизация', lundaLabel(item)]);
        if (state.lunda && !item.lundaSync && canWrite) {
          rows.push(['При сохранении', 'ЦУП запросит блокировку в Лунде']);
        }
        if (item.capacity !== null && item.capacity !== undefined) {
          rows.push(['Состав', item.participants + ' / ' + item.capacity]);
        }
        if (item.notes) rows.push(['Комментарий', item.notes]);
        var historyHtml = '';
        if (state.historyLoading) {
          historyHtml = '<div class="phab-sch-history-item">Загружаем историю…</div>';
        } else if (state.historyError) {
          historyHtml = '<div class="phab-sch-history-item">' + escapeHtml(state.historyError) + '</div>';
        } else if (Array.isArray(state.history)) {
          historyHtml = state.history.length
            ? state.history.slice().reverse().map(function (event) {
                return '<div class="phab-sch-history-item"><strong>' + escapeHtml(event.summary) + '</strong>' +
                  escapeHtml(formatDateTime(event.at)) + ' · ' + escapeHtml(event.actorId) + '</div>';
              }).join('')
            : '<div class="phab-sch-history-item">История пока пуста.</div>';
        }
        els.drawer.innerHTML =
          '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">СОБЫТИЕ · ' + escapeHtml(meta.label.toUpperCase()) + '</p>' +
          '<h2>' + escapeHtml(item.title) + '</h2><p class="phab-sch-subtitle">' +
          escapeHtml(formatDateLabel(item.date) + ' · ' + formatRange(item.startMinute, item.durationMinutes) + ' · ' + resourceName(item.courtId)) +
          '</p></div><button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
          '<div class="phab-sch-actions">' +
            '<span class="phab-sch-badge is-good">' + (state.lunda ? 'Сохранено в ЦУП' : 'Подтверждено') + '</span>' +
            '<span class="phab-sch-badge">' + escapeHtml(meta.label) + '</span>' +
            '<span class="phab-sch-badge' + (item.issueType === 'payment' ? ' is-warn' : item.issue ? ' is-bad' : ' is-good') + '">' +
              escapeHtml(paymentLabel(item.paymentStatus)) + '</span>' +
          '</div>' +
          (item.issue ? '<div class="phab-sch-card is-warning"><h3>Требуется действие</h3>' +
            '<div class="phab-sch-detail"><span>Причина</span><strong>' + escapeHtml(item.issue) + '</strong></div></div>' : '') +
          '<div class="phab-sch-card"><h3>Детали события</h3><div class="phab-sch-detail">' +
            rows.map(function (row) {
              return '<span>' + escapeHtml(row[0]) + '</span><strong>' + escapeHtml(row[1]) + '</strong>';
            }).join('') +
          '</div></div>' +
          '<div class="phab-sch-actions">' +
            (canWrite ? '<button type="button" class="phab-sch-btn" data-sch-action="edit-event" data-event-id="' + escapeHtml(item.id) + '">Изменить</button>' +
              '<button type="button" class="phab-sch-btn" data-sch-action="move-event" data-event-id="' + escapeHtml(item.id) + '">Перенести</button>' : '') +
            (canCancel ? '<button type="button" class="phab-sch-btn is-danger" data-sch-action="cancel-event" data-event-id="' + escapeHtml(item.id) + '">Отменить</button>' : '') +
            '<span class="phab-sch-spacer"></span>' +
            '<button type="button" class="phab-sch-btn" data-sch-action="history-event" data-event-id="' + escapeHtml(item.id) + '">История</button>' +
          '</div>' +
          (state.history !== null || state.historyLoading || state.historyError
            ? '<div class="phab-sch-card"><h3>История изменений</h3><div class="phab-sch-history">' + historyHtml + '</div></div>'
            : '') +
          (!canWrite && !canCancel ? '<div class="phab-sch-card"><h3>Только просмотр</h3>' +
            '<div class="phab-sch-detail"><span>Доступ</span><strong>' + (state.viva ? 'Записями Завидово управляет Viva.' : state.lunda ? 'Изменение недоступно. Проверьте режим и статус Лунды.' : 'Нет прав на изменение расписания') + '</strong></div></div>' : '');
        return;
      }
      var warnings = vivaWarnings().map(function (message) {
        return '<p class="phab-sch-viva-note is-error" role="alert">' + escapeHtml(message) + '</p>';
      }).join('');
      if (state.mode === 'attention') {
        var attention = state.occurrences.filter(function (item) { return item.issue; });
        els.drawer.innerHTML =
          '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ОЧЕРЕДЬ ПРОБЛЕМ</p>' +
          '<h2>Требуют внимания</h2><p class="phab-sch-subtitle">' + attention.length + ' событий за ' + escapeHtml(formatDateLabel(state.date)) + '</p></div></div>' +
          warnings + (attention.length
            ? '<div class="phab-sch-list">' + attention.map(function (item) {
                return '<button type="button" class="phab-sch-list-item" data-sch-action="open-event" data-event-id="' + escapeHtml(item.id) + '">' +
                  '<strong>' + escapeHtml(item.title) + '</strong>' +
                  '<small>' + escapeHtml(formatRange(item.startMinute, item.durationMinutes) + ' · ' + resourceName(item.courtId) + ' · ' + item.issue) + '</small>' +
                '</button>';
              }).join('') + '</div>'
            : warnings ? '' : '<div class="phab-sch-drawer-empty"><strong>Проблем нет</strong><p>Все события дня без замечаний.</p></div>');
        return;
      }
      if (state.viva) {
        var conflicts = state.viva.conflicts.concat(state.lunda && state.lunda.intersections || []);
        els.drawer.innerHTML = '<div><p class="phab-sch-kicker">ЗАВИДОВО · 11:00–23:00 МСК</p><h2>Сверка расписания</h2></div>' +
          (state.lunda && state.lunda.available && !state.error ? '<p class="phab-sch-viva-note">Лунда · только просмотр. Фиолетовым отмечена занятость в Лунде. Интервалов за день — ' +
            state.lunda.busy.length + '.</p>' : '') +
          warnings + offerList() + '<p class="phab-sch-viva-note">Зелёные карточки показывают занятия, серые — технические закрытия Viva.</p>' +
          (state.viva.closuresVerified ? '<p class="phab-sch-viva-note">Голубой фон означает предложение аренды на 30 минут, жёлтый — нет предложения. Штриховка означает, что время не проверено. Для более долгой аренды проверьте весь интервал.</p>' : '') +
          (!state.viva.available || state.error ? '<p role="alert" class="phab-sch-viva-note is-error">Нет полной сетки Viva. Пустые интервалы могут быть заняты.</p>' :
            '<div class="phab-sch-card"><h3>Пересечения · ' + conflicts.length + '</h3>' +
            (conflicts.map(function (part) {
              var label = part.source ? (part.source === 'CUP' ? 'ЦУП и Лунда' : 'Viva и Лунда') :
                (part.sources[0] === 'CUP' ? 'ЦУП и Viva' : 'две записи Viva');
              return '<p class="phab-sch-viva-note is-error">' + escapeHtml(resourceName(part.courtId) + ' · ' +
                formatRange(part.startMinute, part.durationMinutes) + ' · ' + label) + '</p>';
            }).join('') || (state.lunda && !state.lunda.available ? 'Сверка неполная' : '<span class="phab-sch-viva-note">Пересечений нет</span>')) + '</div>') +
          (state.viva.coverage === 'published' ? '<p class="phab-sch-viva-note is-error">Только публичные занятия Viva. Аренды и закрытия могут отсутствовать.</p>' :
            state.viva.mode === 'review' ? '<p class="phab-sch-viva-note">Режим сверки. Пустое время не подтверждает доступность корта.</p>' : '') +
          (state.viva.upcomingDays.length ? '<div class="phab-sch-card"><h3>Сверить записи ЦУП</h3><div class="phab-sch-actions">' +
            state.viva.upcomingDays.map(function (date) {
              return '<button type="button" class="phab-sch-btn" data-sch-action="review-day" data-day="' +
                escapeHtml(date) + '">' + escapeHtml(formatDateLabel(date)) + '</button>';
            }).join('') + '</div></div>' : '') +
          '<button type="button" class="phab-sch-btn" data-sch-action="check">Проверить интервал</button>';
        return;
      }
      els.drawer.innerHTML =
        '<div class="phab-sch-drawer-empty"><strong>Выберите событие</strong>' +
        '<p>Карточка откроется здесь, не закрывая расписание.</p></div>';
    }

    function renderAll(options) {
      renderStationOptions();
      renderKpis();
      renderGrid();
      if (!options || !options.keepDrawer) renderDrawer();
      updateStatusLine();
    }

    function renderStatusOnly() {
      updateStatusLine();
      renderKpis();
    }

    function isDefinitiveFailure(error) {
      var status = Number(error && error.status);
      return status >= 400 && status < 500 && status !== 408 && status !== 429;
    }

    async function loadDay(options) {
      var opts = options || {};
      if (state.loaded && (state.displayDate !== state.date || state.displayStation !== state.stationId)) {
        state.checkToken++;
        state.loaded = false;
        state.occurrences = [];
        state.summary = null;
        state.viva = null;
        state.lunda = null;
        state.permissions = { read: false, write: false, cancel: false };
        els.createButton.style.display = 'none';
        els.empty.style.display = 'none';
        els.grid.innerHTML = '<div class="phab-sch-loading">Загружаем расписание…</div>';
        els.drawer.innerHTML = '';
      }
      if (state.loading) {
        state.reloadQueued = true;
        return;
      }
      state.loading = true;
      state.reloadQueued = false;
      var loadToken = ++state.loadToken;
      var requestedDate = state.date;
      var requestedStation = state.stationId;
      if (!opts.silent) state.error = '';
      renderStatusOnly();
      try {
        var params = new URLSearchParams();
        if (requestedDate) params.set('date', requestedDate);
        if (requestedStation) params.set('stationId', requestedStation);
        var data = await apiRequest('/admin/scheduling/day?' + params.toString(), { method: 'GET' });
        if (loadToken !== state.loadToken) return;
        if (state.date !== requestedDate || state.stationId !== requestedStation) {
          state.reloadQueued = true;
          return;
        }
        state.loaded = true;
        state.error = '';
        state.stationId = state.displayStation = data.stationId;
        state.date = state.displayDate = data.date;
        state.stations = Array.isArray(data.stations) ? data.stations : [];
        state.resources = Array.isArray(data.resources) ? data.resources : [];
        state.occurrences = Array.isArray(data.occurrences) ? data.occurrences : [];
        state.viva = data.viva || null;
        if (state.viva) {
          state.occurrences.forEach(function (item) {
            if (!item.vivaOverlap) return;
            item.issue = 'Пересечение с Viva' + (item.issue ? ' · ' + item.issue : '');
            item.issueType = 'overlap';
          });
          var categories = { rental: ['COURT_RENTAL', 'Аренда'], training: ['GROUP_TRAINING', 'Тренировка'],
            tournament: ['TOURNAMENT', 'Турнир'], closure: ['TECHNICAL_CLOSURE', 'Техническое закрытие'], busy: ['VIVA', 'Занято'] };
          var activities = { game: ['OPEN_GAME', 'Игра 2 на 2'], group: ['GROUP_TRAINING', 'Групповая тренировка'],
            promoGroup: ['GROUP_TRAINING', 'Групповая тренировка · Акция'],
            personal: ['PERSONAL_TRAINING', 'Персональная тренировка'], split: ['PERSONAL_TRAINING', 'Сплит'],
            coached: ['GROUP_TRAINING', 'Игра с тренером'] };
          state.viva.busy.forEach(function (b) {
            var category = b.kind === 'closure' ? categories.closure : activities[b.activity] || categories[b.kind] || categories.busy;
            var overlap = state.viva.conflicts.some(function (c) { return c.courtId === b.courtId && c.startMinute === b.startMinute; });
            state.occurrences.push(Object.assign({}, b, {
              id: 'viva-' + data.date + '-' + b.courtId + '-' + b.startMinute, date: data.date, source: 'VIVA',
              type: category[0], title: 'Viva · ' + category[1], issue: overlap ? 'Пересечение записей Viva' : null,
              issueType: overlap ? 'overlap' : null
            }));
          });
        }
        if (state.drawer && state.drawer.kind === 'check' && state.viva && state.viva.available) {
          var hint = els.drawer.querySelector('[data-check-result]');
          if (hint && hint.textContent && !els.drawer.querySelector('[data-sch-submit]').disabled) {
            hint.textContent = 'Сетка обновилась. Повторите проверку.';
          }
        }
        if (state.drawer && state.drawer.kind === 'check' && (!state.viva || !state.viva.available)) {
          state.checkToken++;
          state.drawer = null;
        }
        state.lunda = data.lunda || null;
        if (state.lunda) {
          state.lunda.busy.forEach(function (b) {
            var paired = false;
            if (state.viva) state.occurrences.forEach(function (item) {
              if (item.source === 'LUNDA' || item.courtId !== b.courtId ||
                  item.startMinute >= b.startMinute + b.durationMinutes || b.startMinute >= item.startMinute + item.durationMinutes) return;
              item.paired = paired = true;
              item.issue = 'Пересечение с Лундой' + (item.issue ? ' · ' + item.issue : '');
            });
            state.occurrences.push(Object.assign({}, b, {
              id: 'busy-' + data.stationId + '-' + data.date + '-' + b.courtId + '-' + b.startMinute, date: data.date, source: 'LUNDA',
              type: b.technical || !state.viva ? 'TECHNICAL_CLOSURE' : 'COURT_RENTAL',
              title: !state.viva ? 'Занято в Лунде' : b.technical ? 'Лунда · Техническое закрытие' : 'Лунда · Бронь',
              paired: paired, issue: paired ? 'Пересечение с другой записью' : null
            }));
          });
        }
        state.summary = data.summary || null;
        state.workday = data.workday || state.workday;
        if (state.viva && state.workday) {
          // Keep the club day visible when technical blocks extend beyond its edges.
          // Preserve the full interval in the card, and expand for events outside the club day.
          var outside = state.occurrences.filter(function (item) {
            return item.type !== 'TECHNICAL_CLOSURE' || item.startMinute >= 1380 ||
              item.startMinute + item.durationMinutes <= 660;
          });
          state.workday.startMinute = outside.reduce(function (a, item) {
            return Math.min(a, Math.floor(item.startMinute / 60) * 60);
          }, 660);
          state.workday.endMinute = outside.reduce(function (a, item) {
            return Math.max(a, Math.ceil((item.startMinute + item.durationMinutes) / 60) * 60);
          }, 1380);
        }
        state.permissions = data.permissions || state.permissions;
        state.lastLoadedAt = state.viva && state.viva.checkedAt ? Date.parse(state.viva.checkedAt) : Date.now();
        if (state.selectedId && !occurrenceById(state.selectedId)) {
          state.selectedId = null;
          if (state.drawer && state.drawer.kind === 'event') state.drawer = null;
        }
        if (state.drawer && (state.drawer.kind === 'edit' || state.drawer.kind === 'move' || state.drawer.kind === 'cancel')) {
          if (!occurrenceById(state.drawer.id)) state.drawer = null;
        }
        renderAll({ keepDrawer: state.drawer && ['create', 'edit', 'move', 'cancel', 'check'].indexOf(state.drawer.kind) >= 0 });
      } catch (error) {
        if (loadToken !== state.loadToken) return;
        if (state.date !== requestedDate || state.stationId !== requestedStation) {
          state.reloadQueued = true;
          return;
        }
        state.error = error && error.message ? error.message : 'Ошибка загрузки расписания';
        renderStatusOnly();
        if (state.viva) {
          state.checkToken++;
          state.drawer = null;
          state.viva.available = false;
          renderGrid();
          renderDrawer();
        }
        if (!state.loaded) {
          els.kpis.innerHTML = '';
          els.empty.style.display = '';
          els.empty.innerHTML = '<div class="phab-sch-error"><span>' + escapeHtml(state.error) + '</span>' +
            '<button type="button" class="phab-sch-btn" data-sch-action="refresh">Повторить</button></div>';
          els.grid.innerHTML = '<div class="phab-sch-loading">Не удалось загрузить данные</div>';
          els.drawer.innerHTML = '<div class="phab-sch-drawer-empty"><strong>Расписание недоступно</strong><p>' + escapeHtml(state.error) + '</p></div>';
        } else if (!opts.silent) {
          showToast(state.error, true);
        }
      } finally {
        state.loading = false;
        updateStatusLine();
        if (state.reloadQueued) {
          state.reloadQueued = false;
          window.setTimeout(function () { if (isVisible()) loadDay({ silent: true }); }, 0);
        }
      }
    }

    function openCreate(courtId, startMinute) {
      if (!(state.permissions && state.permissions.write)) return;
      var resources = state.resources;
      var chosenCourt = courtId || (resources[0] && resources[0].id) || '';
      var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
      var start = Number.isFinite(Number(startMinute)) ? Number(startMinute) : workday.startMinute;
      state.selectedId = null;
      state.history = null;
      state.historyError = '';
      state.pending = null;
      state.drawer = {
        kind: 'create',
        draft: {
          courtId: chosenCourt,
          startMinute: start,
          durationMinutes: Math.min(60, workday.endMinute - start),
          type: 'COURT_RENTAL',
          title: 'Аренда корта',
          meta: '',
          paymentStatus: 'UNPAID',
          capacity: '',
          participants: 0,
          notes: ''
        }
      };
      renderDrawer();
    }

    function openEvent(id) {
      var item = occurrenceById(id);
      if (!item) return;
      state.selectedId = id;
      state.history = null;
      state.historyError = '';
      state.historyLoading = false;
      state.pending = null;
      state.drawer = { kind: 'event', id: id };
      renderDrawer();
      renderGrid();
      if (state.viva && window.innerWidth <= 1080) els.drawer.scrollIntoView({ block: 'nearest' });
    }

    function readFormValues(form) {
      var values = {};
      Array.prototype.forEach.call(form.querySelectorAll('[data-sch-field]'), function (field) {
        var key = field.getAttribute('data-sch-field');
        values[key] = field.type === 'checkbox' ? field.checked : field.value;
      });
      return values;
    }

    function setFormError(form, message) {
      var node = form && form.querySelector('[data-sch-form-error]');
      if (node) node.textContent = String(message || '');
      if (message) showToast(message, true);
    }

    function commandKey(kind, ref) {
      if (state.pending && state.pending.kind === kind && state.pending.ref === ref) {
        return state.pending.key;
      }
      var key = randomKey();
      state.pending = { kind: kind, ref: ref, key: key };
      return key;
    }

    function clearPending() {
      state.pending = null;
    }

    function parseOptionalInt(value) {
      var raw = String(value === null || value === undefined ? '' : value).trim();
      if (!raw) return null;
      var number = Number(raw);
      return Number.isFinite(number) ? Math.trunc(number) : NaN;
    }

    async function submitCreate(form) {
      if (state.saving) return;
      var values = readFormValues(form);
      var title = String(values.title || '').trim();
      if (!title) { setFormError(form, 'Укажите название события'); return; }
      var capacity = parseOptionalInt(values.capacity);
      if (capacity !== null && (!Number.isFinite(capacity) || capacity < 0)) {
        setFormError(form, 'Вместимость должна быть неотрицательным числом');
        return;
      }
      var participants = parseOptionalInt(values.participants);
      if (participants === null) participants = 0;
      if (!Number.isFinite(participants) || participants < 0) {
        setFormError(form, 'Число участников должно быть неотрицательным числом');
        return;
      }
      var payload = {
        stationId: state.stationId,
        date: state.date,
        courtId: String(values.courtId || ''),
        startMinute: Number(values.startMinute),
        durationMinutes: Number(values.durationMinutes),
        type: String(values.type || 'COURT_RENTAL'),
        title: title,
        meta: String(values.meta || '').trim() || null,
        paymentStatus: String(values.paymentStatus || 'UNPAID'),
        capacity: capacity,
        participants: participants,
        notes: String(values.notes || '').trim() || null
      };
      var key = commandKey('create', state.date);
      state.saving = true;
      setFormError(form, '');
      var submit = form.querySelector('[data-sch-submit]');
      if (submit) { submit.disabled = true; submit.textContent = 'Создаём…'; }
      try {
        await apiRequest('/admin/scheduling/occurrences', {
          method: 'POST',
          body: payload,
          idempotencyKey: key
        });
        clearPending();
        state.saving = false;
        state.drawer = null;
        showToast(state.lunda ? 'Событие создано в ЦУП. Ждём Лунду.' : 'Событие создано');
        await loadDay({ silent: true });
      } catch (error) {
        state.saving = false;
        if (isDefinitiveFailure(error)) clearPending();
        setFormError(form, error && error.message ? error.message : 'Не удалось создать событие');
        if (submit) { submit.disabled = false; submit.textContent = 'Создать' + (state.pending ? ' (повтор)' : ''); }
        if (error && (error.status === 409 || error.status === 400)) {
          await loadDay({ silent: true });
        }
      }
    }

    async function submitEdit(form, id) {
      if (state.saving) return;
      var values = readFormValues(form);
      var title = String(values.title || '').trim();
      if (!title) { setFormError(form, 'Укажите название события'); return; }
      var capacity = parseOptionalInt(values.capacity);
      if (capacity !== null && (!Number.isFinite(capacity) || capacity < 0)) {
        setFormError(form, 'Вместимость должна быть неотрицательным числом');
        return;
      }
      var participants = parseOptionalInt(values.participants);
      if (participants === null) participants = 0;
      if (!Number.isFinite(participants) || participants < 0) {
        setFormError(form, 'Число участников должно быть неотрицательным числом');
        return;
      }
      var payload = {
        expectedVersion: Number(values.expectedVersion),
        type: String(values.type || 'COURT_RENTAL'),
        title: title,
        meta: String(values.meta || '').trim() || null,
        paymentStatus: String(values.paymentStatus || 'UNPAID'),
        capacity: capacity,
        participants: participants,
        notes: String(values.notes || '').trim() || null
      };
      var key = commandKey('edit', id + ':' + values.expectedVersion);
      state.saving = true;
      setFormError(form, '');
      var submit = form.querySelector('[data-sch-submit]');
      if (submit) { submit.disabled = true; submit.textContent = 'Сохраняем…'; }
      try {
        await apiRequest('/admin/scheduling/occurrences/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: payload,
          idempotencyKey: key
        });
        clearPending();
        state.saving = false;
        state.drawer = { kind: 'event', id: id };
        state.history = null;
        showToast('Событие изменено');
        await loadDay({ silent: true });
      } catch (error) {
        state.saving = false;
        if (isDefinitiveFailure(error)) clearPending();
        setFormError(form, error && error.message ? error.message : 'Не удалось сохранить событие');
        if (submit) { submit.disabled = false; submit.textContent = 'Сохранить' + (state.pending ? ' (повтор)' : ''); }
        if (error && (error.status === 409 || error.status === 400)) {
          await loadDay({ silent: true });
          if (error.code === 'SCHEDULE_VERSION_CONFLICT') {
            state.drawer = { kind: 'event', id: id };
            state.history = null;
            renderDrawer();
            showToast('Событие уже изменено другим сотрудником — данные обновлены', true);
          }
        }
      }
    }

    async function submitMove(form, id) {
      if (state.saving) return;
      var values = readFormValues(form);
      var date = String(values.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        setFormError(form, 'Укажите дату переноса');
        return;
      }
      var payload = {
        expectedVersion: Number(values.expectedVersion),
        date: date,
        courtId: String(values.courtId || ''),
        startMinute: Number(values.startMinute),
        durationMinutes: Number(values.durationMinutes)
      };
      var key = commandKey('move', id + ':' + values.expectedVersion);
      state.saving = true;
      setFormError(form, '');
      var submit = form.querySelector('[data-sch-submit]');
      if (submit) { submit.disabled = true; submit.textContent = 'Переносим…'; }
      try {
        await apiRequest('/admin/scheduling/occurrences/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: payload,
          idempotencyKey: key
        });
        clearPending();
        state.saving = false;
        state.drawer = { kind: 'event', id: id };
        state.history = null;
        showToast(state.lunda ? 'Событие перенесено в ЦУП. Ждём Лунду.' : 'Событие перенесено');
        if (date !== state.date) {
          state.date = date;
          state.selectedId = null;
          state.drawer = null;
        }
        await loadDay({ silent: true });
      } catch (error) {
        state.saving = false;
        if (isDefinitiveFailure(error)) clearPending();
        setFormError(form, error && error.message ? error.message : 'Не удалось перенести событие');
        if (submit) { submit.disabled = false; submit.textContent = 'Перенести' + (state.pending ? ' (повтор)' : ''); }
        if (error && (error.status === 409 || error.status === 400)) {
          await loadDay({ silent: true });
          if (error.code === 'SCHEDULE_VERSION_CONFLICT') {
            state.drawer = { kind: 'event', id: id };
            state.history = null;
            renderDrawer();
            showToast('Событие уже изменено другим сотрудником — данные обновлены', true);
          }
        }
      }
    }

    async function submitCancel(form, id) {
      if (state.saving) return;
      var values = readFormValues(form);
      var payload = {
        expectedVersion: Number(values.expectedVersion),
        reason: String(values.reason || '').trim() || null
      };
      var key = commandKey('cancel', id + ':' + values.expectedVersion);
      state.saving = true;
      setFormError(form, '');
      var submit = form.querySelector('[data-sch-submit]');
      if (submit) { submit.disabled = true; submit.textContent = 'Отменяем…'; }
      try {
        await apiRequest('/admin/scheduling/occurrences/' + encodeURIComponent(id) + '/cancel', {
          method: 'POST',
          body: payload,
          idempotencyKey: key
        });
        clearPending();
        state.saving = false;
        state.drawer = null;
        state.selectedId = null;
        state.history = null;
        showToast(state.lunda ? 'Событие отменено в ЦУП. Ждём Лунду.' : 'Событие отменено');
        await loadDay({ silent: true });
      } catch (error) {
        state.saving = false;
        if (isDefinitiveFailure(error)) clearPending();
        setFormError(form, error && error.message ? error.message : 'Не удалось отменить событие');
        if (submit) { submit.disabled = false; submit.textContent = 'Подтвердить отмену' + (state.pending ? ' (повтор)' : ''); }
        if (error && (error.status === 409 || error.status === 400)) {
          await loadDay({ silent: true });
          if (error.code === 'SCHEDULE_VERSION_CONFLICT') state.drawer = null;
          renderDrawer();
        }
      }
    }

    async function loadHistory(id) {
      state.historyLoading = true;
      state.historyError = '';
      state.history = null;
      renderDrawer();
      try {
        var events = await apiRequest('/admin/scheduling/occurrences/' + encodeURIComponent(id) + '/events', { method: 'GET' });
        if (state.selectedId !== id) return;
        state.history = Array.isArray(events) ? events : [];
      } catch (error) {
        if (state.selectedId !== id) return;
        state.historyError = error && error.message ? error.message : 'Не удалось загрузить историю';
      } finally {
        state.historyLoading = false;
        if (state.selectedId === id) renderDrawer();
      }
    }

    function findNextFreeWindow() {
      var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
      if (state.viva) {
        var today = todayMoscow();
        if (state.date < today || state.viva.mode !== 'primary' || !Array.isArray(state.viva.rentalStarts)) return null;
        var after = state.date === today ? moscowNowMinute() : -1;
        return state.viva.rentalStarts.find(function (slot) {
          return slot.startMinute > after && slot.durationMinutes >= 60;
        }) || null;
      }
      var now = state.date === todayMoscow() ? moscowNowMinute() : workday.startMinute;
      var cursorStart = Math.max(workday.startMinute, Math.ceil(now / workday.slotMinutes) * workday.slotMinutes);
      var best = null;
      state.resources.forEach(function (resource, resourceIndex) {
        var items = state.occurrences
          .filter(function (item) { return item.courtId === resource.id; })
          .map(function (item) { return [item.startMinute, item.startMinute + item.durationMinutes]; })
          .sort(function (a, b) { return a[0] - b[0]; });
        var cursor = cursorStart;
        items.forEach(function (pair) {
          if (Math.min(pair[0], workday.endMinute) - cursor >= 60 && !best) best = { courtId: resource.id, startMinute: cursor };
          cursor = Math.max(cursor, pair[1]);
        });
        if (workday.endMinute - cursor >= 60 && !best) best = { courtId: resource.id, startMinute: cursor };
      });
      return best;
    }

    function scrollToMinute(minute) {
      var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
      var top = ((minute - workday.startMinute) / 60) * state.hourHeight;
      els.gridScroll.scrollTop = Math.max(0, top - state.hourHeight);
    }

    root.addEventListener('click', function (event) {
      var target = event.target && event.target.closest ? event.target.closest('[data-sch-action]') : null;
      if (target) {
        var action = target.getAttribute('data-sch-action');
        if (action === 'prev-day') { state.date = addDays(state.date, -1); state.drawer = null; state.selectedId = null; state.history = null; loadDay(); return; }
        if (action === 'next-day') { state.date = addDays(state.date, 1); state.drawer = null; state.selectedId = null; state.history = null; loadDay(); return; }
        if (action === 'today') { state.date = todayMoscow(); state.drawer = null; state.selectedId = null; state.history = null; loadDay(); return; }
        if (action === 'refresh') { loadDay(); return; }
        if (action === 'review-day' && state.viva) {
          state.date = target.getAttribute('data-day');
          state.drawer = null;
          state.selectedId = null;
          loadDay();
          return;
        }
        if (action === 'mode') {
          state.mode = target.getAttribute('data-mode') === 'attention' ? 'attention' : 'normal';
          state.selectedId = null;
          state.history = null;
          state.drawer = null;
          renderAll();
          return;
        }
        if (action === 'check' || (state.viva && action === 'create')) { openVivaCheck(); return; }
        if (action === 'create') {
          var nextWindow = findNextFreeWindow();
          openCreate(nextWindow ? nextWindow.courtId : null, nextWindow ? nextWindow.startMinute : state.workday.startMinute);
          return;
        }
        if (action === 'find-slot') {
          if (!state.loaded || state.loading) return;
          if (state.viva && (state.viva.mode !== 'primary' || state.error || !state.viva.available || Date.now() - state.lastLoadedAt > 60000)) {
            showToast('Сначала обновите расписание Viva', true); return;
          }
          if (state.lunda && !state.lunda.available) { showToast('Не удалось проверить Лунду', true); return; }
          var windowSlot = findNextFreeWindow();
          if (!windowSlot) { showToast('Свободных окон от 60 минут не найдено', true); return; }
          scrollToMinute(windowSlot.startMinute);
          if (state.viva) {
            openVivaCheck(windowSlot.courtId, windowSlot.startMinute);
            checkViva(els.drawer.querySelector('[data-sch-form="check"]'));
            return;
          }
          showToast('Ближайшее окно: ' + formatTime(windowSlot.startMinute) + ' · ' + resourceName(windowSlot.courtId));
          return;
        }
        if (action === 'scroll-top') { els.gridScroll.scrollTop = 0; return; }
        if (action === 'close-drawer') { state.drawer = null; state.selectedId = null; state.history = null; clearPending(); renderDrawer(); renderGrid(); return; }
        if (action === 'open-event') { event.preventDefault(); event.stopPropagation(); openEvent(target.getAttribute('data-event-id')); return; }
        if (action === 'edit-event') { state.drawer = { kind: 'edit', id: target.getAttribute('data-event-id') }; state.history = null; clearPending(); renderDrawer(); return; }
        if (action === 'move-event') { state.drawer = { kind: 'move', id: target.getAttribute('data-event-id') }; state.history = null; clearPending(); renderDrawer(); return; }
        if (action === 'cancel-event') { state.drawer = { kind: 'cancel', id: target.getAttribute('data-event-id') }; state.history = null; clearPending(); renderDrawer(); return; }
        if (action === 'history-event') { loadHistory(target.getAttribute('data-event-id')); return; }
      }
      var column = event.target && event.target.closest ? event.target.closest('.phab-sch-col') : null;
      if (column && !(event.target.closest && event.target.closest('.phab-sch-event'))) {
        if (!state.viva && !(state.permissions && state.permissions.write)) return;
        var rect = column.getBoundingClientRect();
        var workday = state.workday || { startMinute: 480, endMinute: 1380, slotMinutes: 30 };
        var rawMinute = workday.startMinute + ((event.clientY - rect.top) / state.hourHeight) * 60;
        var minute = Math.floor(rawMinute / workday.slotMinutes) * workday.slotMinutes;
        minute = Math.max(workday.startMinute, Math.min(workday.endMinute - workday.slotMinutes, minute));
        if (state.viva) {
          if (minute < 660 || minute >= 1380) { showToast('Рабочее время с 11:00 до 23:00', true); return; }
          openVivaCheck(column.getAttribute('data-court-id'), minute);
        } else openCreate(column.getAttribute('data-court-id'), minute);
      }
    });

    root.addEventListener('change', function (event) {
      var target = event.target;
      if (!target) return;
      if (target === els.stationSelect) { state.stationId = String(target.value || ''); state.drawer = null; state.selectedId = null; state.history = null; loadDay(); return; }
      if (target === els.dateInput) { if (target.value) { state.date = String(target.value); state.drawer = null; state.selectedId = null; state.history = null; loadDay(); } return; }
      if (target === els.filterSelect) { state.filter = String(target.value || 'all'); renderGrid(); renderEmptyState(); return; }
      if (target === els.scaleSelect) { state.hourHeight = Number(target.value) || 72; renderGrid(); return; }
      var field = target.getAttribute && target.getAttribute('data-sch-field');
      if (field && state.drawer && state.drawer.kind === 'check') {
        state.checkToken++;
        els.drawer.querySelector('[data-check-result]').textContent = '';
      }
      if (field === 'type' && state.drawer && (state.drawer.kind === 'create' || state.drawer.kind === 'edit')) {
        var form = target.closest('form');
        var type = String(target.value || '');
        var payment = form ? form.querySelector('[data-sch-field="paymentStatus"]') : null;
        if (payment) {
          if (type === 'TECHNICAL_CLOSURE') payment.value = 'FREE';
          else if (payment.value === 'FREE') payment.value = 'UNPAID';
        }
      }
    });

    root.addEventListener('input', function (event) {
      var target = event.target;
      if (target === els.searchInput) {
        state.search = String(target.value || '').trim();
        renderGrid();
        renderEmptyState();
      }
    });

    root.addEventListener('submit', function (event) {
      var form = event.target;
      if (!form || !form.getAttribute || !form.getAttribute('data-sch-form')) return;
      event.preventDefault();
      var kind = form.getAttribute('data-sch-form');
      var id = form.getAttribute('data-sch-id') || '';
      if (kind === 'check') { checkViva(form); return; }
      if (state.viva) return;
      if (kind === 'create') { submitCreate(form); return; }
      if (kind === 'edit') { submitEdit(form, id); return; }
      if (kind === 'move') { submitMove(form, id); return; }
      if (kind === 'cancel') { submitCancel(form, id); return; }
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isVisible() && state.drawer) {
        state.drawer = null;
        state.selectedId = null;
        state.history = null;
        clearPending();
        renderDrawer();
        renderGrid();
      }
    });

    function setActive(active) {
      state.active = active;
      if (active && !state.loaded && !state.loading) {
        loadDay();
      } else if (active && state.loaded) {
        renderAll();
      }
    }

    function startObserver() {
      var sync = function () {
        var visible = isVisible();
        if (visible === state.active) return;
        setActive(visible);
      };
      if (window.MutationObserver) {
        state.observer = new MutationObserver(sync);
        state.observer.observe(section, { attributes: true, attributeFilter: ['class', 'style'] });
      }
      sync();
      state.pollTimer = window.setInterval(function () {
        if (!isVisible() || document.visibilityState === 'hidden') return;
        if (state.loading || state.saving) return;
        if (state.drawer && state.drawer.kind === 'check' && els.drawer.querySelector('[data-sch-submit]:disabled')) return;
        if (state.drawer && ['create', 'edit', 'move', 'cancel'].indexOf(state.drawer.kind) >= 0) return;
        loadDay({ silent: true });
      }, POLL_MS);
      window.setInterval(function () {
        if (isVisible()) {
          updateStatusLine();
          if (state.viva && els.grid.classList.contains('has-verified-slots') &&
              (Date.now() - state.lastLoadedAt > 60000 || lastAvailabilityMinute !== Math.floor(Date.now() / 60000))) {
            renderGrid();
            if (!state.drawer && state.mode !== 'attention') renderDrawer();
          }
        }
      }, 5000);
    }

    window.PHABScheduleAdmin = {
      _mounted: true,
      reload: function () {
        return loadDay({ silent: false });
      },
      setActive: setActive
    };

    renderDrawer();
    startObserver();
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
