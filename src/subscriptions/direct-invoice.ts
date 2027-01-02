import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Collection } from 'mongodb';
import { evaluate, evaluateDirect, Lookup, products, uuid } from './checkout-policy';
import { PAID_RESIDENCY_ORDER_AMOUNT_MINOR, exactProviderId, providerObject, residencyClientAliases, residencyTransactionAliases } from './residency-provider-observation';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';

const offers = ['residency', 'ra', 'energy5', 'friendship-two-hours'] as const;
type Offer = (typeof offers)[number];
type Actor = { id: string; phone: string };
type Intent = {
  version: 1;
  action: 'create' | 'lookup';
  verifyMissing?: true;
  offer: Offer;
  amountMinor: number;
  paymentRef: string;
  returnUrl?: string;
  promoCode?: string;
};
type Attempt = {
  ref: string;
  amount: number;
  fingerprint: string;
  quoteHash: string;
  quotedAt: Date;
  started: Date;
  transactionId?: string;
};
export type InvoiceJournal = {
  _id: string;
  tenant_id: string;
  offer: Offer;
  revision: number;
  attempts: Attempt[];
};
const tenant = 'iSkq6G';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const read = { readConcern: { level: 'majority' as const }, maxTimeMS: 3000 };
const write = { writeConcern: { w: 'majority' as const, j: true, wtimeoutMS: 4000 }, maxTimeMS: 4500 };
export const unavailable = { state: 'unavailable', code: 'INVOICE_RECONCILIATION_REQUIRED' } as const;

// A distinct hash domain records a verified promo preview without storing the code.
// Existing invoice refs and fingerprints remain replayable with their original hashes.
function residencyPromoHash(owner: string, amount: number, at: number) {
  const sum = PAID_RESIDENCY_ORDER_AMOUNT_MINOR;
  return sha(JSON.stringify(['residency-promo-v1', owner, products.residency, sum, sum - amount, amount, at]));
}

function sharedStorefrontJournal() {
  return (process.env.TOURNAMENTS_MONGODB_DB || 'games') === 'games'
    && (!process.env.TOURNAMENTS_MONGODB_URI || process.env.TOURNAMENTS_MONGODB_URI === process.env.MONGODB_URI)
    && (process.env.VIVA_END_USER_WIDGET_ID || tenant) === tenant;
}

const residencyJournalId = (clientId: string) => sha(JSON.stringify(['subhab/v1', tenant, clientId, products.residency]));

export async function confirmedResidencyPromos(journal: Collection<InvoiceJournal>,
  payments: { clientId: string; transactionId: string; amount: number }[], deadline: number) {
  const confirmed = new Set<string>();
  const timeoutMS = Math.min(read.maxTimeMS, Math.floor(deadline - Date.now()));
  if (!sharedStorefrontJournal() || !payments.length || timeoutMS <= 0) return confirmed;
  const ids = [...new Set(payments.map(p => residencyJournalId(p.clientId)))];
  const rows = await journal.find({ _id: { $in: ids }, tenant_id: tenant, offer: 'residency' },
    { ...read, timeoutMS, readPreference: 'primary' }).toArray();
  const byId = new Map(rows.map(row => [row._id, row]));
  for (const { clientId, transactionId, amount } of payments) {
    const id = residencyJournalId(clientId);
    if (uuid(clientId) && uuid(transactionId) && Number.isSafeInteger(amount)
      && amount > 0 && amount < PAID_RESIDENCY_ORDER_AMOUNT_MINOR
      && verifiedPromoAmount(byId.get(id), id, transactionId, amount, deadline) === amount) confirmed.add(transactionId);
  }
  return confirmed;
}

/** Trusted lookup by actor and exact transaction, independent of the current browser ref. */
export async function residencyPromoAmount(journal: Collection<InvoiceJournal>, clientId: string,
  transactionId: string, amount: number, deadline: number) {
  if (!uuid(clientId) || !uuid(transactionId) || !Number.isSafeInteger(amount)
    || amount <= 0 || amount >= PAID_RESIDENCY_ORDER_AMOUNT_MINOR || !sharedStorefrontJournal()) return;
  const _id = residencyJournalId(clientId);
  const scope = { _id, tenant_id: tenant, offer: 'residency' as const };
  const maxTimeMS = Math.min(read.maxTimeMS, Math.floor(deadline - Date.now()));
  if (!(maxTimeMS > 0)) return;
  const row = await journal.findOne(scope, { ...read, maxTimeMS, timeoutMS: maxTimeMS });
  return verifiedPromoAmount(row, _id, transactionId, amount, deadline);
}

function verifiedPromoAmount(row: InvoiceJournal | null | undefined, _id: string,
  transactionId: string, amount: number, deadline: number) {
  if (!row || row._id !== _id || row.tenant_id !== tenant || row.offer !== 'residency'
    || !Array.isArray(row.attempts) || row.attempts.length > 512 || Date.now() >= deadline) return;
  // An unrelated subsequent claim may still be pending. Only trust the committed prefix.
  const complete = row.attempts.length * 2;
  if (row.revision !== complete && row.revision !== complete - 1) return;
  const matches = row.attempts.filter(a => a.transactionId === transactionId);
  if (matches.length !== 1) return;
  const [a] = matches;
  if (row.attempts.indexOf(a) >= Math.floor(row.revision / 2)) return;
  if (!(a.quotedAt instanceof Date) || !(a.started instanceof Date)) return;
  const quoted = a.quotedAt.getTime(), started = a.started.getTime();
  if (a.amount === amount && Number.isSafeInteger(quoted) && Number.isSafeInteger(started)
    && quoted <= started && started - quoted <= 5000 && started <= Date.now()
    && a.quoteHash === residencyPromoHash(_id, amount, quoted)) return amount;
}

export function directIntent(body: unknown, key: string, origin: string): Intent | null {
  if (
    !['https://padlhub.ru', 'https://www.padlhub.ru'].includes(origin) ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body)
  )
    return null;
  const b = body as Intent;
  if (
    b.version !== 1 ||
    !offers.includes(b.offer) ||
    !['create', 'lookup'].includes(b.action) ||
    typeof key !== 'string' ||
    b.paymentRef !== key ||
    !key.startsWith('zero-') ||
    !uuid(key.slice(5)) ||
    !Number.isSafeInteger(b.amountMinor) ||
    b.amountMinor < 0 ||
    Object.keys(b).some(
      (k) =>
        !['version', 'offer', 'action', 'amountMinor', 'paymentRef', 'promoCode', 'returnUrl', 'verifyMissing'].includes(k)
    )
  )
    return null;
  if (b.verifyMissing !== undefined &&
      (b.action !== 'lookup' || b.verifyMissing !== true || b.offer !== 'residency' || b.amountMinor <= 0)) return null;
  if (b.action === 'lookup') return b.returnUrl === undefined && b.promoCode === undefined ? b : null;
  if (
    b.promoCode !== undefined &&
    (typeof b.promoCode !== 'string' ||
      !b.promoCode.trim() ||
      b.promoCode.trim() !== b.promoCode ||
      b.promoCode.length > 256)
  )
    return null;
  if ((!b.promoCode && !b.amountMinor) || typeof b.returnUrl !== 'string' || b.returnUrl.length > 4096)
    return null;
  try {
    const url = new URL(b.returnUrl);
    const allowed = [
      'authMode',
      'phCheckoutReturn',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'utm_term',
    ];
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.hash ||
      !['/sub_hab', '/sub_hab/'].includes(url.pathname) ||
      url.searchParams.get('phCheckoutReturn') !== b.offer ||
      [...url.searchParams.keys()].some(
        (k) => !allowed.includes(k) || url.searchParams.getAll(k).length !== 1
      )
    )
      return null;
  } catch {
    return null;
  }
  return b;
}

type Provider = Pick<VivaAdminService, 'checkoutEvidence' | 'residencyInvoiceHistory' | 'createStorefrontWidget' | 'storefrontQuote'>;

function referencesProduct(aliases: unknown[], productId: string) {
  if (!aliases.some(x => (typeof x === 'string' && x.trim()) || Number.isSafeInteger(x))) {
    throw new Error('Missing product identity');
  }
  return aliases.some(x => typeof x === 'string' && x.trim().toLowerCase() === productId);
}

// Pre-journal clients used the same local marker. Absence in Mongo alone cannot release it.
export async function directHistoryClear(viva: Pick<Provider, 'residencyInvoiceHistory'>, actor: Actor,
  prior: { transactionId?: string }[], deadline: number, productId: string) {
  const { transactions, rights } = await viva.residencyInvoiceHistory(actor.id, deadline);
  const expired = new Map<string, Record<string, unknown>>();
  for (const value of rights.values()) {
    const right = providerObject(value);
    const aliases = [right.productId, right.subscriptionProductId, right.product?.id, right.product?.uuid];
    if (!referencesProduct(aliases, productId)) continue;
    exactProviderId(aliases, productId);
    const id = exactProviderId([...residencyTransactionAliases(right), right.purchaseTransactionId]);
    if (expired.has(id) || exactProviderId([right.status, right.state, right.subscriptionStatus]) !== 'EXPIRED')
      return false;
    expired.set(id, right);
  }
  const confirmed = new Set<string>();
  for (const [id, value] of transactions) {
    const transaction = providerObject(value);
    if (!Array.isArray(transaction.products) || !transaction.products.length) return false;
    const included = transaction.products.map(item => {
      const line = providerObject(item);
      return referencesProduct([line.id, line.uuid, line.productId, line.product?.id, line.product?.uuid], productId);
    });
    const top = [transaction.productId, transaction.subscriptionProductId, transaction.product?.id, transaction.product?.uuid];
    if (!included.some(Boolean)) {
      if (top.some(x => typeof x === 'string' && x.trim().toLowerCase() === productId)) return false;
      continue;
    }
    const line = providerObject(transaction.products[0]);
    exactProviderId([line.id, line.uuid, line.productId, line.product?.id, line.product?.uuid, ...top], productId);
    exactProviderId(residencyClientAliases(transaction), actor.id);
    const right = expired.get(id);
    const decision = evaluateDirect({ actor, transaction, rights: right ? [right] : [] }, productId, id);
    if (decision?.state !== (right ? 'paid' : 'closed')) return false;
    expired.delete(id);
    confirmed.add(id);
  }
  return !expired.size && prior.every(a => uuid(a.transactionId) && confirmed.has(a.transactionId));
}

// One observation per tenant, buyer and SKU. Never use a client timestamp or a TTL as payment proof.
// Restart/eviction loses the first read. The next request must then start a new observation.
const observationMs = 25 * 60_000;
type Observation = { next: number; key: string; first?: number; busy: boolean };
export class MissingResidencyChecks {
  private readonly slots = new Map<string, Observation>();
  private busy = 0;

  constructor(private readonly clock = () => performance.now()) {}

  async verify(owner: string, key: string, check: () => Promise<boolean>) {
    const now = this.clock();
    let slot = this.slots.get(owner);
    if (slot?.busy || this.busy >= 2) return null;
    if (slot && now < slot.next) {
      return slot.key === key && slot.first !== undefined ? Math.ceil(slot.next - now) : null;
    }
    if (!slot && this.slots.size >= 2048) {
      for (const [id, value] of this.slots) {
        if (!value.busy && value.next <= now) this.slots.delete(id);
      }
      if (this.slots.size >= 2048) return null;
    }
    const previous = slot?.key === key ? slot.first : undefined;
    slot = { key, next: now + 30000, busy: true };
    this.slots.set(owner, slot);
    this.busy++;
    try {
      if (!await check()) return null;
      if (previous !== undefined && now - previous >= observationMs) return 0;
      slot.first = this.clock();
      slot.next = slot.first + observationMs;
      return observationMs;
    } finally {
      slot.busy = false;
      this.busy--;
    }
  }
}

// One majority-committed CAS per actor/product authorizes one end-user POST.
// Retain old refs for replay protection. An ambiguous dispatch has no TTL unlock.
export async function directInvoice(
  journal: Collection<InvoiceJournal>,
  viva: Provider,
  actor: Actor,
  auth: string,
  input: Intent,
  checks?: MissingResidencyChecks
) {
  const { offer, amountMinor, paymentRef } = input;
  const productId = products[offer];
  const _id = sha(JSON.stringify(['subhab/v1', tenant, actor.id, productId]));
  const scope = { _id, tenant_id: tenant, offer };
  const ref = sha(paymentRef);
  const fingerprint = (quoteHash: string) =>
    sha(JSON.stringify([ref, amountMinor, input.returnUrl, input.promoCode, quoteHash]));
  const deadline = Date.now() + 26000;
  const snapshot = await journal.findOne(scope, read);
  if (
    snapshot &&
    (!Array.isArray(snapshot.attempts) ||
      !snapshot.attempts.length ||
      !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision !== snapshot.attempts.length * 2)
  )
    return unavailable;
  const known = snapshot?.attempts.find((a) => a.ref === ref);
  const response = (transactionId: string) => ({
    version: 1,
    offer,
    productId,
    paymentRef,
    amountMinor,
    transactionId,
  });
  if (known) {
    if (
      known.amount !== amountMinor ||
      !uuid(known.transactionId) ||
      (input.action === 'create' && fingerprint(known.quoteHash) !== known.fingerprint)
    )
      return unavailable;
    return response(known.transactionId);
  }
  if (input.action === 'lookup' && input.verifyMissing && offer === 'residency' && amountMinor > 0) {
    if (!checks) return unavailable;
    const wait = await checks.verify(_id, sha(JSON.stringify([ref, amountMinor, snapshot?.revision])), async () => {
      const until = Date.now() + 12000;
      if (!await directHistoryClear(viva, actor, snapshot?.attempts ?? [], until, productId)) return false;
      const latest = await journal.findOne({ _id }, read);
      return Date.now() < until && latest?.revision === snapshot?.revision &&
        (!latest || (latest.offer === offer && latest.tenant_id === tenant));
    });
    if (wait === null) return unavailable;
    if (wait > 0) return { version: 1, offer, productId, paymentRef, amountMinor,
      state: 'recheck', retryAfterSeconds: Math.ceil(wait / 1000) } as const;
    return { version: 1, offer, productId, paymentRef, amountMinor, state: 'no-open-invoice', checkedAt: new Date().toISOString() } as const;
  }
  if (input.action !== 'create' || !input.returnUrl) return unavailable;

  if (snapshot) {
    if (snapshot.attempts.length >= 512) return unavailable;
    const prev = snapshot.attempts[snapshot.attempts.length - 1];
    if (!uuid(prev.transactionId)) return unavailable;
    const facts = await viva.checkoutEvidence(prev.transactionId, deadline, actor.id);
    const prior: Lookup = {
      version: 1,
      offer,
      transactionId: prev.transactionId,
      amountMinor: prev.amount,
      resume: false,
    };
    const decision = evaluate({ input: prior, actor, transaction: facts.transaction, rights: facts.rights });
    if (!decision || !['closed', 'paid'].includes(decision.state) || Date.now() >= deadline)
      return unavailable;
  }
  const quote = await viva.storefrontQuote(auth, actor.phone, productId, input.promoCode);
  const started = new Date();
  const partialResidency = offer === 'residency' && amountMinor > 0 && amountMinor < PAID_RESIDENCY_ORDER_AMOUNT_MINOR;
  if (
    !quote ||
    (partialResidency && (!input.promoCode || quote.sum !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR || !sharedStorefrontJournal())) ||
    quote.productId !== productId ||
    quote.amount !== amountMinor ||
    !Number.isSafeInteger(quote.at) ||
    quote.at > started.getTime() ||
    started.getTime() - quote.at > 5000 ||
    Date.now() >= deadline ||
    !Number.isSafeInteger(quote.sum) ||
    !Number.isSafeInteger(quote.discount) ||
    quote.sum <= 0 ||
    quote.discount < 0 ||
    quote.sum !== quote.discount + amountMinor ||
    (input.promoCode && !quote.discount)
  ) {
    return { state: 'unavailable', code: 'INVOICE_QUOTE_UNVERIFIED', providerAttempted: false, offer, paymentRef } as const;
  }
  const quoteHash = partialResidency ? residencyPromoHash(_id, amountMinor, quote.at)
    : sha(JSON.stringify([_id, productId, quote.sum, quote.discount, quote.amount, quote.at]));
  const attempt: Attempt = {
    ref,
    amount: amountMinor,
    fingerprint: fingerprint(quoteHash),
    quoteHash,
    quotedAt: new Date(quote.at),
    started,
  };
  if (snapshot) {
    const claim = await journal.updateOne(
      { ...scope, revision: snapshot.revision, attempts: snapshot.attempts },
      { $push: { attempts: attempt }, $inc: { revision: 1 } },
      write
    );
    if (!claim.acknowledged || claim.matchedCount !== 1 || claim.modifiedCount !== 1) return unavailable;
  } else {
    const claim = await journal.insertOne({ ...scope, revision: 1, attempts: [attempt] }, write);
    if (!claim.acknowledged || claim.insertedId !== _id) return unavailable;
  }

  const created = await viva.createStorefrontWidget(
    auth,
    actor.phone,
    productId,
    input.returnUrl,
    input.promoCode
  );
  const transactionId = created?.id ?? created?.transactionId;
  if (
    !created ||
    !uuid(transactionId) ||
    [created.id, created.transactionId, created.uuid].some(
      (value) => value != null && value !== transactionId
    )
  )
    return unavailable;
  const revision = (snapshot?.revision ?? 0) + 1;
  const index = snapshot?.attempts.length ?? 0;
  const saved = await journal.updateOne(
    { ...scope, revision, ['attempts.' + index]: attempt },
    { $set: { ['attempts.' + index + '.transactionId']: transactionId }, $inc: { revision: 1 } },
    write
  );
  if (!saved.acknowledged || saved.matchedCount !== 1 || saved.modifiedCount !== 1) return unavailable;
  // Never send the provider response or its URL to the client. checkout-status is
  // the single decision point for navigation, including the very first click.
  return response(transactionId);
}
