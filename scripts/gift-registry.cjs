'use strict';

const { socketBytes, labels, permittedPdf, snapshot } = require('./gift-pilot-view.cjs');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validId = value => typeof value === 'string' && uuid.test(value);
const timestamp = value => typeof value === 'string' && /T.*(Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now() + 5000;
const minor = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000;

async function readRegistry() {
  const data = await socketBytes('/run/padlhub-gift-registry.sock', 4 * 1024 * 1024);
  return JSON.parse(data.toString('utf8'));
}

function validHistory(row) {
  let total = 0;
  let paid = false;
  for (const event of row.events) {
    if (!labels.has(event.state) || !timestamp(event.at) || !minor(event.refund) ||
        event.refund < total || (event.refund > 0) !== (event.state === 'REFUND_OBSERVED') ||
        (paid && event.state !== 'REFUND_OBSERVED')) return false;
    if (event.state === 'WAITING_FOR_RECEIPT') paid = true;
    total = event.refund;
  }
  return (row.events.at(-1)?.state ?? null) === row.state &&
    Boolean(row.confirmed) === paid && total === row.refund;
}

function validate(raw) {
  if (raw?.source !== 'gift106' || raw.version !== 1 || !timestamp(raw.checked) ||
      Date.now() - Date.parse(raw.checked) > 10000 || !Array.isArray(raw.items)) {
    throw new Error('Invalid registry snapshot');
  }
  const seen = new Set();
  for (const r of raw.items) {
    if (!validId(r.order) || seen.has(r.order) || r.amount !== 1000 || r.nominal !== 1000 ||
        !timestamp(r.created) || !minor(r.refund) || !Array.isArray(r.events) ||
        (r.attempt === null ? r.state !== null || r.payment !== null || r.events.length :
          !validId(r.attempt) || !labels.has(r.state) || !timestamp(r.started) || !timestamp(r.updated)) ||
        (r.payment !== null && !validId(r.payment)) ||
        (r.confirmed !== null && (!r.payment || !['WAITING_FOR_RECEIPT','REFUND_OBSERVED'].includes(r.state))) ||
        (r.state === 'WAITING_FOR_RECEIPT' && !r.confirmed) ||
        (r.refund > 0) !== (r.state === 'REFUND_OBSERVED') ||
        [r.confirmed,r.queued,r.verified,r.issued,r.held].some(t => t !== null && !timestamp(t)) ||
        (r.verified && !r.confirmed) ||
        (r.issued && (!r.verified || !validId(r.certificate))) ||
        (r.certificate !== null && !r.issued) ||
        (r.activations !== null && (!Array.isArray(r.activations) ||
          r.activations.some(t => !r.issued || !timestamp(t)))) ||
        !validHistory(r)) {
      throw new Error('Invalid registry order');
    }
    seen.add(r.order);
  }
  return raw;
}

// Never expose receipt IDs, actor references, hashes or the raw socket payload in JSON.
function receiptFor(row, actorRef) {
  if (!row?.verified || !row.confirmed || typeof row.receipt !== 'string' ||
      !/^[a-f0-9]{32}$/.test(row.receipt) || !row.issued || !actorRef || row.actor !== actorRef) return null;
  return 'https://receipts.ru/' + row.receipt;
}

async function list(raw, actorRef, readPilot) {
  let pdf;
  if (actorRef && raw.items.some(r => r.issued && r.actor === actorRef && !r.held && !r.refund)) {
    try {
      const current = await readPilot();
      const view = snapshot(current);
      if (permittedPdf(current, view, actorRef)) pdf = view.attempt;
    } catch {
      // The private PDF service is independent of the order ledger. Fail closed for copies.
    }
  }
  const name = value => typeof value === 'string' && value.trim() ? value.trim().slice(0,120) : null;
  const items = raw.items.map(r => ({
    order:r.order, created:r.created, amount:r.amount, nominal:r.nominal,
    buyer:name(r.buyer), recipient:name(r.recipient),
    attempt:r.attempt, started:r.started, updated:r.updated, payment:r.payment, state:r.state,
    paymentLabel:r.confirmed ? (r.refund ? 'Возврат' : 'Оплачено') : labels.get(r.state) || 'Нет попытки',
    confirmed:r.confirmed, refund:r.refund, held:r.held, queued:r.queued, verified:r.verified,
    certificate:r.certificate, issued:r.issued, activations:r.activations,
    canReceipt:Boolean(actorRef && receiptFor(r, actorRef)),
    canPdf:Boolean(pdf && r.order === pdf.order && r.attempt === pdf.id &&
      r.issued && !r.held && !r.refund && r.actor === actorRef),
    events:r.events.map(e => ({
      at:e.at, refund:e.refund, label:e.state === 'WAITING_FOR_RECEIPT' ? 'Оплата подтверждена' : labels.get(e.state)
    }))
  }));
  return {source:raw.source, checked:raw.checked, items};
}

module.exports = { readRegistry, validate, receiptFor, list };
