import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { RESIDENCY_PRODUCT_ID } from './residency-booking-policy';
import { residencyDigest, StoredResidencyObservation } from './residency-provider-observation';

const maxControlBytes = 1024;
const maxRecoveryDurationMs = 15 * 60_000;
const maxRecoveryPurchases = 7;
const maxAutoactivationDurationMs = 24 * 60 * 60_000;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/;
const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type PublicPurchase = {
  tenantId: string;
  providerClientId: string;
  providerTransactionId: string;
  clientSubscriptionId: string;
};

type PaidProof = { phase: 'preflight' } | {
  phase: 'persist'; activeFrom: string | null; policyDigest: string; depositFunded?: boolean;
};

export function residencyPaidRecoveryFingerprint(purchase: PublicPurchase): string {
  return residencyDigest([purchase.tenantId, RESIDENCY_PRODUCT_ID, purchase.providerClientId,
    purchase.providerTransactionId, purchase.clientSubscriptionId]);
}

export function residencyAutoactivationOrderFingerprint(purchase: Omit<PublicPurchase, 'clientSubscriptionId'>): string {
  return residencyDigest(['autoactivate-paid', purchase.tenantId, RESIDENCY_PRODUCT_ID,
    purchase.providerClientId, purchase.providerTransactionId]);
}

function utcTimestamp(value: unknown): number {
  if (typeof value !== 'string' || !utcTimestampPattern.test(value)) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : NaN;
}

function isAutoactivationAdmitted(
  control: { [key: string]: unknown }, purchase: PublicPurchase, proof: PaidProof, allowExpiredWindow = false
): boolean {
  if (Object.keys(control).length !== 8 || control.tenantId !== purchase.tenantId
    || typeof control.policyDigest !== 'string' || !fingerprintPattern.test(control.policyDigest)) return false;
  const tenantScope = control.scope === 'tenant';
  if (!tenantScope && control.scope !== residencyAutoactivationOrderFingerprint(purchase)) return false;
  const now = Date.now();
  const start = utcTimestamp(control.issuedAt), end = utcTimestamp(control.expiresAt);
  const paidFrom = utcTimestamp(control.paidFrom);
  if (!(paidFrom <= start && start <= now)) return false;
  // Only an explicit v2 tenant grant is continuous. A malformed or expired v1 never upgrades itself.
  if (control.version === 2) {
    if (!tenantScope || control.expiresAt !== null) return false;
  } else if (control.version !== 1 || !(start < end && (allowExpiredWindow || now < end)
    && end - start <= (tenantScope ? maxAutoactivationDurationMs : maxRecoveryDurationMs))
    || (!tenantScope && paidFrom !== start)) return false;
  if (proof.phase === 'preflight') return true;
  const paidAt = utcTimestamp(proof.activeFrom);
  return proof.policyDigest === control.policyDigest && paidFrom <= paidAt && paidAt <= now;
}

function isRecoveryAdmitted(control: { [key: string]: unknown }, fingerprint: string, version: 1 | 2 = 1): boolean {
  if (control.version !== version
    || !Array.isArray(control.purchases) || control.purchases.length < 1
    || control.purchases.length > maxRecoveryPurchases
    || !control.purchases.every((value: unknown) => typeof value === 'string' && fingerprintPattern.test(value))
    || new Set(control.purchases).size !== control.purchases.length) return false;
  const start = utcTimestamp(control.issuedAt), end = utcTimestamp(control.expiresAt), now = Date.now();
  return start <= now && now < end && end - start <= maxRecoveryDurationMs
    && control.purchases.includes(fingerprint);
}

async function historicalPaymentAdmitted(filename: string, purchase: PublicPurchase,
  proof: Extract<PaidProof, { phase: 'persist' }>): Promise<boolean> {
  const recovery = await readTrustedControl(filename + '.historical-paid');
  if (!recovery?.rootOnly) return false;
  const grant = JSON.parse(recovery.contents);
  const fingerprint = residencyPaidRecoveryFingerprint(purchase);
  if (grant?.mode !== 'historical-paid' || Object.keys(grant).length !== 8
    || grant.tenantId !== purchase.tenantId || grant.policyDigest !== proof.policyDigest
    || !isRecoveryAdmitted(grant, fingerprint)
    || !(utcTimestamp(proof.activeFrom) < utcTimestamp(grant.paidFrom))) return false;
  // STOP and policy or cutoff changes revoke this grant too. A renewal of the same
  // tenant authorization need not wait for the recovery window to finish.
  const primary = await readTrustedControl(filename);
  if (!primary?.rootOnly) return false;
  const current = JSON.parse(primary.contents);
  return current?.mode === 'autoactivate-paid' && current.scope === 'tenant'
    && current.policyDigest === grant.policyDigest && current.paidFrom === grant.paidFrom
    && isAutoactivationAdmitted(current, purchase, { phase: 'preflight' })
    && isRecoveryAdmitted(grant, fingerprint);
}

/**
 * The unset path retains legacy behavior. A trusted "open" file admits normal
 * writes. A recovery manifest only admits an exact paid public worker purchase.
 * Autoactivation additionally requires the internal worker purchase and its proof.
 */
export async function residencyAdmissionOpen(
  recoveryFingerprint?: string, autoactivation?: { purchase: PublicPurchase; proof: PaidProof }
): Promise<boolean> {
  const depositFunded = autoactivation?.proof.phase === 'persist' && autoactivation.proof.depositFunded === true;
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (filename === undefined) return !depositFunded;
  const control = await readTrustedControl(filename);
  if (!control) return false;
  if (control.contents === 'open' || control.contents === 'open\n') return !depositFunded;
  if (!control.rootOnly) return false;
  try {
    const manifest = JSON.parse(control.contents);
    if (manifest?.mode === 'reconcile-paid' && recoveryFingerprint !== undefined && !depositFunded) {
      return Object.keys(manifest).length === 5 && isRecoveryAdmitted(manifest, recoveryFingerprint);
    }
    if (manifest?.mode !== 'autoactivate-paid' || !autoactivation) return false;
    const { purchase, proof } = autoactivation;
    if (isAutoactivationAdmitted(manifest, purchase, proof)) return true;
    if (proof.phase !== 'persist' || manifest.scope !== 'tenant'
      || manifest.policyDigest !== proof.policyDigest
      || !(utcTimestamp(proof.activeFrom) < utcTimestamp(manifest.paidFrom))
      || !isAutoactivationAdmitted(manifest, purchase, { phase: 'preflight' })) return false;
    return await historicalPaymentAdmitted(filename, purchase, proof);
  } catch {
    return false;
  }
}

export async function residencyPublicPaymentAdmitted(purchase: PublicPurchase, proof: PaidProof): Promise<boolean> {
  if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate') return false;
  return residencyAdmissionOpen(residencyPaidRecoveryFingerprint(purchase), { purchase, proof });
}

export function approvedLegacyZeroBindings(): string[] {
  const allowed = (process.env.SUBSCRIPTIONS_RESIDENCY_LEGACY_ZERO_BINDINGS ?? '').split(',');
  return allowed.length <= 2 && new Set(allowed).size === allowed.length
    && allowed.every(value => fingerprintPattern.test(value)) ? allowed : [];
}

export function legacyZeroBindingDigest(
  actor: Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId'>,
  facts: StoredResidencyObservation['facts'], binding: StoredResidencyObservation['binding']
): string {
  const { tenantId, providerClientId } = actor;
  const { clientSubscriptionId, transactionId, acquisitionInstantNs, activeTo } = facts;
  return residencyDigest({ tenantId, providerClientId, clientSubscriptionId, transactionId,
    acquisitionInstantNs, activeTo, binding });
}

export type ZeroReplacementTarget = {
  providerClientId: string;
  clientSubscriptionId: string;
  previousClientSubscriptionId: string;
  grantDigest: string;
};

/** A v1 preview grant never authorizes a worker or a NEW subscription. */
export async function pendingZeroReplacement(): Promise<ZeroReplacementTarget | null> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate'
    || process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT !== 'true'
    || !approvedLegacyZeroBindings().length) return null;
  const file = await readTrustedControl(filename + '.legacy-zero-replacement');
  if (!file?.rootOnly) return null;
  try {
    const grant = JSON.parse(file.contents);
    if (grant?.version !== 2 || grant.mode !== 'autoactivate-zero-replacement'
      || Object.keys(grant).length !== 10 || grant.tenantId !== process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID
      || typeof grant.policyDigest !== 'string' || !fingerprintPattern.test(grant.policyDigest)
      || grant.purchases?.length !== 1 || !approvedLegacyZeroBindings().includes(grant.purchases[0])
      || !isRecoveryAdmitted(grant, grant.purchases[0], 2)) return null;
    const { providerClientId, clientSubscriptionId, previousClientSubscriptionId } = grant;
    if (clientSubscriptionId === previousClientSubscriptionId
      || ![providerClientId, clientSubscriptionId, previousClientSubscriptionId].every(value =>
        typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(value))) return null;
    return { providerClientId, clientSubscriptionId, previousClientSubscriptionId, grantDigest: residencyDigest(grant) };
  } catch {
    return null;
  }
}

/** Adopt a single confirmed replacement without opening commercial admission. */
export async function residencyLegacyZeroReplacementAdmitted(
  observation: Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId' | 'facts' | 'binding'>,
  auto?: ZeroReplacementTarget
): Promise<boolean> {
  const { facts, binding } = observation;
  if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT !== 'true'
    || !facts.eligible || facts.denialReason !== null || facts.paymentStatus !== 'PAID'
    || (facts.providerStatus !== 'ACTIVE' && !(auto && facts.providerStatus === 'NEW'))
    || facts.purchaseAmountMinor !== 0
    || !(Date.now() < utcTimestamp(facts.activeTo))) return false;
  const fingerprint = legacyZeroBindingDigest(observation, facts, binding);
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || !approvedLegacyZeroBindings().includes(fingerprint)) return false;
  const grantFile = await readTrustedControl(filename + '.legacy-zero-replacement');
  if (!grantFile?.rootOnly) return false;
  try {
    const grant = JSON.parse(grantFile.contents);
    const version = auto ? 2 : 1;
    if (auto) {
      if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate'
        || grant?.mode !== 'autoactivate-zero-replacement' || residencyDigest(grant) !== auto.grantDigest
        || grant.previousClientSubscriptionId !== auto.previousClientSubscriptionId
        || grant.providerClientId !== observation.providerClientId
        || grant.clientSubscriptionId !== facts.clientSubscriptionId) return false;
    } else if (grant?.mode !== 'legacy-zero-replacement' || Object.keys(grant).length !== 7) return false;
    if (grant.tenantId !== observation.tenantId || grant.policyDigest !== binding.policyDigest
      || grant.purchases?.length !== 1 || !isRecoveryAdmitted(grant, fingerprint, version)) return false;
    const control = await readTrustedControl(filename);
    if (!control?.rootOnly) return false;
    const current = JSON.parse(control.contents);
    // Only the original manual preview may outlive the paid window.
    return current?.mode === 'autoactivate-paid' && current.scope === 'tenant' && current.policyDigest === binding.policyDigest
      && isAutoactivationAdmitted(current, { tenantId: observation.tenantId,
        providerClientId: observation.providerClientId, providerTransactionId: facts.transactionId,
        clientSubscriptionId: facts.clientSubscriptionId }, { phase: 'preflight' }, version === 1)
      && isRecoveryAdmitted(grant, fingerprint, version);
  } catch {
    return false;
  }
}

export async function residentDayEventAdmissionOpen(filename: string, scope: {
  tenantKey: string; tournamentId: string; exerciseId: string; studioId: string;
}): Promise<boolean> {
  const control = await readTrustedControl(filename);
  if (!control) return false;
  const scopeEntries = Object.entries(scope);
  if (!scopeEntries.every(([, id]) => typeof id === 'string' && id.length > 0)) return false;
  try {
    const value = JSON.parse(control.contents);
    if (value?.version !== 1) return false;
    const fieldCount = Object.keys(value).length;
    if (value.mode === 'open-all-resident-day') {
      return control.ownerOnly && fieldCount === 3 && value.tenantKey === scope.tenantKey;
    }
    return value.mode === 'open' && fieldCount === 6
      && scopeEntries.every(([key, id]) => value[key] === id);
  } catch {
    return false;
  }
}

async function readTrustedControl(filename: string): Promise<{ contents: string; ownerOnly: boolean; rootOnly: boolean } | null> {
  if (!isAbsolute(filename)) return null;
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.uid !== 0 && stat.uid !== process.geteuid?.())
      || (stat.mode & 0o022) !== 0 || stat.size < 4 || stat.size > maxControlBytes) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) return null;
    const ownerOnly = (stat.mode & 0o777) === 0o600;
    return { contents: bytes.toString('utf8', 0, bytesRead), ownerOnly, rootOnly: stat.uid === 0 && ownerOnly };
  } catch {
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}
