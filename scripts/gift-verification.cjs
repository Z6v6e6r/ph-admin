'use strict';

const { request } = require('node:http');

function privateLookup(actorRef, query) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: '/run/padlhub-gift-verification.sock', method: 'POST', path: '/lookup',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(18000)
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16384) return res.destroy(new Error('Invalid registry result'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Lookup unavailable'));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ actorRef, query }));
  });
}

// Single loopback bridge. All callers share a ceiling, including malformed attempts.
function limiter(now = Date.now) {
  let recent = [];
  return actor => {
    const time = now();
    recent = recent.filter(item => time - item.time < 60000);
    if (recent.length >= 100 || recent.filter(item => item.actor === actor).length >= 12) return false;
    recent.push({ actor, time });
    return true;
  };
}

function parseInput(body) {
  let input;
  try { input = JSON.parse(body.toString('utf8')); } catch { return; }
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 1) return;
  if (typeof input.phone === 'string' && input.phone.length <= 32) {
    const compact = input.phone.replace(/[ ()-]/g, '');
    if (/^(?:\+7|7|8)\d{10}$/.test(compact)) return { phone: '+7' + compact.slice(-10) };
  }
  if (typeof input.code !== 'string' || !/^[a-z0-9][a-z0-9*_.!@#$%^&()-]{4,39}$/i.test(input.code.trim())) return;
  const code = input.code.trim().toUpperCase();
  if (/^PHGC(?:-[A-F0-9]{4}){6}$|^PHGC[A-F0-9]{24}$/.test(code)) return { code, preview: true };
  if (code.startsWith('PHUL02-') && !/^PHUL02-[A-Z0-9]{6}$/.test(code)) return;
  return { code };
}

function oneOf(value, allowed) {
  if (!allowed.includes(value)) throw new Error('Invalid result');
  return value;
}

function previewValidity(item) {
  function date(value) {
    if (value == null) return null;
    if (typeof value !== 'string' || new Date(value).toISOString() !== value) throw new Error('Invalid validity');
    return value;
  }
  if (!Number.isSafeInteger(item.validityDays) || item.validityDays < 1) throw new Error('Invalid duration');
  return { validUntil: date(item.validUntil), activationDeadlineAt: date(item.activationDeadlineAt),
    validityDays: item.validityDays };
}

function sanitize(data, preview) {
  if (!Array.isArray(data?.certificates) || data.certificates.length > 10) throw new Error('Invalid list');
  return { certificates: data.certificates.map(item => {
    const source = preview ? 'LK2_PREVIEW' : oneOf(item.source, ['GIFT106', 'BITRIX', 'GIFT04']);
    const number = item.certificateNumber;
    if (source === 'BITRIX' ? number !== null : typeof number !== 'string' ||
      !(preview ? /^PH-GC-[0-9A-F]{16}$/ : /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i).test(number))
      throw new Error('Invalid certificate');
    if (!Number.isSafeInteger(item.amountMinor) || item.amountMinor <= 0 ||
        (!preview && item.currency !== 'RUB')) throw new Error('Invalid nominal');
    const issuedAt = preview ? null : item.issuedAt;
    if (issuedAt !== null && (typeof issuedAt !== 'string' || new Date(issuedAt).toISOString() !== issuedAt))
      throw new Error('Invalid date');
    const status = oneOf(item.status, ['NOT_ACTIVATED','ACTIVATED','UNKNOWN','EXPIRED','VOIDED',
      'LEGACY_MARK_RECORDED','LEGACY_MARK_MISSING']);
    return {
      ...(preview ? previewValidity(item) : {}),
      source, certificateNumber: number, amountMinor: item.amountMinor, currency: 'RUB', issuedAt, status,
      paymentStatus: preview ? 'PAID' : oneOf(item.paymentStatus, ['PAID','UNPAID','UNKNOWN']),
      activationStatus: preview ? (status === 'NOT_ACTIVATED' ? status : 'UNKNOWN') :
        oneOf(item.activationStatus, ['ACTIVATED','NOT_ACTIVATED','UNKNOWN']),
      refundStatus: preview ? 'UNKNOWN' : oneOf(item.refundStatus, ['NONE','HOLD','PARTIAL','REFUNDED','UNKNOWN']),
      bindingStatus: preview ? 'UNKNOWN' : oneOf(item.bindingStatus, ['BOUND','UNBOUND','UNKNOWN'])
    };
  }) };
}

module.exports = { limiter, parseInput, privateLookup, sanitize };
