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
