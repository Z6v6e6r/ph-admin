import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { residencyTransactionAliases } from './residency-provider-observation';
import { evaluateDirect, products, uuid } from './checkout-policy';
import { directHistoryClear, InvoiceJournal, MissingResidencyChecks, unavailable } from './direct-invoice';

// Only direct products. Monthly/annual quota sales and Leto have dedicated receipt owners.
const { friendship: monthly, ...direct } = products;
const extra = Object.freeze({
  orbit: '0812fb95-970a-43ad-8475-eb3c1f48f5dd',
  academy: '9eb8a7a4-c195-492a-95e4-3fb82899ac10',
  atlanty: '3907d127-a6b0-419e-a933-4a2857f26356',
  topocraty: '14692232-12be-4218-9fa1-2d5b79b62035',
  patriots: '37ab3713-4431-4815-96ba-d7ece76a9241',
  vsk: '94e32355-1c69-462b-9f2a-77f2817cb24c',
  'academy-promo': '6bda152b-0a9c-4308-82d0-3cd4e6aa680d',
  'friendship-promo': 'c079dc82-c716-4f0e-b9ad-6aab62fb789e',
  'ra-promo': '3b4806f1-6f9a-46df-a7d7-45075b4e7274',
});
const catalogue = Object.freeze({ ...direct, ...extra });
type Check = {
  action: 'reconcile'; version: 1; offer: keyof typeof catalogue | 'catalog'; productId?: string;
  paymentRef: string; amountMinor?: number; transactionId?: string;
};
type Actor = { id: string; phone: string };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const read = { maxTimeMS: 3000, readConcern: { level: 'majority' as const }, readPreference: 'primary' as const };

export function savedCheck(body: unknown, key: string, origin: string): Check | null {
  const b = body as Check;
  if (!['https://padlhub.ru', 'https://www.padlhub.ru'].includes(origin) ||
      !b || typeof b !== 'object' || Array.isArray(b) || b.action !== 'reconcile' || b.version !== 1 ||
      Object.keys(b).some(k => !['action','version','offer','amountMinor','paymentRef','transactionId','productId'].includes(k)) ||
      typeof key !== 'string' || b.paymentRef !== key || !key.startsWith('zero-') || !uuid(key.slice(5)) ||
      typeof b.offer !== 'string' ||
      (b.offer === 'catalog'
        ? !uuid(b.productId) || b.amountMinor !== undefined || Object.values(catalogue).some(id => id === b.productId) ||
          b.productId === '906e163f-52c3-442d-9054-6466fe2f4d34'
        : b.productId !== undefined || !Object.prototype.hasOwnProperty.call(catalogue, b.offer)) ||
      (b.amountMinor !== undefined && (!Number.isSafeInteger(b.amountMinor) || b.amountMinor <= 0)) ||
      (b.transactionId !== undefined && (!uuid(b.transactionId) ||
        b.offer !== 'catalog' && !Object.prototype.hasOwnProperty.call(extra, b.offer) || b.offer === 'orbit'))) return null;
  return b;
}

type Snapshot = {
  prior: { transactionId?: string }[];
  claim?: string;
  revision?: number;
  bound?: { transactionId: string; amountMinor: number };
};

async function snapshot(db: Db, actor: Actor, input: Check, product: string): Promise<Snapshot | null> {
  const tenant = 'iSkq6G';
  if (input.offer === 'ra-boost') {
    const _id = 'ra-boost:rb05:' + hash([tenant, actor.id, product].join('\0'));
    const row = await db.collection<{ _id: string; kind: string; claim: string; state: string; orderId?: string }>(
      'lk_ra_boost_checkout_ops').findOne({ _id }, read);
    if (!row) return { prior: [] };
    if (row.kind !== 'RA_BOOST_RB05_V1' || !uuid(row.claim)) return null;
    if (row.state === 'IDLE' && row.orderId == null) return { claim: row.claim, prior: [] };
    if (row.state !== 'ORDER' || !uuid(row.orderId)) return null;
    return { claim: row.claim, prior: [{ transactionId: row.orderId }] };
  }
  if (input.offer === 'catalog' || Object.prototype.hasOwnProperty.call(extra, input.offer)) return { prior: [] };
  const _id = hash(JSON.stringify(['subhab/v1', tenant, actor.id, product]));
  const row = await db.collection<InvoiceJournal>('lk_storefront_invoice_v1').findOne({ _id }, read);
  if (!row) return { prior: [] };
  if (row.tenant_id !== tenant || row.offer !== input.offer || !Array.isArray(row.attempts) ||
      !row.attempts.length || row.attempts.length > 512 || row.revision !== row.attempts.length * 2 ||
      row.attempts.some(a => !uuid(a.transactionId) || !/^[a-f0-9]{64}$/.test(a.ref)) ||
      new Set(row.attempts.map(a => a.ref)).size !== row.attempts.length ||
      new Set(row.attempts.map(a => a.transactionId)).size !== row.attempts.length) return null;
  const ref = hash(input.paymentRef);
  const known = row.attempts.find(a => a.ref === ref);
  const prior = row.attempts.map(a => ({ transactionId: a.transactionId }));
  if (!known) return { revision: row.revision, prior };
  if (known !== row.attempts[row.attempts.length - 1] || !uuid(known.transactionId) ||
      !Number.isSafeInteger(known.amount) || known.amount <= 0 ||
      (input.amountMinor !== undefined && input.amountMinor !== known.amount)) return null;
  return { revision: row.revision, prior, bound: { transactionId: known.transactionId, amountMinor: known.amount } };
}

// No charge, reservation release, cancellation, link or guessed transaction. Old clients cannot
// request this action. All existing journal, entitlement and provider filters remain authoritative.
export async function reconcileSaved(db: Db, viva: Pick<VivaAdminService, 'checkoutEvidence' | 'residencyInvoiceHistory'>,
  actor: Actor, input: Check, checks: MissingResidencyChecks) {
  // The legacy cabinet sells additional direct SKUs. This read is limited to the
  // signed-in actor's own history. Never use a supplied SKU or ID for a provider lookup.
  const productId = input.offer === 'catalog' ? input.productId! : catalogue[input.offer];
  const base = { version: 1, offer: input.offer, paymentRef: input.paymentRef, productId, amountMinor: input.amountMinor };
  const until = Date.now() + 15000;
  if (input.transactionId) {
    const id = input.transactionId;
    const history = input.offer === 'catalog' ? await viva.residencyInvoiceHistory(actor.id, until) : null;
    const facts = history ? {
      transaction: history.transactions.get(id),
      rights: Array.from(history.rights.values()).filter(r => [...residencyTransactionAliases(r), r.purchaseTransactionId].includes(id)),
    } : await viva.checkoutEvidence(id, until, actor.id);
    if (!facts.transaction) return unavailable;
    const result = evaluateDirect({ actor, transaction: facts.transaction, rights: facts.rights }, productId, id, input.amountMinor);
    if (!result || !['closed', 'paid', 'active'].includes(result.state)) return unavailable;
    if (result.state === 'closed' &&
        !await directHistoryClear(history ? { residencyInvoiceHistory: async () => history } : viva,
          actor, [{ transactionId: input.transactionId }], until, productId)) return unavailable;
    if (Date.now() >= until) return unavailable;
    return { ...base, transactionId: input.transactionId, state: result.state, checkedAt: new Date().toISOString() };
  }
  const owner = hash(JSON.stringify(['saved/v1', actor.id, productId]));
  const before = await snapshot(db, actor, input, productId);
  if (!before || Date.now() >= until) return unavailable;
  // A journal match gives the authenticated owner an ID, never a settlement decision.
  // The client must still check that ID and amount through the regular receipt endpoint.
  if (before.bound) return { ...base, ...before.bound, state: 'bound', checkedAt: new Date().toISOString() };
  const wait = await checks.verify(owner, hash(JSON.stringify([actor.phone, input.paymentRef, input.amountMinor, before])), async () => {
    if (!await directHistoryClear(viva, actor, before.prior, until, productId)) return false;
    const after = await snapshot(db, actor, input, productId);
    return Date.now() < until && JSON.stringify(before) === JSON.stringify(after);
  });
  if (wait === null || Date.now() >= until) return unavailable;
  return wait > 0
    ? { ...base, state: 'recheck', retryAfterSeconds: Math.ceil(wait / 1000) }
    : { ...base, state: 'no-open-invoice', checkedAt: new Date().toISOString() };
}
