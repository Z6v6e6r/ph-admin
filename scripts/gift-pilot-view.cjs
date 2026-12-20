'use strict';

const { createConnection } = require('node:net');
const { createHash } = require('node:crypto');

const prefix = '/api/ui/gift-preview-admin';
const id = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const labels = new Map([
  ['REGISTERING', 'Идёт регистрация'],
  ['REGISTERED', 'Ожидает оплаты'],
  ['UNKNOWN', 'Статус уточняется'],
  ['DECLINE_OBSERVED', 'Получен отказ банка'],
  ['CANCEL_OBSERVED', 'Банк сообщил об отмене'],
  ['WAITING_FOR_RECEIPT', 'Оплата подтверждена, ожидается чек'],
  ['REFUND_OBSERVED', 'Банк сообщил о возврате']
]);
const time = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Europe/Moscow'
});

function socketBytes(path, max) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(fail, 3500);
    const chunks = [];
    let size = 0;
    function fail() {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error('Private pilot data unavailable'));
    }
    socket.on('error', fail);
    socket.on('data', chunk => {
      size += chunk.length;
      if (size > max) return fail();
      chunks.push(chunk);
    });
    socket.once('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
  });
}

async function readPilot() {
  const data = await socketBytes('/run/padlhub-gift-read.sock', 2048);
  return JSON.parse(data.toString('utf8'));
}

function readPdf() {
  return socketBytes('/run/padlhub-gift-pdf.sock', 900000);
}

// The actor reference and file digest never leave the private bridge.
function permittedPdf(raw, view, actorRef) {
  const doc = raw.document;
  const a = raw.attempt;
  if (!view.worker || !view.assigned || !view.attempt || a.state !== 'WAITING_FOR_RECEIPT' ||
      a.refund !== 0 || doc?.refundHold !== false || doc?.verified !== true || doc.issued !== true ||
      doc.available?.actor !== actorRef || typeof doc.available?.sha !== 'string' ||
      !/^[a-f0-9]{64}$/.test(doc.available.sha)) return null;
  return doc.available.sha;
}

function snapshot(input) {
  const validTime = n => Number.isSafeInteger(n) && n > 0 && n <= Date.now() + 5000;
  if (input?.version !== 1 || typeof input.assigned !== 'boolean' || typeof input.worker !== 'boolean' || !validTime(input.checked) ||
      Math.abs(input.checked - Date.now()) > 10000) throw new Error('Invalid snapshot');
  const a = input.attempt;
  const result = { assigned:input.assigned, worker: input.worker, checked: time.format(input.checked), attempt: null };
  if (a === null) return result;
  if (!input.assigned || typeof a.order !== 'string' || typeof a.id !== 'string' || !id.test(a.order) || !id.test(a.id) ||
      !labels.has(a.state) || !validTime(a.created) || !validTime(a.updated) || a.updated < a.created ||
      !Number.isInteger(a.refund) || a.refund < 0 || a.refund > 1000 ||
      (a.refund > 0) !== (a.state === 'REFUND_OBSERVED')) throw new Error('Invalid attempt');
  result.attempt = { order: a.order, id: a.id, status: labels.get(a.state), created: time.format(a.created),
    updated: time.format(a.updated), refund: a.refund };
  // These are facts about the original sale. A refund requires its own fiscal evidence.
  const paid = a.state === 'WAITING_FOR_RECEIPT' || a.state === 'REFUND_OBSERVED';
  const verified = paid && input.document?.verified === true;
  const issued = verified && input.document?.issued === true;
  const awaitingIssue = verified && input.document?.issued === false && input.document.refundHold === false && !a.refund;
  const held = input.document?.refundHold === true;
  result.attempt.payment = a.state === 'WAITING_FOR_RECEIPT' ? 'Оплачено' : labels.get(a.state);
  result.attempt.incomeReceipt = verified ? 'Подтверждён' : paid ? 'Ожидает подтверждения' : 'Нет подтверждения';
  result.attempt.certificate = issued ? 'Выпущен' : awaitingIssue ? 'Ожидает выпуска' : 'Нет подтверждения выпуска';
  if (verified && !a.refund) {
    result.attempt.status = issued
      ? 'Чек подтверждён, сертификат выпущен'
      : awaitingIssue ? 'Чек подтверждён, ожидается выпуск' : 'Чек подтверждён, статус выпуска неизвестен';
  }
  if (held && !a.refund) {
    result.attempt.status = 'Выдача приостановлена для сверки возврата';
  }
  return result;
}

const css = `
*{box-sizing:border-box}body{margin:0;background:#f2f4ef;color:#162d26;font:16px/1.5 system-ui,sans-serif}
main{width:min(550px,100%);margin:clamp(24px,8vh,80px) auto;padding:0 18px}
header{display:flex;justify-content:space-between;align-items:center;font-size:14px;margin:0 0 20px}
header b{font-size:21px;letter-spacing:-.8px}article{background:white;border:1px solid #dfe5df;border-radius:22px;overflow:hidden}
section{padding:clamp(18px,5vw,30px)}section:first-child{background:#104b40;color:white}
h1,h2,p{margin:0}h1{font-size:22px;line-height:1.25}h2{font-size:18px;margin-bottom:12px}
strong{display:block;font-size:54px;line-height:1.25;letter-spacing:-2px;margin:10px 0 16px}
small{font-size:14px;display:block;color:#546861;margin-top:12px}section:first-child span{background:#ddf6b8;color:#193e24;font-size:14px;padding:5px 12px;border-radius:20px;display:inline-block}
dl{margin:12px 0}dt{font-size:14px;color:#546861}dd{margin:0 0 8px;overflow-wrap:anywhere}
a{display:inline-block;color:#124a3e;padding:10px 0;font-weight:600}a:focus-visible{outline:3px solid #167764;outline-offset:3px}
footer{padding:12px 0;font-size:14px}footer p{color:#546861}`;
const styleHash = createHash('sha256').update(css).digest('base64');

function page(response, status, content) {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src 'sha256-" + styleHash + "'"
  });
  response.end('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Пилот сертификатов · ЦУП</title><style>' + css + '</style><main><header><b>PadlHub</b>ЦУП · Сертификаты</header>' +
    '<article>' + content + '</article><footer><a href="' + prefix + '/pilot-10">Обновить статус</a></footer></main></html>');
}

function showPilot(response, view, canDownload = false) {
  const a = view.attempt;
  const details = a ? '<p>' + a.status + '</p><dl>' +
    '<dt>Оплата</dt><dd>' + a.payment + '</dd>' +
    '<dt>Чек прихода · CloudKassir</dt><dd>' + a.incomeReceipt + '</dd>' +
    '<dt>Сертификат</dt><dd>' + a.certificate + '</dd>' +
    '<dt>Заказ</dt><dd>' + a.order +
    '</dd><dt>Попытка</dt><dd>' + a.id + '</dd><dt>Создана, МСК</dt><dd>' + a.created +
    '</dd><dt>Обновлена, МСК</dt><dd>' + a.updated + '</dd>' +
    (a.refund ? '<dt>Сумма возврата по данным банка</dt><dd>' + (a.refund / 100).toFixed(2) + ' ₽</dd>' : '') + '</dl>'
    : view.assigned ? '<p>Попыток оплаты пока нет.</p>' : '<p>Платёжный профиль ещё не подключён.</p>';
  page(response, 200, '<section><h1>Подарочный сертификат</h1><strong>10 ₽</strong><span>Закрытый пилот</span></section>' +
    '<section><h2>' + (a ? 'Новые оплаты отключены' : 'Оплата отключена') +
    '</h2><p>Открытие страницы не создаёт заказ и не списывает деньги.</p>' +
    '<small>Альфа-Банк</small></section><section><h2>Журнал пилота</h2>' + details +
    (canDownload ? '<p><a href="' + prefix + '/pilot-10/certificate.pdf" download>Скачать сертификат PDF</a></p>' : '') +
    '<small>' + (view.worker ? 'Обработчик на связи' : 'Нет связи с обработчиком') + ' · ' + view.checked + ' МСК</small></section>');
}

function denied(response, status) {
  const text = status === 401 ? '<h1>Войдите в ЦУП</h1></section><section><p>После входа откройте ссылку повторно.</p><a href="/api/ui/admin/login">Перейти ко входу</a>'
    : status === 403 ? '<h1>Доступ ограничен</h1></section><section><p>Нужно право просмотра продаж сертификатов.</p>'
    : '<h1>Журнал временно недоступен</h1></section><section><p>Данные не получены. Оплата отключена.</p>';
  page(response, status, '<section>' + text + '</section>');
}

module.exports = { socketBytes, labels, readPilot, readPdf, permittedPdf, snapshot, showPilot, denied };
