import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Collection, Document } from 'mongodb';
import { counter, evaluate, identify, Lookup, products, uuid, validBody } from './checkout-policy';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';

type Evidence = Awaited<ReturnType<VivaAdminService['checkoutEvidence']>>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const read = { readConcern: { level: 'majority' as const }, maxTimeMS: 3000 };
const key = (t: Document, actor: NonNullable<ReturnType<typeof identify>>) => ({
  ownerBinding: sha(
    ['direct-checkout-closure:v1', 'iSkq6G', products.friendship, t.id, actor.id, actor.phone].join('\0')
  ),
  paymentBinding: sha(t.cardPaymentInfo.paymentId + '\0' + t.cardPaymentInfo.paymentUrl),
  invoiceBinding: sha(
    JSON.stringify({
      createdAt: t.createDate,
      method: t.paymentMethod,
      currency: t.currency ?? 'RUB',
      sum: t.sum,
      discount: t.discount,
      legs: t.paymentLegs.map((leg: Document) => ({ source: leg.source, amountKopecks: leg.amountKopecks })),
    })
  ),
  originalDeadline: t.paymentDueDate,
});

// Same receipt format as LK's storefront_close. A local archive is never proof of non-payment.
function receipt(
  sale: Document,
  t: Document,
  actor: NonNullable<ReturnType<typeof identify>>,
  verifiedAt: string
) {
  const state = 'PROVIDER_EXPIRED_UNPAID';
  const shared = { state, paymentRef: sale.paymentRef, transactionId: t.id, verifiedAt };
  return {
    checkoutReset: {
      version: 1,
      ...shared,
      operationId: t.id,
      closureKind: 'PROVIDER_CARD_EXPIRED_UNPAID',
      expireAcknowledged: false,
      terminalCardStatus: 'REJECTED',
      declineOutcome: 'EXPIRED',
      paymentIdSha256: sha(t.cardPaymentInfo.paymentId),
      paymentUrlSha256: sha(t.cardPaymentInfo.paymentUrl),
    },
    storefrontClosure: {
      version: 2,
      ...shared,
      productId: products.friendship,
      amountMinor: t.toPay,
      ...key(t, actor),
    },
  };
}

function quiet(sale: Document, now: number) {
  const poll = sale.paymentPolling;
  if (
    poll?.status !== 'FAILED' ||
    !['PAYMENT_LINK_EXPIRED', 'PAYMENT_CHECK_LIMIT'].includes(poll.reason) ||
    !(Date.parse(poll.archivedAt) <= now) ||
    !(Date.parse(poll.lastAttemptAt) <= now - 90000)
  )
    return false;
  return poll.nextCheckAt == null
    ? poll.recoveryClosedReason === 'RECOVERY_CHECK_LIMIT' && Date.parse(poll.recoveryClosedAt) <= now
    : Date.parse(poll.nextCheckAt) > now + 20000;
}

export async function legacyRelease(
  sales: Collection,
  viva: Pick<VivaAdminService, 'checkoutEvidence'>,
  sale: Document,
  offer: Lookup['offer'],
  evidence: Evidence,
  deadline: number
): Promise<Document | null> {
  const t = evidence.transaction,
    actor = identify(t);
  const input: Lookup = {
    version: 1,
    offer,
    transactionId: sale.transactionId,
    paymentRef: sale.paymentRef,
    resume: false,
  };
  if (
    !actor ||
    !validBody(input) ||
    !input.paymentRef ||
    !input.transactionId ||
    input.paymentRef.startsWith('zero-') ||
    sale.counterKey !== counter(offer) ||
    sale._id == null ||
    sale.managedSaleBinding ||
    sale.managedSaleProviderScope ||
    sale.managedBindingState ||
    sale.monthlyCustody != null ||
    sale.hubLk1Sale != null ||
    sale.inventoryLedgerSchemaVersion != null ||
    sale.refunded ||
    sale.refundedAmount ||
    sale.paymentDate ||
    sale.paidAmount ||
    sale.refunds?.length ||
    (t.discount !== 0 && (sale.providerProductCostMinor == null || sale.discountMinor == null)) ||
    t.processingStatus !== null ||
    evaluate({ input, sale, actor, transaction: evidence.transaction, rights: evidence.rights })?.state !==
      'closed'
  )
    return null;
  const unique = async (expected: Document) => {
    const rows = await sales
      .find(
        {
          $or: [
            { transactionId: t.id },
            { documentType: 'MONTHLY_FRIENDSHIP_CUSTODY_V1', 'operations.transactionId': t.id },
            {
              documentType: 'MONTHLY_FRIENDSHIP_CUSTODY_V1',
              'operations.request.paymentRef': input.paymentRef,
            },
            { paymentRef: input.paymentRef },
            { _id: 'storefront-viva-close:' + t.id } as Document,
          ],
        },
        read
      )
      .limit(2)
      .toArray();
    return rows.length === 1 && isDeepStrictEqual(rows[0], expected);
  };
  if (Date.now() >= deadline || !(await unique(sale))) return null;
  // Direct products have no monthly hold. Keep their existing archive acknowledgement.
  if (offer !== 'friendship')
    return sale.status === 'FAILED' || sale.paymentPolling?.status === 'FAILED' ? sale : null;
  if (sale.status === 'FAILED') {
    const at = sale.checkoutReset?.verifiedAt;
    if (
      sale.paymentUrl !== null ||
      typeof at !== 'string' ||
      !(Date.parse(at) >= Date.parse(String(t.paymentDueDate)) && Date.parse(at) <= Date.now())
    )
      return null;
    const expected = receipt(sale, t, actor, at);
    if (sale.storefrontClosure === undefined && uuid(sale.checkoutReset.operationId)) {
      // Operator v1 predates storefrontClosure and carries its own operation UUID.
      return isDeepStrictEqual(sale.checkoutReset, {
        ...expected.checkoutReset,
        operationId: sale.checkoutReset.operationId,
      })
        ? sale
        : null;
    }
    return isDeepStrictEqual(sale.checkoutReset, expected.checkoutReset) &&
      isDeepStrictEqual(sale.storefrontClosure, expected.storefrontClosure)
      ? sale
      : null;
  }
  if (
    sale.status !== 'PAYMENT_PENDING' ||
    sale.saleType !== 'summer_campaign' ||
    sale.productType !== 'SUBSCRIPTION' ||
    sale.inventoryId !== 'ab_leto_20260910_epoch_friendship' ||
    sale.batchSize !== 0 ||
    sale.checkoutReset !== undefined ||
    sale.storefrontClosure !== undefined ||
    !quiet(sale, Date.now()) ||
    Date.now() >= deadline
  )
    return null;
  // Read the original transaction and all linked rights again after locking onto one sale.
  const second = await viva.checkoutEvidence(sale.transactionId, deadline, actor.id);
  if (
    evaluate({ input, sale, actor, transaction: second.transaction, rights: second.rights })?.state !==
      'closed' ||
    second.transaction.processingStatus !== null ||
    !isDeepStrictEqual(key(t, actor), key(second.transaction, actor)) ||
    !(await unique(sale))
  )
    return null;
  const now = Date.now(),
    verifiedAt = new Date(now).toISOString();
  if (!quiet(sale, now) || now + 3000 >= deadline) return null;
  const patch = {
    status: 'FAILED',
    paymentUrl: null,
    updatedAt: verifiedAt,
    ...receipt(sale, t, actor, verifiedAt),
  };
  const result = await sales.updateOne(
    { _id: sale._id, $expr: { $eq: ['$$ROOT', { $literal: sale }] } },
    { $set: patch },
    { upsert: false, writeConcern: { w: 'majority', j: true }, maxTimeMS: 3000 }
  );
  if (
    !result.acknowledged ||
    result.matchedCount !== 1 ||
    result.modifiedCount !== 1 ||
    result.upsertedCount !== 0
  )
    return null;
  const saved = { ...sale, ...patch };
  return (await unique(saved)) && Date.now() < deadline ? saved : null;
}
