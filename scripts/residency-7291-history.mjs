import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import { credentialFreeMongoTarget, validateTargetAttestation } from './managed-subscriptions-backup-core.mjs';
import { ResidencyIncludedEntry, RESIDENCY_ENTRY_INDEXES } from '../dist/tournaments/residency-included-entry.js';
import { readResidency7291ZeroEvidence } from '../dist/tournaments/residency-7291-viva-evidence.js';

const DAY = 86_400_000;
const stableId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = code => { throw new Error(code); };

function importHistory(value, effectiveAt) {
  const cutoff = Date.parse(effectiveAt);
  if (!Number.isSafeInteger(cutoff) || new Date(cutoff).toISOString() !== effectiveAt
    || value?.schemaVersion !== 1 || value.effectiveAt !== effectiveAt || !stableId(value.tenantId)
    || !Array.isArray(value.terms) || value.terms.length > 10_000) fail('RESIDENCY_7291_HISTORY_MANIFEST_INVALID');
  const terms = new Set();
  const bookings = new Set();
  const payments = new Set();
  const unused = [];
  const settled = [];
  for (const row of value.terms) {
    const { clientId, clientSubscriptionId, activeFrom, activeTo, historyEvidenceSha256, settlement } = row ?? {};
    if (!stableId(clientId) || typeof clientSubscriptionId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(clientSubscriptionId)
      || !Number.isSafeInteger(activeFrom) || !Number.isSafeInteger(activeTo)
      || ![30 * DAY, 30 * DAY - 1].includes(activeTo - activeFrom)
      || !(activeFrom < cutoff && cutoff < activeTo) || terms.has(clientSubscriptionId)
      || !validDigest(historyEvidenceSha256)) fail('RESIDENCY_7291_HISTORY_TERM_INVALID');
    terms.add(clientSubscriptionId);
    const instance = { tenantId: value.tenantId, clientId, clientSubscriptionId, activeFrom, activeTo };
    const evidenceRef = `7291-history:${historyEvidenceSha256}`;
    if (row.status === 'UNUSED' && settlement === undefined) {
      unused.push({ instance, evidenceRef });
      continue;
    }
    if (row.status !== 'USED' || !settlement || !stableId(settlement.bookingId) || !stableId(settlement.transactionId)
      || !stableId(settlement.exercise?.id) || !stableId(settlement.exercise?.studio?.id)
      || settlement.exercise?.direction?.id !== 7291 || settlement.exercise?.type?.id !== 839
      || !Number.isSafeInteger(settlement.basePriceMinor) || settlement.basePriceMinor < 2 || settlement.basePriceMinor > 1_000_000
      || bookings.has(settlement.bookingId) || payments.has(settlement.transactionId)) fail('RESIDENCY_7291_HISTORY_RECEIPT_INVALID');
    const { exercise, bookingId, transactionId } = settlement;
    const command = { ...instance,
      requestOperationId: `7291-history:${digest(transactionId)}`, ownerOperationId: `7291-history:${digest(bookingId)}`,
      target: { exerciseId: exercise.id, studioId: exercise.studio.id, category: 'TOURNAMENT', directionId: '7291',
        startsAt: Date.parse(exercise.timeFrom), endsAt: Date.parse(exercise.timeTo), basePriceMinor: settlement.basePriceMinor } };
    const duration = command.target.endsAt - command.target.startsAt;
    if (![60, 90, 120].includes(duration / 60000) || command.target.startsAt < activeFrom || command.target.endsAt > activeTo
      || !settlement.visitsBefore || !settlement.visitsAfter) fail('RESIDENCY_7291_HISTORY_RECEIPT_INVALID');
    const evidence = readResidency7291ZeroEvidence({ ...settlement, command, evidenceRef, currency: 'RUB' });
    if (!evidence || evidence.paidAt >= cutoff) fail('RESIDENCY_7291_HISTORY_RECEIPT_INVALID');
    bookings.add(bookingId);
    payments.add(transactionId);
    settled.push({ command, evidence });
  }
  return { unused, settled };
}

async function main() {
  const [mode, manifestPath, approvedFileSha, expectedDatabase, expectedTargetSha] = process.argv.slice(2);
  if (!['--check', '--apply'].includes(mode) || !manifestPath || !validDigest(approvedFileSha)
    || !expectedDatabase || !validDigest(expectedTargetSha)) fail('RESIDENCY_7291_HISTORY_ARGUMENTS_INVALID');
  if (mode === '--apply' && (process.env.SUBSCRIPTIONS_RESIDENCY_7291_CHECKOUT_ENABLED === 'true'
    || process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED === 'true')) fail('RESIDENCY_7291_DISPATCH_MUST_BE_CLOSED');
  const bytes = await readFile(manifestPath);
  if (bytes.length > 12_000_000 || digest(bytes) !== approvedFileSha) fail('RESIDENCY_7291_HISTORY_DIGEST_MISMATCH');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.tenantId !== process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID) fail('RESIDENCY_7291_HISTORY_TENANT_MISMATCH');
  const plan = importHistory(manifest, process.env.SUBSCRIPTIONS_RESIDENCY_7291_EFFECTIVE_AT);
  const uri = process.env.TOURNAMENTS_MONGODB_URI || process.env.MONGODB_URI;
  const dbName = process.env.TOURNAMENTS_MONGODB_DB || process.env.MONGODB_DB || 'tournaments';
  const target = credentialFreeMongoTarget(uri, dbName);
  validateTargetAttestation(target, expectedDatabase, expectedTargetSha);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    const db = client.db(dbName);
    const entries = db.collection('residency_included_entries');
    const report = { applied: mode === '--apply', unused: plan.unused.length, used: plan.settled.length, indexesReady: true };
    if (mode === '--check') {
      try {
        await ResidencyIncludedEntry.connect(entries);
      } catch (failure) {
        if (failure?.code !== 26 && failure?.message !== 'RESIDENCY_ENTRY_INDEXES_NOT_READY') throw failure;
        report.indexesReady = false;
      }
    } else {
      await entries.createIndexes(RESIDENCY_ENTRY_INDEXES, { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
      const ledger = await ResidencyIncludedEntry.connect(entries);
      for (const { command, evidence } of plan.settled) {
        if (!await ledger.recordHistoricalSettlement(command, evidence)) fail('RESIDENCY_7291_HISTORY_SETTLEMENT_CONFLICT');
      }
      for (const { instance, evidenceRef } of plan.unused) {
        await ledger.registerHistory(instance, { status: 'UNUSED', evidenceRef });
      }
    }
    console.log(JSON.stringify(report));
  } finally {
    await client.close();
  }
}

main().catch(failure => {
  const code = /^RESIDENCY_7291_[A-Z_]+$/.test(failure?.message ?? '') ? failure.message : 'RESIDENCY_7291_HISTORY_FAILED';
  console.error(code);
  process.exitCode = 1;
});
