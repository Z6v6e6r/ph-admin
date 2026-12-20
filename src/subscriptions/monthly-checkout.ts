import { createHash } from 'node:crypto';
import { Collection, Document } from 'mongodb';
import { evaluate, Lookup, phone, products, uuid } from './checkout-policy';

const tenant = 'iSkq6G';
const inventory = 'ab_leto_20260910_epoch_friendship';
const owner = 'monthly-friendship:' + tenant + ':' + inventory;
const read = { readConcern: { level: 'majority' as const }, maxTimeMS: 3000 };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// Only the monthly owner can release capacity. The compatibility sale is a pointer,
// never a replacement for the canonical operation and its immutable identity claim.
export async function monthlyCheckout(
  group: Collection<Document & { _id: string }>,
  sale: Document,
  input: Lookup,
  actor: { id: string; phone: string },
  evidence: { transaction: Document; rights: Document[] }
) {
  const ref = input.paymentRef,
    id = sale.transactionId,
    link = sale.monthlyCustody;
  if (
    input.offer !== 'friendship' ||
    !ref?.startsWith('zero-') ||
    !uuid(ref.slice(5)) ||
    !uuid(id) ||
    (input.transactionId !== undefined && input.transactionId !== id) ||
    sale._id !== owner + ':' + ref ||
    sale.paymentRef !== ref ||
    sale.counterKey !== 'friendship' ||
    sale.productId !== products.friendship ||
    sale.tenant_id !== tenant ||
    sale.inventoryId !== inventory ||
    sale.clientId !== actor.id ||
    phone(sale.clientPhone) !== actor.phone ||
    link?.ledgerId !== owner ||
    link.version !== 1 ||
    link.tenantId !== tenant ||
    !Number.isSafeInteger(link.revision) ||
    link.revision < 1 ||
    sale.hubLk1Sale != null ||
    sale.inventoryLedgerSchemaVersion != null ||
    sale.refundedAt ||
    sale.refunded ||
    sale.refundSum ||
    sale.cancelledAt ||
    sale.canceledAt
  )
    return null;
  const ledger = await group.findOne(
    {
      _id: owner,
      tenant_id: tenant,
      inventoryId: inventory,
      documentType: 'MONTHLY_FRIENDSHIP_CUSTODY_V1',
      schemaVersion: 1,
      counterKey: 'friendship',
    },
    read
  );
  if (
    !ledger ||
    !Number.isSafeInteger(ledger.revision) ||
    ledger.revision < link.revision ||
    !Array.isArray(ledger.operations) ||
    ledger.operations.length > 2000
  )
    return null;
  const matches = ledger.operations.filter(
    (op) => op?.request?.paymentRef === ref || op?.transactionId === id
  );
  if (matches.length !== 1) return null;
  const op = matches[0],
    r = op.request,
    t = evidence.transaction;
  if (
    op.generation !== 1 ||
    op.transactionId !== id ||
    !r ||
    r.paymentRef !== ref ||
    r.tenant_id !== tenant ||
    r.inventoryId !== inventory ||
    r.clientId !== actor.id ||
    phone(r.clientPhone) !== actor.phone ||
    r.counterKey !== 'friendship' ||
    r.productId !== products.friendship ||
    r.providerPayload?.paymentMethod !== t.paymentMethod ||
    r.amountMinor !== t.toPay ||
    r.providerProductCostMinor !== t.sum ||
    r.discountMinor !== t.discount ||
    (sale.toPayMinor !== undefined && r.amountMinor !== sale.toPayMinor) ||
    r.amountMinor !== sale.amountMinor ||
    r.providerProductCostMinor !== sale.providerProductCostMinor ||
    r.discountMinor !== sale.discountMinor ||
    !Number.isFinite(Date.parse(op.attemptedAt)) ||
    t.id !== id ||
    !['PAYMENT_PENDING', 'PROVIDER_UNKNOWN', 'PAID', 'CLOSED_UNPAID'].includes(op.state)
  )
    return null;
  const identity = {
    _id: 'monthly-friendship-transaction:' + tenant + ':' + id,
    tenant_id: tenant,
    documentType: 'MONTHLY_FRIENDSHIP_IDENTITY_V1',
    ownerLedgerId: owner,
    identityKind: 'transaction',
    identityValue: id,
    paymentRefOwner: ref,
    generation: 1,
    attemptedAt: op.attemptedAt,
  };
  const expectedStatus =
    op.state === 'PAID' ? 'PAID' : op.state === 'CLOSED_UNPAID' ? 'FAILED' : 'PAYMENT_PENDING';
  if (
    sale.status !== expectedStatus ||
    sale.paidAt !== op.paidAt ||
    sale.clientSubscriptionId !== op.subscriptionId ||
    sale.expiresAt !== op.expiresAt ||
    sale.paymentUrl !== (op.state === 'CLOSED_UNPAID' ? null : op.paymentUrl) ||
    !(await group.findOne(identity, read))
  )
    return null;

  // Validate all live provider facts. Never remove the legacy policy's custody exclusion.
  // A browser that lost the create response only has the reference. The verified
  // projection, owner operation and immutable provider claim agree on this ID.
  const result = evaluate({ input: { ...input, transactionId: id }, actor, transaction: t, rights: evidence.rights });
  if (!result) return null;
  if (result.state === 'paid' || result.state === 'paid-review') {
    if (
      op.state === 'CLOSED_UNPAID' ||
      (op.state === 'PAID' && (op.subscriptionId !== evidence.rights[0]?.id || op.paidAt !== t.paymentDate))
    )
      return null;
  } else {
    if (
      op.state === 'PAID' ||
      op.subscriptionId != null ||
      op.paidAt != null ||
      sale.paid ||
      !(Date.parse(t.paymentDueDate) > Date.parse(op.attemptedAt)) ||
      (t.paymentUrl != null && t.paymentUrl !== t.cardPaymentInfo?.paymentUrl)
    )
      return null;
    if (op.state === 'PROVIDER_UNKNOWN') {
      if (op.paymentUrl !== null || op.expiresAt !== null) return null;
      const observation = await group.findOne(
        {
          _id: owner + ':provider:' + encodeURIComponent(ref),
          documentType: 'MONTHLY_FRIENDSHIP_PROVIDER_OBSERVATION_V1',
          tenant_id: tenant,
          ownerLedgerId: owner,
          generation: 1,
          attemptedAt: op.attemptedAt,
          'request.paymentRef': ref,
          'response.transactionId': id,
        },
        read
      );
      const response = observation?.response;
      if (
        !response ||
        !Number.isInteger(response.statusCode) ||
        response.statusCode < 200 ||
        response.statusCode >= 300 ||
        response.amountMinor !== r.amountMinor ||
        (response.paymentUrl != null && response.paymentUrl !== t.cardPaymentInfo?.paymentUrl) ||
        (response.expiresAt != null && Date.parse(response.expiresAt) !== Date.parse(t.paymentDueDate))
      )
        return null;
    } else if (
      t.cardPaymentInfo?.paymentUrl !== op.paymentUrl ||
      Date.parse(op.expiresAt) !== Date.parse(t.paymentDueDate)
    )
      return null;
    if (op.state === 'CLOSED_UNPAID') {
      const proof = op.checkoutReset;
      if (
        result.state !== 'closed' ||
        proof?.version !== 1 ||
        proof.transactionId !== id ||
        proof.paymentRef !== ref ||
        proof.operationId !== id ||
        proof.state !== 'PROVIDER_EXPIRED_UNPAID' ||
        proof.closureKind !== 'PROVIDER_CARD_EXPIRED_UNPAID' ||
        proof.expireAcknowledged !== false ||
        proof.terminalCardStatus !== 'REJECTED' ||
        proof.declineOutcome !== 'EXPIRED' ||
        proof.paymentIdSha256 !== sha(t.cardPaymentInfo.paymentId) ||
        proof.paymentUrlSha256 !== sha(op.paymentUrl) ||
        !(
          Date.parse(proof.verifiedAt) >= Date.parse(op.expiresAt) &&
          Date.parse(proof.verifiedAt) <= Date.now()
        )
      )
        return null;
    }
  }
  if (
    !(await group.findOne({ _id: owner, tenant_id: tenant, revision: ledger.revision, operations: op }, read))
  )
    return null;
  return { ...result, monthlyOwner: true, reservationReleased: op.state === 'CLOSED_UNPAID' };
}
