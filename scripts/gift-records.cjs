'use strict';

const { request } = require('node:http');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isId = value => typeof value === 'string' && uuid.test(value);

function parse(body, action) {
  let input;
  try { input = JSON.parse(body.toString('utf8')); } catch { return; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const keys = Object.keys(input);
  if (!keys.length && action === 'issued') return { action };
  const key = action === 'issued' ? 'before' : 'order';
  if (keys.length === 1 && keys[0] === key && isId(input[key])) return { action, [key]:input[key] };
}

function read(input) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath:'/run/padlhub-gift-service.sock', path:'/service', method:'POST',
      headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(7000)
    }, res => {
      let size = 0;
      const parts = [];
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > (input.action === 'detail' ? 2800000 : 128000)) return res.destroy(Error('Record size'));
        parts.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(Error('Records unavailable'));
        try { resolve(JSON.parse(Buffer.concat(parts).toString())); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
}

function requireValid(value) {
  if (!value) throw Error('Invalid gift record');
}
function date(value) {
  if (value !== null) requireValid(typeof value === 'string' && new Date(value).toISOString() === value);
  return value;
}
// https://alfabank.ru/sme/payservice/internet-acquiring/docs/connection-options/api/action-code/
// Only curated labels reach the card. The bank's free text can be generic or contain private data.
const declineReasons = new Map([
  [-2007, 'Истекло время ввода данных карты.'],
  [-2009, 'После перехода на страницу банка не завершилось подтверждение оплаты (3-D Secure).'],
  [-2006, 'Банк отклонил платёж при проверке 3-D Secure.'],
  [-2014, 'Покупатель перешёл на страницу оплаты, но не завершил платёж.'],
  [-2013, 'Исчерпаны попытки оплаты или платёж уже открыт в другой вкладке.'],
  [-1, 'Истекло время ожидания ответа платёжной системы.'],
  [100, 'Превышен доступный остаток или лимит по карте.'],
  [111, 'Неверный номер карты.'],
  [116, 'На карте недостаточно средств.'],
  [120, 'Банк, выпустивший карту, не разрешил операцию.'],
  [121, 'Превышен лимит суммы операций по карте.'],
  [123, 'Превышен лимит количества операций по карте.'],
  [151017, 'Ошибка связи при проверке 3-D Secure.'],
  [151019, 'Банк не ответил вовремя.']
]);

function paymentDetails(alfa, item) {
  const {id, declined, code} = alfa;
  requireValid((id === null || isId(id)) && typeof declined === 'boolean');
  requireValid(!declined || (id && item.blocked && !item.paid && !item.certificate));
  requireValid(code === null || (declined && Number.isSafeInteger(code) && code !== 0 &&
    code !== -100 && Math.abs(code) <= 999999));
  const reason = !declined ? null : code === null ? 'Не удалось уточнить причину в Альфа-Банке. Откройте заказ позже.' :
    declineReasons.get(code) || 'Банк отклонил платёж. Уточните причину в Альфа-Банке по ID платежа и коду отказа.';
  return {id,declined,code,reason};
}

function clean(page, command) {
  const detail = command.action === 'detail';
  requireValid(page.tenant === command.tenant && Array.isArray(page.items) &&
    page.items.length <= (detail ? 1 : 25) && (page.next === null || (!detail && isId(page.next))));
  return {next:page.next,items:page.items.map(row => {
    const {order, certificate, amount, blocked, reserved, buyer, recipient, buyerPhone, phone, actor} = row;
    requireValid(isId(order) && (!detail || order === command.order) &&
      (isId(certificate) || (detail && certificate === null)) &&
      Number.isSafeInteger(amount) && amount >= 1000 && amount <= 100000000 &&
      typeof blocked === 'boolean' && typeof reserved === 'boolean' &&
      [buyer,recipient,actor].every(v => v === null || (typeof v === 'string' && v.length <= 128)) &&
      [phone,buyerPhone].every(v => v === null || (typeof v === 'string' && /^\+7\d{10}$/.test(v))) &&
      Array.isArray(row.targets) && row.targets.length <= 2 &&
      (!!certificate === !!row.issued) && (!row.activated || (row.issued && reserved)));
    const targets = row.targets.map(({address,status}) => {
      requireValid(typeof address === 'string' && address.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(address) &&
        ['SENT','UNKNOWN','PENDING'].includes(status));
      return {address,status};
    });
    const item = {order,certificate,amount,blocked,reserved,buyer,recipient,buyerPhone,phone,actor,targets,
      paid:date(row.paid),issued:date(row.issued),activated:date(row.activated),validUntil:date(row.validUntil)};
    if (detail && row.alfa !== undefined) item.alfa = paymentDetails(row.alfa, item);
    if (detail && !blocked && certificate && item.paid && row.code && targets.some(t => t.status === 'SENT')) {
      requireValid(typeof row.code === 'string' && /^PhuL02-[A-Z0-9]{6}$/.test(row.code));
      item.code = row.code;
      if (row.copy) {
        requireValid(typeof row.copy === 'string');
        const pdf = Buffer.from(row.copy,'base64');
        requireValid(pdf.length <= 2000000 && pdf.subarray(0,5).toString() === '%PDF-' && pdf.toString('base64') === row.copy);
        item.copy = row.copy;
      }
    }
    return item;
  })};
}
module.exports = {read,parse,clean};

function analyticsPeriod(query) {
  if (query === null) return {};
  const params = new URLSearchParams(query);
  const from = params.get('from'), through = params.get('through');
  const valid = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= '0001-01-01' &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10) === day;
  if (params.size === 2 && valid(from) && valid(through) && from <= through &&
      Date.parse(through) - Date.parse(from) < 366 * 86400000) return {from,through};
}

// Analytics permission never grants access to orders, contacts, opening hashes or codes.
function analytics(page, tenant) {
  requireValid(page.tenant === tenant && Array.isArray(page.rows) && page.checked);
  const checked = date(page.checked), firstOpening = date(page.firstOpening);
  requireValid(Math.abs(Date.now()-Date.parse(checked)) < 30000);
  const seen = new Set();
  const totals = {orders:0, issued:0, purchases:0, openings:0, convertedOpenings:0, revenueMinor:0, refunds:0};
  const rows = page.rows.map(row => {
    const {designKey,title} = row;
    requireValid(typeof designKey === 'string' && /^(?:_legacy|[a-z][a-z0-9-]{1,62})$/.test(designKey) &&
      !seen.has(designKey) && typeof title === 'string' && title.length > 0 && title.length <= 180);
    seen.add(designKey);
    const item = {designKey,title};
    for (const key of Object.keys(totals)) {
      requireValid(Number.isSafeInteger(row[key]) && row[key] >= 0);
      totals[key] += row[key];
      requireValid(Number.isSafeInteger(totals[key]));
      item[key] = row[key];
    }
    requireValid(item.convertedOpenings <= Math.min(item.openings,item.purchases) &&
      (!item.openings || firstOpening));
    return item;
  });
  return {checked,firstOpening,more:false,rows,...totals,paid:totals.purchases,amount:totals.revenueMinor};
}

module.exports.analyticsPeriod = analyticsPeriod;
module.exports.analytics = analytics;
