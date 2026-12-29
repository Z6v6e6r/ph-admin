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
      '.phab-sch-hold{background:#fff0d6;border:1px solid #d29838;color:#653d04;border-radius:10px;padding:9px;display:grid;gap:6px;font-size:12px;line-height:1.4}',
      '.phab-sch-sim{position:absolute;inset-inline:4px;box-sizing:border-box;pointer-events:none;z-index:1;overflow:hidden;padding:7px;border-radius:9px;border:2px dashed #68419b;background:#f1eaff;color:#452274;display:grid;align-content:center;gap:3px;font-size:12px}',
      '.phab-sch-sim.is-alert{border-color:#b74917;background:#fff2df;color:#852d10}.phab-sch-sim.is-cup{background:#dff7f0;color:#095441;border-color:#13816b}',
      '.phab-sch-form [data-sim-status]{font-size:13px;font-weight:650}.phab-sch-form [data-sim-status]:empty{display:none}',
      '.phab-sch-col .phab-sch-hold{position:absolute;left:4px;right:4px;pointer-events:none;z-index:2;overflow:hidden;align-content:start;box-sizing:border-box}',
      '.phab-sch-col .phab-sch-hold.is-conflict{background:transparent;border:3px dashed #aa4b00;color:transparent}',
      '.phab-sch-form details summary,.phab-sch-drawer details summary{font-size:12px;font-weight:650;cursor:pointer;padding:6px 0;color:#6b3654}.phab-sch-form details[open] summary{margin-bottom:5px}',
      '.phab-sch-drawer [data-sim-focus] li{border:1px solid var(--sch-line);padding:12px;border-radius:12px;background:#fcfafb;gap:8px;margin-bottom:8px}.phab-sch-drawer [data-sim-focus] li>strong{font-size:15px}',
      '.phab-sch-dest{display:flex;justify-content:space-between;font-size:12px;gap:10px;padding:8px 10px;border-radius:7px;background:#e6f6f0;color:#075e48}.phab-sch-dest.is-wait{color:#883313;background:#fff0df}',
      '.phab-sch-card-slot{display:grid;grid-template-columns:1fr auto;align-items:center;gap:4px;padding:12px;background:#f6eff5;border-radius:12px;font-size:13px}',
      '.phab-sch-card-slot b{font-variant-numeric:tabular-nums;font-size:16px;grid-row:span 2;color:#772647}.phab-sch-card-slot small{font-size:11px}',
      '.phab-sch-watch{border-left:3px solid #188064;background:#edf8f3;padding:9px;color:#0c5d48;font-size:12px;font-weight:650}.phab-sch-watch.is-alert{border-color:#ad3e24;background:#fff0eb;color:#8b2d16}',
      '.phab-sch-form[data-sch-form=card] .phab-sch-form-field{min-width:0;font-size:12px}.phab-sch-form[data-sch-form=card] :is(input,select){min-width:0;width:100%;box-sizing:border-box;font-size:13px}',
      '.phab-sch-reuse{grid-column:1/-1;background:none;border:0;text-align:left;text-decoration:underline;font-size:12px!important;overflow-wrap:anywhere}',
      '.phab-sch-journal{list-style:none;padding:0;margin:0;font-size:13px}.phab-sch-journal li{padding:10px 0;border-bottom:1px solid var(--sch-line);display:grid;gap:4px}',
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
      '#phab-schedule-section:fullscreen{background:#fbf9fa;padding:14px;box-sizing:border-box}',
      '.phab-sch button:focus-visible,.phab-sch select:focus-visible,.phab-sch-search:focus-within{outline:2px solid #88416e;outline-offset:2px}',
      '.phab-sch [hidden]{display:none!important}.phab-sch-tools,.phab-sch-window-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.phab-sch-tools{border-top:1px solid var(--sch-line);padding-top:10px}.phab-sch-tools>div,.phab-sch-durations{display:flex;gap:4px;align-items:center;flex-wrap:wrap}',
      '.phab-sch-tools button,.phab-sch-durations button{border:1px solid transparent;background:transparent;border-radius:8px;font-size:12px;font-weight:650;min-height:32px;padding:5px 9px}',
      '.phab-sch-tools button:hover,.phab-sch-durations button:hover{border-color:var(--sch-wine)}.phab-sch-tools [aria-pressed=true],.phab-sch-durations [aria-pressed=true]{background:var(--sch-wine);color:white}',
      '.phab-sch-tools>div+div [aria-pressed=true]{background:#e8dfea;color:#45173b}.phab-sch-durations{background:#f4eff3;padding:4px;border-radius:12px}.phab-sch-durations button{flex:1}',
      '.phab-sch-window-head{font-size:11px;color:#664b5f}.phab-sch-windows,.phab-sch-cases{display:grid;gap:6px}',
      '.phab-sch-windows button,.phab-sch-review-link,.phab-sch-case{display:flex;align-items:center;justify-content:space-between;text-align:left;gap:8px;border:1px solid #d5e6e3;background:#f3fbf9;color:#12534a;font-size:12px;padding:10px 12px;border-radius:10px}',
      '.phab-sch-windows button:hover,.phab-sch-case:hover,.phab-sch-review-link:hover{border-color:currentColor}.phab-sch-windows b{font-size:13px;font-variant-numeric:tabular-nums}.phab-sch-windows i{font-style:normal;font-size:16px}',
      '.phab-sch-review-link{background:#fff5ee;color:#8e3418;border-color:#f1d4c2;font-weight:750}.phab-sch-case{background:#fff;border-color:var(--sch-line);color:#441537}.phab-sch-case b{white-space:nowrap}.phab-sch-case small{display:block;color:#825367;font-size:11px;line-height:1.45;margin-top:3px}',
      '.phab-sch-cases h3{margin:4px 0;font-size:12px}.phab-sch-event.is-past:not(.has-issue){opacity:.76}.phab-sch-event.is-muted{opacity:.52;background:#e9e6e8;color:#330020;border-left-color:#7b6377}',
      '.phab-sch-selection{position:absolute;inset-inline:1px;z-index:3;pointer-events:none;background:#64335d22;border:2px dashed #64335d;box-sizing:border-box;border-radius:8px}',
      '.phab-sch-grid.is-viva-grid .phab-sch-time-axis{position:sticky;left:0;z-index:3;background:white}.phab-sch-grid.is-viva-grid .phab-sch-court-head{z-index:4}.phab-sch-grid.is-viva-grid .phab-sch-corner{z-index:5}',
      '.phab-sch [data-sch-action="filters"]{display:none}.phab-sch .phab-sch-btn{font-size:12px;font-weight:700}',
      '@media(max-width:640px){.phab-sch.is-review [data-sch-action="filters"]{display:inline-block}.phab-sch.is-review:not(.filters-open) .phab-sch-filters>:is(label,select),.phab-sch.is-review:not(.filters-open) [data-sch-action="zoom"]{display:none}.phab-sch.is-review .phab-sch-command{gap:7px}.phab-sch.is-review .phab-sch-command-row{gap:6px}.phab-sch.is-review .phab-sch-btn{font-size:11px;padding:8px}.phab-sch.is-review .phab-sch-title{width:auto;margin:0}.phab-sch.is-review .phab-sch-mode button{font-size:10px;padding:7px}}',
      '@media(max-width:640px){.phab-sch-tools>div{flex:1 1 100%;justify-content:space-between;gap:2px}.phab-sch-tools button{font-size:11px;padding:4px;min-height:36px}.phab-sch-status{white-space:normal}.phab-sch-command .phab-sch-search{min-width:120px}.phab-sch-search input{min-width:0}.phab-sch-tools>div:first-child button{max-width:11%;line-height:1.3}.phab-sch-durations button{min-height:38px}}',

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
        signal: opts.signal,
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

    // A timeout may follow a committed hold. Keep one key across drawer closes and refreshes.
    var deskKeys = new Map();
    var windowLabels = { AVAILABLE: 'Доступен резерв ЛК2', HELD: 'Временный резерв ЛК2',
      BOOKED: 'Бронь ЛК2', CLOSED: 'Техническое закрытие ЛК2', CONFLICT: 'Конфликт окна ЛК2' };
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
      reviewIssues: null,
      windowMinutes: 60,
      afterMinute: 660,
      hiddenCourts: new Set(),
      source: 'all',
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
            '<button type="button" data-sch-action="mode" data-mode="attention"><span data-sch-mode-label>Проблемы</span> <b data-sch-attention-count>0</b></button>' +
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
          '<button type="button" class="phab-sch-btn" data-sch-action="zoom" hidden>На весь экран</button>' +
        '</div>' +
        '<div class="phab-sch-command-row phab-sch-filters">' +
          '<button type="button" class="phab-sch-btn" aria-expanded="false" data-sch-action="filters">Фильтры</button>' +
          '<label class="phab-sch-field">Станция<select data-sch-station aria-label="Станция расписания"></select></label>' +
          '<label class="phab-sch-field">Тип<select data-sch-filter aria-label="Фильтр по типу события">' +
            '<option value="all">Все события</option>' +
            '<option value="game">Игры</option>' +
            '<option value="training">Тренировки</option>' +
            '<option value="rental">Аренда корта</option>' +
            '<option value="tournament">Турниры</option>' +
            '<option value="closure">Технические закрытия</option>' +
          '</select></label>' +
          '<select class="phab-sch-btn" data-sch-source aria-label="Источник записей" hidden>' +
            '<option value="all">Все источники</option><option value="CUP">ЦУП</option>' +
            '<option value="VIVA">Viva</option><option value="LUNDA">Лунда</option></select>' +
          '<label class="phab-sch-search"><span aria-hidden="true">⌕</span><input type="search" data-sch-search placeholder="Найти запись" aria-label="Поиск по расписанию"></label>' +
          '<label class="phab-sch-field">Масштаб<select data-sch-scale aria-label="Масштаб сетки">' +
            '<option value="56">Компактно</option>' +
            '<option value="72" selected>Комфортно</option>' +
            '<option value="96">Подробно</option>' +
          '</select></label>' +
          '<button type="button" class="phab-sch-btn" data-sch-action="find-slot">Найти слот</button>' +
          '<button type="button" class="phab-sch-btn is-primary" data-sch-action="create" data-sch-create-button>＋ Создать</button>' +
        '</div>' +
        '<div class="phab-sch-tools" data-sch-tools hidden></div>' +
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
      tools: root.querySelector('[data-sch-tools]'),
      zoom: root.querySelector('[data-sch-action="zoom"]'),
      source: root.querySelector('[data-sch-source]'),
      find: root.querySelector('[data-sch-action="find-slot"]'),
      modeLabel: root.querySelector('[data-sch-mode-label]'),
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

    // Only the administrative review response has the cross-source issue list.
    function reviewReady() {
      return !!(state.reviewIssues && state.loaded && !state.error && state.viva.available &&
        state.viva.closuresVerified && !state.viva.stale && (!state.lunda || state.lunda.available) &&
        Number.isFinite(state.lastLoadedAt) && Math.abs(Date.now() - state.lastLoadedAt) <= 60000);
    }

    function shownCourts() {
      return state.resources.filter(function (c) { return !state.hiddenCourts.has(c.id); });
    }

    function reviewWindows() {
      if (!reviewReady()) return [];
      var midnight = Date.parse(state.date + 'T00:00:00+03:00');
      var duration = state.windowMinutes;
      return state.viva.reviewStarts.filter(function (slot) {
        var start = slot.startMinute;
        if (state.hiddenCourts.has(slot.courtId) || state.viva.unverifiedCourts.indexOf(slot.courtId) >= 0 ||
            start < state.afterMinute || start + duration > 1380 || slot.durationMinutes < duration ||
            midnight + start * 60000 <= Date.now()) return false;
        // A display filter must never hide busy time from the availability check.
        return !state.occurrences.some(function (item) {
          return item.courtId === slot.courtId && item.startMinute < start + duration &&
            start < item.startMinute + item.durationMinutes;
        });
      });
    }

    function selectable(action, value, label, active) {
      return '<button type="button" data-sch-action="' + action + '" data-value="' + escapeHtml(value) +
        '" aria-pressed="' + active + '">' + escapeHtml(label) + '</button>';
    }

    function reviewControls() {
      root.classList.toggle('is-review', !!state.reviewIssues);
      els.tools.hidden = !state.reviewIssues;
      els.source.hidden = !state.reviewIssues;
      els.zoom.hidden = !state.reviewIssues || !section.requestFullscreen;
      if (!state.reviewIssues) return;
      var monday = addDays(state.date, -((new Date(state.date + 'T12:00Z').getUTCDay() + 6) % 7));
      var dates = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map(function (weekday, index) {
        var date = addDays(monday, index);
        return selectable('review-date', date, weekday + ' ' + Number(date.slice(-2)), date === state.date);
      }).join('');
      var markup = '<div role="group" aria-label="Неделя"><button type="button" data-sch-action="week-back" aria-label="Предыдущая неделя">‹</button>' +
        dates + '<button type="button" data-sch-action="week-next" aria-label="Следующая неделя">›</button></div>' +
        '<div role="group" aria-label="Видимые корты">' + selectable('court', '', 'Все корты', !state.hiddenCourts.size) +
        state.resources.map(function (c) {
          return selectable('court', c.id, c.name.replace('Корт №', '№'), !state.hiddenCourts.has(c.id));
        }).join('') + '</div>';
      if (els.tools.innerHTML !== markup) {
        var focused = els.tools.contains(document.activeElement) ? document.activeElement : null;
        els.tools.innerHTML = markup;
        if (focused) {
          var replacement = Array.prototype.find.call(els.tools.querySelectorAll('button'), function (b) {
            return b.dataset.schAction === focused.dataset.schAction && b.dataset.value === focused.dataset.value;
          });
          if (replacement) replacement.focus({preventScroll:true});
        }
      }
      els.source.querySelector('[value="LUNDA"]').disabled = !state.lunda;
      els.source.value = state.source;
    }

    function sourceName(source) {
      return source === 'CUP' ? 'ЦУП' : source === 'LUNDA' ? 'Лунда' : 'Viva';
    }

    function issueLabel(issue) {
      switch (issue.kind) {
        case 'overlap': return issue.sources[0] === issue.sources[1] ? 'Две записи Viva' : issue.sources.map(sourceName).join(' и ');
        case 'hold': return 'Удержание · ' + (deskLabels[issue.availability] || deskLabels.UNAVAILABLE);
        case 'offer': return 'Viva предлагает занятое время · ' + issue.sources.map(sourceName).join(' и ');
        case 'unavailable': return 'Нет связи · ' + sourceName(issue.source);
        case 'stale': return 'Данные устарели';
        case 'closures': return 'Закрытия Viva не подтверждены';
        case 'rentals': return 'Аренда не проверена';
        case 'payment': return 'Проверить оплату';
        case 'roster': return 'Проверить состав';
      }
      return 'Проверить данные';
    }

    function reviewQueue() {
      var issues = state.reviewIssues;
      var groups = [
        ['Удержания', ['hold']], ['Пересечения', ['overlap']], ['Риск двойной продажи', ['offer']],
        ['Неполные данные', ['unavailable','closures','rentals','stale']], ['Оплаты и составы', ['payment','roster']]
      ];
      var html = groups.map(function (group) {
        var rows = issues.map(function (issue, i) {
          if (group[1].indexOf(issue.kind) < 0) return '';
          var time = issue.durationMinutes ? formatRange(issue.startMinute, issue.durationMinutes) : '';
          var label = issue.courtId ? resourceName(issue.courtId) : 'Все корты';
          var action = issue.kind === 'hold' ? 'Показать' : issue.eventId ? 'Открыть' : canRecheck(issue) ? 'Сверить' : 'Обновить';
          return '<button type="button" class="phab-sch-case" data-sch-action="case" data-index="' + i + '">' +
            '<span><strong>' + escapeHtml(label + (time ? ' · ' + time : '')) + '</strong><small>' +
            escapeHtml(issueLabel(issue)) + '</small></span><b>' + action + ' →</b></button>';
        }).join('');
        return rows ? '<div class="phab-sch-cases"><h3>' + group[0] + '</h3>' + rows + '</div>' : '';
      }).join('');
      return '<div><p class="phab-sch-kicker">' + escapeHtml(formatDateLabel(state.date)) + ' · ВСЕ КОРТЫ</p>' +
        '<h2>Центр расхождений · ' + issues.length + '</h2></div>' +
        (state.error || !state.viva.available || state.viva.stale || !Number.isFinite(state.lastLoadedAt) || Date.now() - state.lastLoadedAt > 60000 ?
          '<p class="phab-sch-viva-note is-error">Сверка неполная. Обновите сетку.</p>' : '') +
        (html || (reviewReady() ? '<p class="phab-sch-viva-note">Расхождений в подключённых источниках нет.</p>' : '')) +
        '<p class="phab-sch-viva-note">Список обновляется вместе с сеткой. Совпадение времени требует проверки в кабинетах клубов.</p>' +
        '<button type="button" class="phab-sch-btn" data-sch-action="refresh">Обновить сверку</button>';
    }

    function canRecheck(issue) {
      return issue.durationMinutes > 0 && issue.startMinute >= 660 && issue.startMinute + issue.durationMinutes <= 1380 &&
        issue.startMinute % 30 === 0 && issue.durationMinutes % 30 === 0 && issue.durationMinutes <= 480;
    }

    function windowPanel() {
      var windows = reviewWindows();
      var visible = shownCourts();
      var closed = state.viva.closedAllDay || [];
      var allClosed = visible.length > 0 && visible.every(function (c) { return closed.indexOf(c.id) >= 0; });
      var unchecked = visible.filter(function (c) { return state.viva.unverifiedCourts.indexOf(c.id) >= 0; });
      var noStarts = !(state.viva.reviewStarts || []).some(function (slot) {
        return !state.hiddenCourts.has(slot.courtId);
      });
      var after = '';
      for (var t = 660; t <= 1320; t += 30) {
        after += '<option value="' + t + '"' + (t === state.afterMinute ? ' selected' : '') + '>' + formatTime(t) + '</option>';
      }
      var parts = [];
      if (state.error || !state.viva.available) parts.push('Нет данных Viva');
      else if (!state.viva.closuresVerified) parts.push('Нет данных о закрытиях Viva');
      else if (state.viva.stale || !Number.isFinite(state.lastLoadedAt) || Math.abs(Date.now() - state.lastLoadedAt) > 60000) {
        parts.push('Данные устарели');
      }
      if (state.lunda && !state.lunda.available) parts.push('Нет данных Лунды');
      var list = windows.map(function (s) {
        var range = formatRange(s.startMinute, state.windowMinutes);
        return '<button type="button" data-sch-action="candidate" data-court-id="' + escapeHtml(s.courtId) +
          '" data-start="' + s.startMinute + '" aria-label="Проверить ' + escapeHtml(resourceName(s.courtId) + ' ' + range) + '">' +
          '<b>' + range + '</b><span>' + escapeHtml(resourceName(s.courtId)) + '</span><i aria-hidden="true">→</i></button>';
      }).join('');
      return '<div><p class="phab-sch-kicker">СВЕРКА · ' + escapeHtml(formatDateLabel(state.date)) + ' · МСК</p>' +
        '<h2>Поиск окон</h2><p class="phab-sch-subtitle">' +
        (state.lunda ? 'ЦУП, Viva и Лунда' : 'ЦУП и Viva · Лунда не подключена') + '</p></div>' +
        '<div class="phab-sch-durations" role="group" aria-label="Длительность окна">' +
        [60,90,120].map(function (n) { return selectable('minutes', n, n + ' мин', n === state.windowMinutes); }).join('') + '</div>' +
        '<div class="phab-sch-window-head"><label class="phab-sch-field">Не раньше<select data-sch-after>' + after +
        '</select></label><span>Кортов · ' + shownCourts().length + '</span></div>' +
        (state.reviewIssues.length ? '<button type="button" class="phab-sch-review-link" data-sch-action="issues">Расхождения · ' +
          state.reviewIssues.length + ' <span>Разобрать →</span></button>' : '') +
        (parts.length ? '<p class="phab-sch-viva-note is-error">' + parts.join('. ') + '. Предложения скрыты.</p>' :
          unchecked.length ? '<p class="phab-sch-viva-note">Пропущены непроверенные корты · ' +
          escapeHtml(unchecked.map(function (c) { return resourceName(c.id); }).join(', ')) + '</p>' : '') +
        '<p class="phab-sch-viva-note">Только предложения Viva. Выберите время для повторной сверки. Бронь не создаётся.</p>' +
        (list ? '<div class="phab-sch-windows">' + list + '</div>' :
          '<p class="phab-sch-subtitle">' + (parts.length ? 'Обновите данные для поиска.' :
            state.date < todayMoscow() ? 'Выбран прошедший день.' :
            allClosed ? 'Техническое закрытие на весь день. Выберите другую дату или другие корты.' :
            unchecked.length === visible.length ? 'Не удалось проверить аренду. Обновите данные.' :
            noStarts && !unchecked.length ? 'На выбранную дату нет доступных окон аренды.' :
            'Нет подходящих предложений. Измените длительность, корты или дату.') + '</p>') +
        '<button type="button" class="phab-sch-btn" data-sch-action="check">Проверить другой интервал</button>' +
        (state.viva.upcomingDays.length ? '<div class="phab-sch-card"><h3>Дни с записями ЦУП</h3>' +
          state.viva.upcomingDays.map(function (date) {
            return '<button type="button" class="phab-sch-btn" data-sch-action="review-day" data-day="' +
              escapeHtml(date) + '">' + escapeHtml(formatDateLabel(date)) + '</button>';
          }).join('') + '</div>' : '');
    }

    function revealInterval(slot) {
      state.hiddenCourts.delete(slot.courtId);
      state.source = 'all';
      state.filter = 'all';
      state.search = '';
      state.mode = 'normal';
      renderStationOptions();
      openVivaCheck(slot.courtId, slot.startMinute, slot.durationMinutes);
      scrollToMinute(slot.startMinute);
      var col = Array.prototype.find.call(els.grid.querySelectorAll('.phab-sch-col'), function (c) {
        return c.getAttribute('data-court-id') === slot.courtId;
      });
      if (col) els.gridScroll.scrollLeft += col.getBoundingClientRect().left - els.gridScroll.getBoundingClientRect().left - 70;
      checkViva(els.drawer.querySelector('[data-sch-form="check"]'));
    }


    function visibleOccurrences() {
      return state.occurrences.filter(function (item) {
        if (state.reviewIssues && state.source !== 'all' && item.source !== state.source) return false;
        if (state.mode === 'attention' && !item.issue && !item.reviewFlag) return false;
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
      if (state.viva && (!state.viva.available || state.viva.stale || !Number.isFinite(state.lastLoadedAt) || Math.abs(Date.now() - state.lastLoadedAt) > 60000)) {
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
        button.setAttribute('aria-pressed', String(button.getAttribute('data-mode') === state.mode));
      });
      var canWrite = state.permissions && state.permissions.write;
      els.createButton.style.display = canWrite || state.viva ? '' : 'none';
      els.createButton.textContent = state.viva ? 'Проверить время' : '＋ Создать';
      els.attentionCount.textContent = String(state.reviewIssues ? state.reviewIssues.length : state.summary ? state.summary.attentionCount : 0);
      els.modeLabel.textContent = state.reviewIssues ? 'Расхождения' : 'Проблемы';
      els.find.textContent = state.reviewIssues ? 'Найти окно' : 'Найти слот';
      reviewControls();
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
      els.find.disabled = state.reviewIssues ? false :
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
      if (state.reviewIssues && (state.source !== 'all' || state.filter !== 'all' || state.search || state.mode === 'attention')) {
        els.empty.innerHTML = '<div class="phab-sch-empty">Серым отмечено занятое время вне фильтра. Проверка учитывает все источники.</div>';
        els.empty.style.display = '';
        return;
      }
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
      clearDrag();
      var resources = state.reviewIssues ? shownCourts() : state.resources;
      var visible = visibleOccurrences();
      var matches = new Set(visible);
      if (state.reviewIssues) visible = state.occurrences;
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
      var verified = showRentals && (!state.reviewIssues || reviewReady()) && (!state.lunda || state.lunda.available) && state.viva.closuresVerified && Date.now() - state.lastLoadedAt <= 60000;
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
          var fullClosure = state.viva.closedAllDay ? state.viva.closedAllDay.indexOf(resource.id) >= 0 : closedUntil >= 1380;
          if (verified && fullClosure) note = 'Закрыт весь день';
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
        if (state.simulation && state.drawer && state.drawer.kind === 'simulation') {
          var tests = [];
          state.simulation.entries.filter(function (e) {
            return e.simulatedInput && e.courtId === resource.id && e.status !== 'CANCELLED' && e.status !== 'PAST';
          }).sort(function (a,b) { return a.startMinute - b.startMinute; }).forEach(function (e) {
            var last = tests[tests.length - 1];
            if (last && last.end > e.startMinute) {
              last.end = Math.max(last.end,e.startMinute + e.durationMinutes);
              last.sources.add(simNames[e.source]);
              last.status = 'CONFLICT';
            } else {
              tests.push({start:e.startMinute,end:e.startMinute + e.durationMinutes,status:e.status,
                source:e.source,sources:new Set([simNames[e.source]])});
            }
          });
          tests.forEach(function (e) {
            var alert = e.status !== 'SIMULATED' || !state.simulation.ready;
            html += '<div class="phab-sch-sim' + (alert ? ' is-alert' : e.source === 'CUP' ? ' is-cup' : '') +
              '" style="top:' + ((e.start-start)*hourHeight/60+2) + 'px;height:' + ((e.end-e.start)*hourHeight/60-4) +
              'px"><strong>Тест · ' + Array.from(e.sources).join(' + ') + '</strong>' + formatRange(e.start,e.end-e.start) +
              '<span>' + (alert ? (!state.simulation.ready ? 'Нужна сверка' : simLabels[e.status]) :
                e.source === 'CUP' ? '→ Viva и Лунда' : '→ ЦУП и Viva') + '</span></div>';
          });
        }
        if (state.desk) state.desk.holds.forEach(function (h) {
          if (h.courtId !== resource.id) return;
          html += '<div class="phab-sch-hold' + (holdConflict(h) ? ' is-conflict' : '') + '" style="top:' +
            ((h.startMinute-start)*hourHeight/60+2) + 'px;height:' + (h.durationMinutes*hourHeight/60-4) +
            'px"><strong>' + formatRange(h.startMinute,h.durationMinutes) + '</strong>Удержание ЦУП до ' + deskTime(h.expiresAt) + '</div>';
        });
        items.forEach(function (item) {
          var visibleStart = Math.max(item.startMinute, start);
          var visibleEnd = Math.min(end, item.startMinute + item.durationMinutes);
          if (visibleEnd <= visibleStart) return;
          var top = ((visibleStart - start) / 60) * hourHeight + 2;
          var height = Math.max(24, ((visibleEnd - visibleStart) / 60) * hourHeight - 4);
          var muted = state.reviewIssues && !matches.has(item);
          if (muted) item = {id:item.id, title:'Занято · вне фильтра', source:item.source, paired:item.paired,
            startMinute:item.startMinute, durationMinutes:item.durationMinutes, type:item.type};
          var meta = typeMeta(item.type);
          var classes = ['phab-sch-event', 'is-' + meta.tone];
          if (!muted && item.source === 'VIVA') classes.push('is-viva');
          if (state.viva && item.source === 'LUNDA') classes.push('is-lunda');
          if (item.paired) classes.push('is-paired');
          if (muted) classes.push('is-muted');
          if (state.reviewIssues && midnight + visibleEnd * 60000 <= now) classes.push('is-past');
          if (item.issueType === 'overlap') classes.push('is-overlap');
          if (item.issue || item.reviewFlag || (item.lundaSync && item.lundaSync !== 'SYNCED')) classes.push('has-issue');
          if (item.id === state.selectedId) classes.push('is-selected');
          if (height < 46) classes.push('is-short');
          html += '<button type="button" class="' + classes.join(' ') + '" data-sch-action="open-event" ' +
            'data-event-id="' + escapeHtml(item.id) + '" style="top:' + top + 'px;height:' + height + 'px" ' +
            'aria-label="' + escapeHtml((item.source === 'LK2' || item.source === 'LUNDA' || item.source === 'VIVA' ? '' : meta.label + ' ') + item.title + ' ' + (item.lundaSync ? lundaLabel(item) + ' ' : '') + formatRange(item.startMinute, item.durationMinutes)) + '">' +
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

    function openVivaCheck(courtId, minute, duration) {
      if (!state.viva || !state.loaded) return;
      state.selectedId = null;
      state.drawer = { kind: 'check', courtId: courtId || shownCourts()[0].id, duration: duration,
        minute: Math.max(660, Math.min(1350, minute || 660)) };
      renderDrawer();
      renderGrid();
      var first = els.drawer.querySelector('select');
      if (first) first.focus();
      if (window.innerWidth <= 1080) els.drawer.scrollIntoView({block:'nearest'});
    }

    var deskLabels = {
      SAVED:'Сохранён черновик',
      LIMIT:'У вас уже два удержания. Снимите одно или дождитесь окончания',
      CONFIRMED:'Из карточки создана тестовая бронь', HELD:'Удержание создано', RELEASED:'Удержание снято', ENDED:'Удержание завершено',
      OFFER:'Есть предложение Viva', BUSY:'Занято', CLOSED:'Техническое закрытие', CONCURRENT:'Одновременная проверка',
      NOT_OFFERED:'Нет предложения Viva', IN_USE:'Уже удерживается в ЦУП', UNAVAILABLE:'Доступность не подтверждена'
    };

    function deskTime(at) {
      return new Date(at + 10800000).toISOString().slice(11,19);
    }

    function deskSlot(item) {
      return escapeHtml(resourceName(item.courtId) + ' · ' + formatRange(item.startMinute,item.durationMinutes));
    }

    function holdConflict(h) {
      return state.occurrences.some(function (s) {
        return s.courtId === h.courtId && s.startMinute < h.startMinute + h.durationMinutes &&
          h.startMinute < s.startMinute + s.durationMinutes;
      });
    }

    function currentOffer(h) {
      var age = state.deskNow - h.checkedAt + Math.max(0,Date.now()-state.deskReceived);
      return h.availability === 'OFFER' && reviewReady() && !!h.checkedAt && age >= 0 && age <= 60000;
    }

    function watchText(h) {
      if (!h.availability) return '';
      var label = deskLabels[h.availability] || deskLabels.UNAVAILABLE;
      if (h.availability === 'OFFER' && !currentOffer(h)) {
        label = deskLabels.UNAVAILABLE;
      }
      return label + (h.checkedAt ? ' · ' + deskTime(h.checkedAt) : ' · повторная сверка');
    }

    function ownedCard(id) {
      return state.desk && state.desk.canHold && state.stationId === 'Zavidovo' && state.desk.holds.find(function (h) {
        return h.id === id && h.mine && Number.isInteger(h.cardVersion);
      });
    }

    function paintCardStatus() {
      var draft = state.drawer;
      if (!draft || draft.kind !== 'card') return;
      var h = ownedCard(draft.id);
      if (!h || Date.now() >= draft.until) {
        state.drawer = null;
        renderDrawer();
        showToast('Удержание завершено или доступ изменился.',true);
        return;
      }
      var status = els.drawer.querySelector('[data-card-status]');
      if (!status) return;
      var good = currentOffer(h);
      status.className = 'phab-sch-watch' + (good ? '' : ' is-alert');
      var label = watchText(h);
      if (status.textContent !== label) status.textContent = label;
      var left = Math.max(0,Math.ceil((draft.until-Date.now())/1000));
      els.drawer.querySelector('[data-card-clock]').textContent = Math.floor(left/60) + ':' + ('0'+left%60).slice(-2);
      var confirm = els.drawer.querySelector('[data-card-confirm]');
      if (confirm) confirm.disabled = draft.saving || !state.simulation || h.cardVersion > draft.version;
      if (draft.version != null && h.cardVersion > draft.version && !draft.saving) {
        els.drawer.querySelector('[data-card-message]').textContent = 'Есть новая версия. Откройте карточку заново.';
        els.drawer.querySelector('[data-card-save]').disabled = true;
      }
    }

    function renderCard(draft) {
      var h = ownedCard(draft.id);
      if (!h || !draft.data) return;
      var data = draft.data;
      var f = data.fields || {customer:'',phone:'',coach:'',activity:'COURT_RENTAL',participants:2,
        priceKopecks:null,payment:'UNPAID',note:''};
      var prev = data.suggestion;
      els.drawer.innerHTML = '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ЗАВИДОВО · ЧЕРНОВИК</p>' +
        '<h2>Будущая бронь</h2></div><button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
        '<div class="phab-sch-card-slot"><strong>' + deskSlot(h) + '</strong><b data-card-clock></b><small>' +
        escapeHtml(formatDateLabel(state.date)) + ' · до ' + deskTime(h.expiresAt) + ' МСК</small></div>' +
        '<div role="status" data-card-status></div>' +
        '<form autocomplete="off" class="phab-sch-form" data-sch-form="card"><div class="phab-sch-form-grid">' +
        '<label class="phab-sch-form-field is-full">Клиент<input name="customer" required maxlength="80" placeholder="Имя и фамилия"></label>' +
        (prev ? '<button type="button" data-sch-action="reuse-customer" class="phab-sch-reuse">Из другой карточки · ' +
          escapeHtml(prev.customer) + '</button>' : '') +
        '<label class="phab-sch-form-field is-full">Телефон<input type="tel" name="phone" maxlength="24" placeholder="Необязательно"></label>' +
        '<label class="phab-sch-form-field is-full">Занятие<select name="activity">' +
        '<option value="COURT_RENTAL">Аренда корта</option><option value="OPEN_GAME">Открытая игра</option>' +
        '<option value="PERSONAL_TRAINING">Персональная тренировка</option><option value="GROUP_TRAINING">Групповая тренировка</option>' +
        '<option value="TOURNAMENT">Турнир</option></select></label>' +
        '<label class="phab-sch-form-field">Тренер<input name="coach" maxlength="80" placeholder="Без тренера"></label>' +
        '<label class="phab-sch-form-field">Участники<input name="participants" type="number" required min="1" max="100"></label>' +
        (prev && prev.coach ? '<button type="button" data-sch-action="reuse-coach" class="phab-sch-reuse">Тренер · ' +
          escapeHtml(prev.coach) + '</button>' : '') +
        '<label class="phab-sch-form-field">Стоимость, ₽<input name="price" inputmode="decimal" maxlength="10" required placeholder="0,00"></label>' +
        '<label class="phab-sch-form-field">Отметка об оплате<select name="payment"><option value="UNPAID">Не оплачено</option>' +
        '<option value="PARTIAL">Частично</option><option value="PAID">Оплачено</option><option value="FREE">Бесплатно</option></select></label>' +
        '<label class="phab-sch-form-field is-full">Комментарий<input name="note" maxlength="300" placeholder="Пожелания к занятию"></label>' +
        '</div><p class="phab-sch-viva-note">Только для вас до конца удержания. Сохранение не бронирует корт и не проводит оплату. Сверяем только корт, без тренера и тарифа.</p>' +
        '<button type="submit" class="phab-sch-btn" data-card-save>Сохранить черновик</button>' +
        (state.simulation && state.simulation.confirmation ?
          '<div class="phab-sch-watch">Тест · после подтверждения удержание закончится. В реестре останутся только корт и время. Данные клиента будут удалены.</div>' +
          faultOptions() + '<button type="submit" class="phab-sch-btn is-primary" data-card-confirm>Подтвердить в тестовом ЦУП</button>' : '') +
        '<span class="phab-sch-viva-note" role="status" data-card-message></span></form>';
      var fields = els.drawer.querySelector('form').elements;
      ['customer','phone','coach','activity','participants','payment','note'].forEach(function (k) { fields[k].value = f[k]; });
      fields.price.value = f.priceKopecks == null ? '' : (f.priceKopecks/100).toFixed(2).replace('.',',');
      draft.version = data.version;
      paintCardStatus();
    }

    async function openCard(id) {
      var h = ownedCard(id);
      if (!h || !state.loaded || state.error) return;
      var draft = {kind:'card',id:id,until:state.deskReceived + h.expiresAt-state.deskNow};
      state.drawer = draft;
      state.panelMarkup = null;
      state.selectedId = null;
      els.drawer.innerHTML = '<p role="status">Загружаем карточку…</p>';
      els.drawer.scrollTop = 0;
      if (window.innerWidth <= 1080) els.drawer.scrollIntoView({block:'start'});
      try {
        var data = await apiRequest('/admin/scheduling/holds/' + encodeURIComponent(id) + '/card',
          {method:'GET',signal:AbortSignal.timeout(12000)});
        if (state.drawer !== draft) return;
        if (!ownedCard(id) || data.id !== id || data.date !== state.date || data.courtId !== h.courtId ||
            data.startMinute !== h.startMinute || data.durationMinutes !== h.durationMinutes || data.expiresAt !== h.expiresAt) throw new Error();
        draft.data = data;
        renderCard(draft);
        if (state.drawer === draft) els.drawer.querySelector('[name="customer"]').focus({preventScroll:true});
      } catch (_) {
        if (state.drawer !== draft) return;
        state.drawer = null;
        renderDrawer();
        showToast('Не удалось открыть карточку. Проверьте удержание и доступ.',true);
        loadDay({silent:true});
      }
    }

    async function saveCard(form, confirm) {
      var draft = state.drawer;
      if (!draft || draft.kind !== 'card' || !ownedCard(draft.id) || draft.saving || Date.now() >= draft.until) return;
      var fields = form.elements;
      var message = form.querySelector('[data-card-message]');
      var price = fields.price.value.trim().replace(',','.');
      if (!/^\d{1,7}(\.\d{1,2})?$/.test(price) || (Number(price) === 0) !== (fields.payment.value === 'FREE')) {
        message.textContent = 'Для бесплатного занятия укажите 0 ₽. Для остальных укажите положительную сумму.';
        return;
      }
      var body = {version:draft.version, customer:fields.customer.value.trim(), phone:fields.phone.value.trim(),
        activity:fields.activity.value, participants:Number(fields.participants.value), coach:fields.coach.value.trim(),
        priceKopecks:Math.round(Number(price)*100),payment:fields.payment.value,note:fields.note.value.trim()};
      if (!body.customer || body.phone && !/^\d{10,15}$/.test(body.phone.replace(/\D/g,''))) {
        message.textContent = 'Укажите имя и проверьте номер телефона.'; return;
      }
      var signature = JSON.stringify(body);
      if (!window.crypto || !window.crypto.randomUUID) {
        message.textContent = 'Для сохранения откройте ЦУП по HTTPS в современном браузере.';
        return;
      }
      if (draft.signature !== signature) { draft.signature = signature; draft.key = window.crypto.randomUUID(); }
      draft.saving = true;
      message.textContent = 'Сохраняем…';
      var controls = Array.from(form.elements);
      controls.forEach(function (el) { el.disabled = true; });
      try {
        if (!confirm || draft.saved !== signature) {
          var reply = await apiRequest('/admin/scheduling/holds/' + encodeURIComponent(draft.id) + '/card',
            {method:'POST',body:body,idempotencyKey:draft.key,signal:AbortSignal.timeout(12000)});
          if (state.drawer !== draft || !form.isConnected) return;
          if (reply.outcome !== 'SAVED' || reply.version !== draft.version+1) throw new Error();
          draft.version = reply.version;
          draft.data.version = reply.version;
          draft.data.fields = body;
          draft.saved = JSON.stringify(Object.assign({},body,{version:reply.version}));
          draft.signature = null;
        }
        if (confirm && state.simulation && state.simulation.confirmation && ownedCard(draft.id)) {
          var command = {stationId:'Zavidovo',action:'CONFIRM',source:'CUP',date:draft.data.date,
            holdId:draft.id,cardVersion:draft.version};
          if (fields.fault.value) command.fault = fields.fault.value;
          var stamp = JSON.stringify(command);
          if (stamp !== draft.stamp) { draft.stamp = stamp; draft.confirmKey = randomKey(); }
          message.textContent = 'Проверяем время в Viva и подтверждаем в тестовом реестре…';
          // The server may already have consumed the hold. Replay only this exact
          // command, once, while the originating card is still open.
          var submitConfirmation = function () {
            return apiRequest('/admin/scheduling/holds/simulation',
              {method:'POST',body:command,idempotencyKey:draft.confirmKey,signal:AbortSignal.timeout(18000)});
          };
          var result;
          try {
            result = await submitConfirmation();
          } catch (error) {
            if (error.status && [408,502,503,504].indexOf(error.status) < 0) throw error;
            if (state.drawer !== draft || !form.isConnected) return;
            message.textContent = 'Ответ не получен. Проверяем результат подтверждения…';
            await new Promise(function (resolve) { window.setTimeout(resolve,350); });
            if (state.drawer !== draft || !form.isConnected) return;
            result = await submitConfirmation();
          }
          if (state.drawer !== draft) return;
          if (result.mode !== 'SIMULATION' || !result.id || !simLabels[result.status]) throw new Error();
          state.drawer = {kind:'simulation',focusId:result.id,rebuild:true};
          state.panelMarkup = null;
          els.drawer.innerHTML = '<p role="status">Обновляем синхронизацию…</p>';
          if (window.innerWidth <= 1080) els.drawer.scrollIntoView({block:'start'});
          els.drawer.scrollTop = 0;
          showToast('Бронь в тестовом ЦУП · ' + simLabels[result.status]);
          await loadDay({silent:true});
          return;
        }
        message.textContent = 'Черновик сохранён до конца удержания.';
        loadDay({silent:true});
      } catch (e) {
        if (state.drawer !== draft || !form.isConnected) return;
        if (confirm && command) {
          message.textContent = ({SIMULATION_BUSY:'Время уже занято. Проверьте расписание.',
            SIMULATION_NO_OFFER:'Viva не подтвердила доступность. Черновик сохранён до конца удержания.',
            SIMULATION_BUSY_READING:'Идёт сверка другого дня. Повторите через несколько секунд.',
            SIMULATION_UNAVAILABLE:'Нет свежей сверки. Повторите до конца удержания.',
            SIMULATION_RETRY:'Пауза после сбоя сверки. Повторите через минуту.',
            SIMULATION_LIMIT:'Слишком много попыток. Повторите через минуту.',
            SCHEDULE_CARD_VERSION:'Карточка изменилась. Откройте её заново.'})[e.code] ||
            'Проверьте журнал синхронизации. Если удержание действует, повторите подтверждение.';
          loadDay({silent:true});
          return;
        }
        if (e.status === 401 || e.status === 403) {
          state.drawer = null;
          state.desk = null;
          renderDrawer();
          showToast('Удержание завершено или доступ изменился.',true);
          loadDay({silent:true});
          return;
        }
        message.textContent = e.status === 409 ? 'Карточка уже изменена. Откройте её заново.' :
          e.status === 400 ? 'Проверьте поля карточки.' : 'Сохранение не подтверждено. Повторите попытку.';
      } finally {
        draft.saving = false;
        controls.forEach(function (el) { el.disabled = false; });
        if (state.drawer === draft) paintCardStatus();
      }
    }


    var simNames = {CUP:'ЦУП', LUNDA:'Лунда', VIVA:'Viva', REGISTRY:'Реестр'};
    var simLabels = {PENDING:'Ожидает сверки', SIMULATED:'Имитация выполнена', MISSING:'Исчезла из ответа · нужна сверка',
      REVIEW:'Нужно проверить', PAST:'Завершено', CONFLICT:'Конфликт', CANCELLED:'Отменено',
      IMPORT:'Получена запись', UPDATE:'Изменение', CREATE:'Создание', MOVE:'Перенос', CANCEL:'Отмена',
      BLOCK:'Блокировка', REMOVE:'Снятие блока', CONFIRM:'Подтверждение из карточки',
      PARTIAL:'Синхронизация не завершена', VERIFY:'Проверяем ответ', MANUAL:'Нужно вмешательство',
      FAILED:'Сбой при синхронизации', UNCERTAIN:'Ответ потерян', RECOVERED:'Подтверждено после сверки', RETRY:'Ручная проверка'};

    function faultOptions() {
      if (!state.simulation || !state.simulation.confirmation) return '';
      return '<details><summary>Проверить сбой</summary><label class="phab-sch-form-field">Следующая операция' +
        '<select name="fault"><option value="">Без сбоя</option>' +
        ['VIVA','LUNDA'].map(function (target) {
          return '<option value="' + target + '_DOWN">' + simNames[target] + ' · временный отказ</option>' +
            '<option value="' + target + '_LOST">' + simNames[target] + ' · потеря ответа</option>' +
            '<option value="' + target + '_STOP">' + simNames[target] + ' · длительный отказ</option>';
        }).join('') + '</select></label></details>';
    }

    function recoveryInfo(row) {
      var pending = row.recovery;
      if (!pending) return '';
      var note = pending.removing ? 'Снятие блокировки' : 'Подтверждение блокировки';
      var next = row.status === 'PAST' ? 'Время прошло. Отмените тест.' :
        row.status === 'CONFLICT' || row.status === 'REVIEW' ?
        'Устраните пересечение и повторите сверку или отмените тест.' :
        pending.nextAt == null ? 'Автоповторы остановлены. Нужна ручная сверка.' :
        'Автосверка с ' + deskTime(pending.nextAt) + ' МСК.';
      return '<div class="phab-sch-watch is-alert">' + simNames[pending.target] + ' · ' + note +
        ' · попыток ' + Number(pending.attempts) + '. ' + next + '</div>' +
        (pending.canRetry ? simButton('retry','Сверить и повторить',row.id) : '');
    }

    function simButton(action, text, id) {
      return '<button type="button" class="phab-sch-btn" data-sch-action="sim-' + action +
        '" data-id="' + escapeHtml(id || '') + '">' + text + '</button>';
    }
    function syncHealth(sim) {
      var c = sim.connection;
      if (!c) return '';
      var names = {SIMULATED:'имитация', STARTING:'ждём первую сверку', OBSERVED:'читаем изменения',
        CATCHING_UP:'загружаем изменения', STALE:'данные устарели', FAILED:'сбой чтения изменений'};
      var missingDay = state.lunda && !state.lunda.available;
      var warning = missingDay || c.lunda === 'FAILED' || c.lunda === 'STALE';
      var plans = Array.isArray(c.plans) ? c.plans : [];
      function count(target) { return plans.filter(function (p) { return p.target === target; }).length; }
      return '<div class="phab-sch-watch' + (warning ? ' is-alert' : '') + '" role="status">' +
        '<strong>Лунда · ' + (names[c.lunda] || 'нет сведений') + '</strong>' +
        (c.changesAt ? ' · ' + deskTime(c.changesAt) + ' МСК' : '') +
        (missingDay ? '<div>Лунда · расписание дня недоступно</div>' : '') +
        (c.failures ? '<div>' + ({CURSOR:'Остановлено продвижение по изменениям',DETAIL:'Нужна проверка данных брони',
          LIMIT:'Лимит запросов Лунды'}[c.reason] || 'Нет ответа Лунды') + ' · сбоев подряд ' + Number(c.failures) + '</div>' : '') +
        (c.pendingDays ? '<div>Дней на повторную сверку · ' + Number(c.pendingDays) + '</div>' :
          c.complete ? '<div>Проверены все 183 дня</div>' : '') +
        '<div>Viva и ЦУП · ' + (sim.ready ? deskTime(sim.checkedAt) + ' МСК' : 'нужна свежая сверка') + '</div>' +
        '<div>План за день · в Viva ' + count('VIVA') + ' · в Лунду ' + count('LUNDA') + '</div>' +
        '<strong>Отправка выключена</strong></div>';
    }

    function renderSimulation() {
      var draft = state.drawer, sim = state.simulation;
      var edit = draft.edit;
      var observing = sim.connection && sim.connection.lunda !== 'SIMULATED';
      if (!els.drawer.querySelector('[data-sim-list]') || draft.rebuild || draft.observing !== observing) {
        draft.rebuild = false;
        draft.observing = observing;
        var offer = edit || (state.viva.reviewStarts || []).find(function (s) { return s.durationMinutes >= 60; }) || {};
        var times = '';
        for (var t = 660; t <= 1320; t += 30) {
          times += '<option value="' + t + '"' + (t === offer.startMinute ? ' selected' : '') + '>' + formatTime(t) + '</option>';
        }
        els.drawer.innerHTML = '<div class="phab-sch-drawer-head"><div><p class="phab-sch-kicker">ЗАВИДОВО · ' +
          escapeHtml(formatDateLabel(state.date)) + '</p><h2>Проверка синхронизации</h2></div>' +
          '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
          '<div data-sync-health></div><p class="phab-sch-viva-note">Тестовый реестр. ' +
          (observing ? 'Читаем расписание Viva и Лунды.' : 'Читаем расписание Viva и моделируем Лунду.') +
          ' Тестовые блокировки не закрывают продажу в клубе.</p>' +
          '<div data-sim-focus></div><form class="phab-sch-form" data-sch-form="simulation"><div class="phab-sch-form-grid">' +
          (edit ? '<strong>Перенос · ' + simNames[edit.source] + '</strong>' +
            '<label class="phab-sch-form-field is-full">Новая дата<input type="date" name="date" required value="' +
            escapeHtml(state.date) + '"></label>' :
            '<label class="phab-sch-form-field is-full">Источник брони<select name="source"><option value="CUP">ЦУП → Viva и Лунда</option>' +
            (observing ? '' : '<option value="LUNDA">Лунда → ЦУП и Viva</option>') + '</select></label>') +
          '<label class="phab-sch-form-field is-full">Корт<select name="courtId">' + courtOptions(offer.courtId) + '</select></label>' +
          '<label class="phab-sch-form-field">Начало, МСК<select name="startMinute">' + times + '</select></label>' +
          '<label class="phab-sch-form-field">Длительность<select name="durationMinutes">' +
          [60,90,120].map(function (n) { return '<option value="' + n + '"' + (edit && n === edit.durationMinutes ? ' selected' : '') +
            '>' + n + ' мин</option>'; }).join('') + '</select></label></div>' +
          faultOptions() +
          '<button type="submit" class="phab-sch-btn is-primary">' + (edit ? 'Проверить перенос' : 'Смоделировать бронь') + '</button>' +
          (edit ? simButton('reset','Назад') : '') + '<div role="status" data-sim-status></div></form>' +
          '<div data-sim-list></div>';
      }
      var health = syncHealth(sim);
      if (draft.health !== health || !els.drawer.querySelector('[data-sync-health]').innerHTML) {
        els.drawer.querySelector('[data-sync-health]').innerHTML = health;
        draft.health = health;
      }
      var list = els.drawer.querySelector('[data-sim-list]');
      function renderRow(e) {
        var links = e.copies.map(function (copy) {
          return simNames[copy.target] + (copy.current ? '' : ' (прежнее время · ' + escapeHtml(copy.date) + ' · ' + deskSlot(copy) + ')');
        }).join(', ');
        var targets = e.source === 'CUP' ? ['VIVA','LUNDA'] : [e.source === 'VIVA' ? 'LUNDA' : 'VIVA'];
        var details = targets.map(function (target) {
          var copy = e.copies.find(function (c) { return c.target === target; });
          var waiting = e.recovery && e.recovery.target === target;
          var removed = e.status === 'CANCELLED' || (e.recovery && e.recovery.removing && !copy);
          var label = removed ? 'Снято' : waiting && e.recovery.removing ? 'Снятие не подтверждено' :
            waiting && copy && copy.current ? 'Нет ответа' : copy && copy.current ? 'Тестовая блокировка подтверждена' :
            copy ? 'Прежнее время · ' + escapeHtml(copy.date) + ' · ' + deskSlot(copy) : 'Нет блокировки';
          return '<div class="phab-sch-dest' + (waiting || (!removed && (!copy || !copy.current)) ? ' is-wait' : '') +
            '"><b>' + simNames[target] + '</b><span>' + label + '</span></div>';
        }).join('');
        return '<li><small>' + (e.fromCard ? 'Из карточки · ' : '') + simNames[e.source] + (e.source === 'CUP' ? '' : ' → ЦУП') + ' · ' + simLabels[e.status] + '</small><strong>' +
          deskSlot(e) + '</strong>' + (attention(e) ? details :
            '<span>' + (links ? 'Имитация блокировки · ' + links : 'Без блокировок') + '</span>') +
          recoveryInfo(e) + (e.editable ? '<div>' + (e.recovery ? '' : simButton('move','Перенести',e.id) + ' ') +
            simButton('cancel','Отменить тест',e.id) + '</div>' : '') + '</li>';
      }
      var attention = function (e) { return !edit && (e.id === draft.focusId || e.recovery); };
      var focus = sim.entries.filter(attention).map(renderRow).join('');
      var important = els.drawer.querySelector('[data-sim-focus]');
      if (draft.focus !== focus || important.innerHTML === '') {
        important.innerHTML = focus ? '<ol class="phab-sch-journal" aria-live="polite">' + focus + '</ol>' : '';
        draft.focus = focus;
      }
      var rows = sim.entries.slice().reverse().filter(function(e){return !attention(e);}).map(renderRow).join('');
      var log = sim.journal.map(function (r) {
        return '<li>' + deskTime(r.at) + ' · ' + simNames[r.source] + ' → ' + simNames[r.target] + ' · ' + simLabels[r.action] + '</li>';
      }).join('');
      var html = '<p class="phab-sch-subtitle">' + (sim.ready ? 'Сверено в ' + deskTime(sim.checkedAt) + ' МСК' :
        'Свежей сверки нет. Ниже последние сохранённые результаты.') + '</p><ol class="phab-sch-journal">' +
        (sim.total > sim.entries.length ? '<li>Показано ' + sim.entries.length + ' из ' + Number(sim.total) + '</li>' : '') +
        (rows || (focus ? '' : '<li>Записей за день пока нет.</li>')) + '</ol>' +
        (log ? '<details><summary>Журнал имитации</summary><ol class="phab-sch-journal">' + log + '</ol></details>' : '');
      if (draft.list !== html) { list.innerHTML = html; draft.list = html; }
    }

    async function runSimulation(form, cancel, retry) {
      var draft = state.drawer;
      if (!state.simulation || !draft || draft.kind !== 'simulation' || state.saving) return;
      var row = cancel || draft.edit;
      var fields = new FormData(form);
      var body = {stationId:'Zavidovo',date:state.date,source:row ? row.source : fields.get('source'),
        action:retry ? 'RETRY' : cancel ? 'CANCEL' : row ? 'MOVE' : 'CREATE'};
      if (!retry && fields.get('fault')) body.fault = fields.get('fault');
      if (row) { body.id = row.id; body.revision = row.revision; }
      if (!cancel) {
        if (draft.edit) body.date = fields.get('date');
        body.courtId = fields.get('courtId');
        body.startMinute = Number(fields.get('startMinute'));
        body.durationMinutes = Number(fields.get('durationMinutes'));
      }
      var signature = JSON.stringify(body);
      if (signature !== draft.signature) { draft.signature = signature; draft.key = randomKey(); }
      var message = form.querySelector('[data-sim-status]');
      state.saving = true;
      message.textContent = retry ? 'Повторно сверяем…' : cancel ? 'Снимаем тестовые блокировки…' : 'Сверяем с Viva…';
      var controls = els.drawer.querySelectorAll('button,select');
      controls.forEach(function (b) { b.disabled = true; });
      try {
        var res = await apiRequest('/admin/scheduling/holds/simulation',
          {method:'POST',body:body,idempotencyKey:draft.key,signal:AbortSignal.timeout(15000)});
        if (state.drawer !== draft) return;
        if (res.mode !== 'SIMULATION' || !simLabels[res.status]) throw new Error();
        draft.signature = null;
        if (form.elements.fault && !retry) form.elements.fault.value = '';
        if (retry || draft.focusId === res.id) draft.focusId = res.id;
        if (draft.edit && body.date !== state.date) {
          state.date = body.date;
          state.drawer = null;
          showToast('Тестовая запись перенесена. Открываем выбранную дату.');
          return;
        }
        if (draft.edit) { draft.edit = null; draft.rebuild = true; draft.list = null; renderSimulation(); }
        els.drawer.querySelector('[data-sim-status]').textContent = simLabels[res.status] + ' · только тестовый реестр';
      } catch (e) {
        message.textContent = ({SIMULATION_NO_CHANGE:'Выберите другое время или корт.', SIMULATION_LIMIT:'Достигнут лимит тестовых операций.', SIMULATION_BUSY:'Корт уже занят или удерживается.', SIMULATION_STALE:'Время прошло или данные устарели.',
          SIMULATION_NO_OFFER:'Viva не подтвердила доступность на весь интервал.', SIMULATION_VERSION:'Запись изменилась. Выберите её заново.',
          SIMULATION_UNRESOLVED:'Сначала завершите синхронизацию.', SIMULATION_INVALID:'Проверьте время, длительность и направление сбоя.', SIMULATION_BUSY_READING:'Идёт сверка другого дня. Повторите через несколько секунд.'
        })[e.code] || 'Результат не подтверждён. Проверьте журнал и повторите попытку.';
      } finally {
        controls.forEach(function (b) { b.disabled = false; });
        state.saving = false;
        if (state.drawer === draft) loadDay({silent:true});
        else if (!state.drawer && state.date === body.date && state.stationId === 'Zavidovo') loadDay();
      }
    }


    function deskPanel() {
      if (!state.desk) return '';
      return (state.simulation ? simButton('open','Синхронизация · тест' + (state.simulation.unresolved ? ' · требуют сверки ' + Number(state.simulation.unresolved) : '')) : '') +
        '<button type="button" class="phab-sch-btn" data-sch-action="journal">Журнал проверок</button>' +
        state.desk.holds.map(function (h) {
          return '<div class="phab-sch-hold"><strong>' + deskSlot(h) + '</strong>' +
            '<span>' + (h.mine ? 'Ваше удержание' : 'Удерживает коллега') + ' до ' + deskTime(h.expiresAt) +
            ' МСК · только ЦУП</span>' +
            (h.availability ? '<strong role="status">' + escapeHtml(watchText(h)) + '</strong>' :
              holdConflict(h) ? '<strong>Появилась занятость. Сверьте расписание.</strong>' : '') +
            (h.id && Number.isInteger(h.cardVersion) ? '<button type="button" class="phab-sch-btn is-primary" data-sch-action="open-card" data-id="' +
              escapeHtml(h.id) + '">' + (h.cardVersion ? 'Открыть черновик' : 'Будущая бронь') + '</button>' : '') +
            (h.id && state.desk.canHold ? '<button type="button" class="phab-sch-btn" data-sch-action="release-hold" data-id="' +
              escapeHtml(h.id) + '">Снять удержание</button>' : '') + '</div>';
        }).join('');
    }

    function recheckReason(code) {
      if (code === 'LUNDA_READ') return 'не удалось прочитать расписание Лунды';
      if (code === 'CUP_READ') return 'не удалось прочитать расписание ЦУП';
      if (code === 'STALE') return 'данные устарели';
      var parts = String(code || '').split('_');
      var stage = {VIVA:'расписание Viva', CLOSURES:'технические закрытия',
        PANORAMIC:'аренда обычных кортов', SINGLE:'аренда сингла'}[parts[0]];
      var reason = {TIMEOUT:'истекло время ожидания', BACKOFF:'пауза после ошибок', BUSY:'идёт другая проверка',
        NETWORK:'нет связи', INVALID:'неполный или некорректный ответ', LIMIT:'лимит запросов',
        ACCESS:'нет доступа', SERVER:'ошибка сервера', FAILED:'сбой чтения'}[parts[1]];
      return stage && reason ? stage + ' · ' + reason : '';
    }

    function journalPanel() {
      var rows = state.desk.journal.map(function (r) {
        var label = deskLabels[r.outcome] || 'Повторите сверку';
        if (r.action === 'RECHECK') {
          var reason = recheckReason(r.reason);
          label = 'Автосверка · ' + label + (reason ? ' · ' + reason : '');
        }
        if (r.action === 'HOLD' && r.outcome !== 'HELD') label = 'Отказ · ' + label;
        if (r.expiresAt) label += r.releasedAt ? ' · снято' :
          r.expiresAt <= state.deskNow ? ' · срок истёк' : ' до ' + deskTime(r.expiresAt);
        return '<li><small>' + escapeHtml(formatDateTime(r.at)) + ' · ' + (r.mine ? 'Вы' : 'Коллега') +
          '</small><strong>' + deskSlot(r) + '</strong><span>' + label + '</span></li>';
      }).join('');
      return '<div class="phab-sch-drawer-head"><h2>Журнал проверок</h2>' +
        '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
        '<p class="phab-sch-subtitle">' + escapeHtml(formatDateLabel(state.date)) + ' · проверки, удержания и черновики · МСК</p>' +
        (rows ? '<ol class="phab-sch-journal">' + rows + '</ol>' : '<p>За выбранный день проверок пока нет.</p>');
    }

    async function changeHold(button, releaseId) {
      if (state.saving || !state.desk || !state.desk.canHold || !state.loaded || state.error) return;
      var date = state.date;
      var body;
      if (!releaseId) {
        var pick = state.holdPick;
        if (!pick || pick.request !== state.checkToken || pick.date !== date || !reviewReady()) {
          showToast('Повторите проверку времени', true); return;
        }
        body = {stationId:state.stationId, date:date, courtId:pick.courtId,
          startMinute:pick.startMinute, durationMinutes:pick.durationMinutes};
      }
      var path = '/admin/scheduling/holds' + (releaseId ? '/' + encodeURIComponent(releaseId) + '/release' : '');
      var key = randomKey();
      var controller = new AbortController();
      var timeout = window.setTimeout(function () { controller.abort(); }, 20000);
      state.saving = true;
      button.disabled = true;
      button.textContent = releaseId ? 'Снимаем…' : 'Проверяем заново…';
      try {
        var response = await apiRequest(path, {method:'POST', body:body, idempotencyKey:key, signal:controller.signal});
        var ok = response.outcome === 'HELD' || response.outcome === 'RELEASED';
        showToast((deskLabels[response.outcome] || 'Обновите сетку') + ' · только ЦУП', !ok);
      } catch (error) {
        showToast(error && error.status === 429 ? 'Слишком много запросов. Повторите через минуту.' :
          isDefinitiveFailure(error) ? 'Действие отклонено. Проверьте права и обновите сетку.' :
          'Результат неизвестен. Проверьте журнал и удержания.',true);
      } finally {
        window.clearTimeout(timeout);
        state.saving = false;
        if (state.stationId === 'Zavidovo' && state.date === date && state.viva) {
          state.checkToken++;
          state.drawer = null;
          state.panelMarkup = null;
          state.holdPick = null;
          state.viva.stale = true;
          state.desk = null;
          renderAll();
          await loadDay({silent:true});
          if (state.date === date && !releaseId && response && response.outcome === 'HELD' && state.simulation &&
              state.simulation.confirmation && !state.drawer && ownedCard(response.id)) await openCard(response.id);
        }
      }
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
        durationOptions(draft.duration || (draft.minute === 1350 ? 30 : 60)) + '</select></label></div>' +
        '<button type="submit" class="phab-sch-btn is-primary" data-sch-submit>' +
        (state.lunda ? 'Сверить с Viva и Лундой' : 'Сверить с Viva') + '</button>' +
        '<p class="phab-sch-viva-note" role="status" data-check-result></p></form>' +
        '<p class="phab-sch-viva-note">Проверка не резервирует корт. ' +
        (state.lunda ? 'Брони в ЦУП, Viva и Лунде не создаются.' : state.reviewIssues ?
          'Лунда не подключена. Проверьте её расписание отдельно.' : 'Бронь и оплату подтверждайте в Viva.') + '</p>';
    }

    async function checkViva(form) {
      var fields = readFormValues(form);
      if (!state.viva || !state.loaded || !form.isConnected) return;
      if (form.querySelector('[data-sch-submit]').disabled) return;
      var params = new URLSearchParams(Object.assign({ date: state.date, stationId: state.stationId }, fields));
      var request = ++state.checkToken;
      var result = form.querySelector('[data-check-result]');
      var submit = form.querySelector('[data-sch-submit]');
      state.holdPick = null;
      result.className = 'phab-sch-viva-note';
      result.textContent = 'Сверяем расписания…';
      submit.disabled = true;
      try {
        var reply = await apiRequest('/admin/scheduling/check?' + params.toString(), { method: 'GET' });
        if (state.checkToken !== request || !form.isConnected) return;
        if (state.reviewIssues) {
          var wasOffered = state.viva.reviewStarts.some(function (s) {
            return s.courtId === fields.courtId && s.startMinute === Number(fields.startMinute) &&
              s.durationMinutes >= Number(fields.durationMinutes);
          });
          var age = Math.abs(Date.now() - Date.parse(reply.checkedAt || ''));
          var expired = !Number.isFinite(age) || age > 60000;
          var wrongCoverage = reply.lundaCoverage !== (state.lunda ? 'OBSERVED' : 'NOT_CONNECTED');
          if (reply.concurrentCheck && reply.status !== 'BUSY') {
            result.classList.add('is-error');
            result.textContent = 'Это время проверяют одновременно. Корт не удерживается. Повторите сверку.';
            return;
          }
          if ((wasOffered && (reply.status === 'BUSY' || reply.offered !== true)) ||
              reply.reason === 'UNAVAILABLE' || (reply.offered && (expired || wrongCoverage))) {
            state.viva.stale = true;
            renderGrid();
            updateStatusLine();
          }
          if (reply.status !== 'BUSY' && (reply.status !== 'UNVERIFIED' || reply.reserved !== false ||
              (reply.offered && (expired || wrongCoverage || reply.reason !== 'REVIEW' || (reply.sources || []).length)))) {
            result.textContent = 'Ответ изменился или устарел. Повторите сверку.';
            return;
          }
        }
        if (reply.status === 'BUSY') {
          result.classList.add('is-error');
          var sources = reply.sources.map(function (s) { return s === 'LUNDA' ? 'Лунда' : s === 'CUP' ? 'ЦУП' : 'Viva'; }).join(' и ');
          result.textContent = reply.held ? 'Время уже удерживается в ЦУП. Обновите сетку.' : !reply.closed ? 'Время занято · ' + sources :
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
            state.reviewIssues ? 'Viva предлагает аренду на весь интервал. Лунда не проверена. Корт не забронирован.' :
              'Viva предлагает аренду на весь интервал. Корт не забронирован.';
          if (state.desk && state.desk.canHold && reviewReady() && [60,90,120].indexOf(Number(fields.durationMinutes)) >= 0) {
            state.holdPick = {request:request,date:state.date,courtId:fields.courtId,
              startMinute:Number(fields.startMinute),durationMinutes:Number(fields.durationMinutes)};
            result.insertAdjacentHTML('beforeend','<br><button type="button" class="phab-sch-btn is-primary" data-sch-action="hold">' +
              'Удержать в ЦУП до 5 минут</button><br>Только для коллег в ЦУП. В Viva корт остаётся доступен.');
          }
          window.setTimeout(function () {
            if (request === state.checkToken && form.isConnected) result.textContent = 'Обновите проверку перед записью.';
          }, 15000);
        } else if (reply.status === 'UNVERIFIED' && reply.checkedAt) {
          result.textContent = 'Видимых пересечений нет. Доступность подтвердите в Viva.';
        } else throw new Error('unverified');
      } catch (error) {
        if (state.checkToken !== request || !form.isConnected) return;
        if (state.reviewIssues && (!error || error.status !== 400)) {
          state.viva.stale = true;
          renderGrid();
          updateStatusLine();
        }
        result.classList.add('is-error');
        result.textContent = error && error.status === 429 ? 'Слишком много запросов. Повторите через минуту.' :
          error && error.status === 400 ? 'Выберите интервал с 11:00 до 23:00.' :
          state.lunda ? 'Проверка не завершена. Уточните занятость в Viva и Лунде.' : 'Проверка не завершена. Уточните занятость в Viva.';
      } finally {
        if (form.isConnected) submit.disabled = false;
      }
    }

    function renderDrawer() {
      if (state.drawer) state.panelMarkup = null;
      if (state.drawer && state.drawer.kind === 'card') {
        paintCardStatus();
        return;
      }
      if (state.simulation && state.drawer && state.drawer.kind === 'simulation') { renderSimulation(); return; }
      if (state.desk && state.drawer && state.drawer.kind === 'journal') {
        var journal = journalPanel();
        if (els.drawer.innerHTML !== journal) els.drawer.innerHTML = journal;
        return;
      }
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
        if (item.source === 'LK2') {
          var canHold = item.canHold && state.permissions.write && !state.error;
          els.drawer.innerHTML = '<div class="phab-sch-drawer-head"><h2>' + escapeHtml(item.title) + '</h2>' +
            '<button type="button" class="phab-sch-close" data-sch-action="close-drawer" aria-label="Закрыть">×</button></div>' +
            '<p>' + escapeHtml(formatDateLabel(item.date) + ' · ' + resourceName(item.courtId) + ' · ' +
              formatRange(item.startMinute, item.durationMinutes)) + '</p>' +
            (canHold ? '<p>Только временный резерв. Оплата и подтверждение брони здесь недоступны.</p>' +
              '<button type="button" class="phab-sch-btn is-primary" data-sch-action="desk-hold"' +
              (state.saving ? ' disabled' : '') + '>' +
              (deskKeys.has(item.id) ? 'Повторить запрос в ЛК2' : 'Запросить резерв в ЛК2') + '</button>' :
              '<p>' + escapeHtml(item.issue || 'Только просмотр. Окном управляет ЛК2.') + '</p>');
          return;
        }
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
        var canWrite = !item.deskConflict && ready && state.permissions && state.permissions.write;
        var canCancel = !(item.deskConflict && item.type === 'TECHNICAL_CLOSURE') &&
          ready && state.permissions && state.permissions.cancel;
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
      if (state.reviewIssues) {
        var next = deskPanel() + (state.mode === 'attention' ? reviewQueue() : windowPanel());
        if (state.panelMarkup !== next || !els.drawer.firstChild) {
          state.panelMarkup = next;
          els.drawer.innerHTML = next;
        }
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
        if (state.displayStation !== state.stationId) {
          state.hiddenCourts.clear(); state.source = 'all'; state.mode = 'normal';
        }
        state.simulation = state.desk = state.holdPick = null;
        state.reviewIssues = null;
        state.panelMarkup = null;
        root.classList.remove('is-review');
        clearDrag();
        els.source.hidden = els.tools.hidden = els.zoom.hidden = true;
        els.find.disabled = true;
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
      if (!opts.silent && !state.loaded) state.error = '';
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
        if (Array.isArray(data.deskWindows)) data.deskWindows.forEach(function (w) {
          var id = ['lk2', data.stationId, data.date, w.courtId, w.startMinute, w.durationMinutes, w.poolVersion].join(':');
          state.occurrences.push(Object.assign({}, w, {
            id: id, date: data.date, stationId: data.stationId, source: 'LK2',
            canHold: w.state === 'AVAILABLE' && w.canHold === true,
            type: w.state === 'CLOSED' || w.state === 'CONFLICT' ? 'TECHNICAL_CLOSURE' : 'COURT_RENTAL',
            title: windowLabels[w.state] || windowLabels.CONFLICT,
            issue: w.state === 'CONFLICT' ? 'Требуется сверка с ЛК2. Продажа закрыта.' : null
          }));
        });
        state.viva = data.viva || null;
        state.reviewIssues = state.viva && state.viva.mode === 'review' && state.viva.coverage === 'admin' &&
          Array.isArray(data.reviewIssues) ? data.reviewIssues : null;
        state.desk = state.reviewIssues && (!data.lunda || data.lunda.mode === 'observe') &&
          data.stationId === 'Zavidovo' ? data.desk || null : null;
        state.simulation = state.desk && data.simulation && data.simulation.mode === 'SIMULATION' ? data.simulation : null;
        if (!state.simulation && state.drawer && state.drawer.kind === 'simulation') state.drawer = null;
        state.deskNow = Date.parse(data.serverTime);
        state.deskReceived = Date.now();
        window.clearTimeout(state.expiryTimer);
        if (state.desk && state.desk.holds.length && Number.isFinite(state.deskNow)) {
          var earliest = Math.min.apply(null, state.desk.holds.map(function (h) { return h.expiresAt; }));
          state.expiryTimer = window.setTimeout(function () {
            if (state.desk && !state.saving && isVisible() && document.visibilityState !== 'hidden') loadDay({silent:true});
          }, Math.max(1000, earliest - state.deskNow + 100));
        }
        if (!state.desk && state.drawer && state.drawer.kind === 'journal') state.drawer = null;
        if (!state.reviewIssues) { state.panelMarkup = null; state.source = 'all'; state.hiddenCourts.clear(); }
        if (!data.lunda && state.source === 'LUNDA') state.source = 'all';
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
          if (hint && hint.textContent) {
            state.checkToken++;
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
        if (state.reviewIssues) state.occurrences.forEach(function (item) {
          item.reviewFlag = state.reviewIssues.some(function (issue) {
            return issue.courtId === item.courtId && issue.startMinute < item.startMinute + item.durationMinutes &&
              item.startMinute < issue.startMinute + issue.durationMinutes;
          });
        });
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
        state.simulation = state.desk = state.holdPick = null;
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

    async function holdDeskWindow() {
      var item = state.drawer && state.drawer.kind === 'event' && occurrenceById(state.drawer.id);
      if (!item || item.source !== 'LK2' || !item.canHold || !state.permissions.write || state.error ||
          state.saving || state.loading || item.date !== state.date || item.stationId !== state.stationId) return;
      var key = deskKeys.get(item.id) || 'lk2desk.' + randomKey();
      deskKeys.set(item.id, key);
      state.saving = true;
      renderDrawer();
      try {
        var receipt = await apiRequest('/admin/scheduling/occurrences', {
          method: 'POST', idempotencyKey: key, signal: AbortSignal.timeout(15000),
          body: { stationId: item.stationId, date: item.date, courtId: item.courtId, startMinute: item.startMinute,
            durationMinutes: item.durationMinutes, deskPoolVersion: item.poolVersion, type: 'COURT_RENTAL', title: 'Резерв ЛК2' }
        });
        if (!receipt || receipt.state !== 'HELD' || !(Date.parse(receipt.expiresAt) > Date.now())) throw new Error();
        item.canHold = false;
        item.title = windowLabels.HELD;
        showToast('Временный резерв ЛК2 до ' + deskTime(Date.parse(receipt.expiresAt)) + '. Оплата не проводилась.');
        await loadDay({ silent: true });
      } catch (error) {
        if (isDefinitiveFailure(error)) {
          item.canHold = false;
          showToast('ЛК2 отклонил запрос. Обновите расписание и проверьте доступ.', true);
          await loadDay({ silent: true });
        } else {
          showToast('Результат не подтверждён. Повторите этот же запрос или сверьте окно в ЛК2.', true);
        }
      } finally {
        state.saving = false;
        if (state.drawer && state.drawer.id === item.id) renderDrawer();
      }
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

    // Mouse drag is optional. Taps and keyboard users can enter the same range in the form.
    var drag;
    function dragMinute(event) {
      var minute = state.workday.startMinute + (event.clientY - drag.top) * 60 / state.hourHeight;
      return Math.max(660, Math.min(1350, Math.floor(minute / 30) * 30));
    }
    function clearDrag() {
      if (drag && drag.band) drag.band.remove();
      drag = null;
    }
    root.addEventListener('pointerdown', function (event) {
      if (!state.reviewIssues || event.pointerType !== 'mouse' || event.button !== 0 ||
          event.target.closest('button') || state.mode !== 'normal') return;
      var col = event.target.closest('.phab-sch-col');
      if (!col) return;
      var top = col.getBoundingClientRect().top;
      var raw = state.workday.startMinute + (event.clientY - top) * 60 / state.hourHeight;
      if (raw < 660 || raw >= 1380) return;
      drag = { top:top, col:col, pointer:event.pointerId, start:Math.floor(raw/30)*30 };
      col.setPointerCapture(event.pointerId);
    });
    root.addEventListener('pointermove', function (event) {
      if (!drag || drag.pointer !== event.pointerId) return;
      var minute = dragMinute(event);
      if (minute === drag.start && !drag.band) return;
      if (!drag.band) {
        drag.band = document.createElement('span');
        drag.band.className = 'phab-sch-selection';
        drag.col.appendChild(drag.band);
      }
      var from = Math.min(drag.start, minute);
      var length = Math.abs(minute - drag.start) + 30;
      drag.band.style.top = (from - state.workday.startMinute) * state.hourHeight / 60 + 'px';
      drag.band.style.height = length * state.hourHeight / 60 + 'px';
      drag.band.style.borderColor = length > 480 ? '#a31f28' : '';
    });
    root.addEventListener('pointercancel', clearDrag);
    root.addEventListener('lostpointercapture', clearDrag);
    root.addEventListener('pointerup', function (event) {
      if (!drag || event.pointerId !== drag.pointer) return;
      var slot = {courtId:drag.col.getAttribute('data-court-id'),startMinute:Math.min(drag.start,dragMinute(event)),
        durationMinutes:Math.abs(drag.start - dragMinute(event)) + 30};
      var moved = !!drag.band;
      clearDrag();
      if (!moved) return;
      if (slot.durationMinutes > 480) { showToast('Выберите не более 8 часов', true); renderGrid(); return; }
      openVivaCheck(slot.courtId,slot.startMinute,slot.durationMinutes);
    });
    document.addEventListener('fullscreenchange', function () {
      els.zoom.textContent = document.fullscreenElement === section ? 'Свернуть' : 'На весь экран';
    });


    root.addEventListener('click', function (event) {
      var target = event.target && event.target.closest ? event.target.closest('[data-sch-action]') : null;
      if (target) {
        var action = target.getAttribute('data-sch-action');
        if (action === 'desk-hold') { holdDeskWindow(); return; }
        if (state.reviewIssues) {
          if (action === 'open-card') { openCard(target.getAttribute('data-id')); return; }
          if ((action === 'reuse-customer' || action === 'reuse-coach') && state.drawer && state.drawer.kind === 'card') {
            var suggestion = state.drawer.data.suggestion;
            var elements = target.form.elements;
            if (action === 'reuse-customer') {
              elements.customer.value = suggestion.customer;
              elements.phone.value = suggestion.phone;
            } else elements.coach.value = suggestion.coach;
            target.form.querySelector('[data-card-message]').textContent = 'Есть несохранённые изменения';
            return;
          }
          if (state.simulation && ['sim-open','sim-move','sim-cancel','sim-reset','sim-retry'].indexOf(action) >= 0) {
            var simRow = state.simulation.entries.find(function (e) { return (action === 'sim-retry' ? e.recovery && e.recovery.canRetry : e.editable) && e.id === target.getAttribute('data-id'); });
            if (state.saving || (!simRow && (action === 'sim-retry' || action === 'sim-cancel' || action === 'sim-move'))) return;
            if (action === 'sim-retry' || action === 'sim-cancel') {
              runSimulation(els.drawer.querySelector('[data-sch-form="simulation"]'),simRow,action === 'sim-retry'); return;
            }
            state.drawer = {kind:'simulation', edit:simRow, rebuild:true};
            renderGrid();
            renderDrawer();
            els.drawer.scrollTop = 0;
            els.drawer.querySelector('select').focus();
            return;
          }
          if (action === 'journal' && state.desk) {
            state.drawer = {kind:'journal'};
            renderDrawer();
            els.drawer.scrollTop = 0;
            els.drawer.querySelector('button').focus();
            loadDay({silent:true});
            return;
          }
          if (action === 'hold' || action === 'release-hold') {
            changeHold(target,target.getAttribute('data-id')); return;
          }
          var value = target.getAttribute('data-value');
          if (action === 'review-date' || action === 'week-back' || action === 'week-next') {
            state.date = value || addDays(state.date, action === 'week-back' ? -7 : 7);
            state.drawer = null; state.selectedId = null; state.history = null;
            loadDay(); return;
          }
          if (action === 'filters') {
            target.setAttribute('aria-expanded', String(root.classList.toggle('filters-open')));
            return;
          }
          if (action === 'zoom') {
            var zoom = document.fullscreenElement === section ? document.exitFullscreen() : section.requestFullscreen();
            zoom.catch(function () { showToast('Полный экран недоступен', true); });
            return;
          }
          if (action === 'court') {
            if (!value) state.hiddenCourts.clear();
            else if (state.hiddenCourts.has(value)) state.hiddenCourts.delete(value);
            else if (shownCourts().length > 1) state.hiddenCourts.add(value);
            else { showToast('Оставьте хотя бы один корт', true); return; }
            state.selectedId = null; state.drawer = null;
            renderAll(); return;
          }
          if (action === 'minutes') {
            state.windowMinutes = Number(value);
            renderDrawer();
            els.drawer.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
            return;
          }
          if (action === 'find-slot' || action === 'issues') {
            state.mode = action === 'issues' ? 'attention' : 'normal';
            state.drawer = null; state.selectedId = null;
            renderAll();
            els.drawer.scrollTop = 0;
            els.drawer.querySelector('button').focus();
            return;
          }
          if (action === 'candidate') {
            var slot = reviewWindows().find(function (s) {
              return s.courtId === target.getAttribute('data-court-id') && s.startMinute === Number(target.getAttribute('data-start'));
            });
            if (!slot) { renderDrawer(); showToast('Список изменился. Обновите сетку', true); return; }
            revealInterval({courtId:slot.courtId, startMinute:slot.startMinute, durationMinutes:state.windowMinutes});
            return;
          }
          if (action === 'case') {
            var issue = state.reviewIssues[Number(target.getAttribute('data-index'))];
            if (!issue) return;
            if (issue.kind === 'hold' && state.desk) {
              var selectedHold = state.desk.holds.find(function (h) {
                return h.courtId === issue.courtId && h.startMinute === issue.startMinute;
              });
              if (selectedHold && selectedHold.id) openCard(selectedHold.id);
              else { state.mode = 'normal'; state.drawer = null; renderAll(); els.drawer.scrollTop = 0; }
              return;
            }
            if (issue.eventId) { openEvent(issue.eventId); return; }
            if (canRecheck(issue)) revealInterval(issue);
            else loadDay();
            return;
          }
        }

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
          if (state.reviewIssues) {
            els.drawer.scrollTop = 0;
            if (state.mode === 'attention' && window.innerWidth <= 1080) els.drawer.scrollIntoView({block:'start'});
          }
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
      if (target === els.source) { state.source = target.value; renderGrid(); return; }
      if (target.hasAttribute('data-sch-after')) {
        state.afterMinute = Number(target.value); renderDrawer();
        els.drawer.querySelector('[data-sch-after]').focus({preventScroll:true}); return;
      }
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
      if (target.form && target.form.getAttribute('data-sch-form') === 'card') {
        target.form.querySelector('[data-card-message]').textContent = 'Есть несохранённые изменения';
      }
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
      if (kind === 'simulation') { runSimulation(form); return; }
      if (kind === 'card') { saveCard(form, event.submitter && event.submitter.hasAttribute('data-card-confirm')); return; }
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
      if (!active && state.drawer && state.drawer.kind === 'card') {
        state.drawer = null;
        els.drawer.innerHTML = '';
      }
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
      window.setInterval(function () {
        if (state.drawer && state.drawer.kind === 'card') paintCardStatus();
      }, 1000);
      state.pollTimer = window.setInterval(function () {
        if (!isVisible() || document.visibilityState === 'hidden') return;
        if (state.loading || state.saving || (state.drawer && state.drawer.saving)) return;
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
            if (!state.drawer && (state.reviewIssues || state.mode !== 'attention')) renderDrawer();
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
