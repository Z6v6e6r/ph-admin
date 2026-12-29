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

function isRecoveryAdmitted(control: { [key: string]: unknown }, fingerprint: string): boolean {
  if (control.version !== 1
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
 * Autoactivation additionally requires a verified purchase and its proof.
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

export async function residencyPublicPaymentAdmitted(purchase: PublicPurchase, proof: PaidProof, immediate = false): Promise<boolean> {
  if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate') return false;
  if (!immediate) return residencyAdmissionOpen(residencyPaidRecoveryFingerprint(purchase), { purchase, proof });
  // An interactive trigger must never consume a canary, historical or recovery-only grant.
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT !== 'true') return false;
  const control = await readTrustedControl(filename);
  if (!control?.rootOnly) return false;
  try {
    const grant = JSON.parse(control.contents);
    return grant?.mode === 'autoactivate-paid' && grant.version === 2 && grant.scope === 'tenant'
      && isAutoactivationAdmitted(grant, purchase, proof);
  } catch { return false; }
}

// A scheduling veto only. Never use a digest as issuance authority.
export async function continuousResidencyScanKey(tenantId: string): Promise<string | null> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!tenantId || !filename || process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT !== 'true') return null;
  const control = await readTrustedControl(filename);
  if (!control?.rootOnly) return null;
  try {
    const grant = JSON.parse(control.contents);
    if (grant?.mode !== 'autoactivate-paid' || grant.version !== 2 || grant.scope !== 'tenant'
      || grant.tenantId !== tenantId || grant.expiresAt !== null || Object.keys(grant).length !== 8
      || typeof grant.policyDigest !== 'string' || !fingerprintPattern.test(grant.policyDigest)
      || !(utcTimestamp(grant.paidFrom) <= utcTimestamp(grant.issuedAt) && utcTimestamp(grant.issuedAt) <= Date.now())) return null;
    return residencyDigest(grant);
  } catch { return null; }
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

// Separate operator authority for previously enumerated gifts and future issues.
export async function freeResidencyScope(tenantId: string) {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT !== 'true') return null;
  const control = await readTrustedControl(filename + '.issued-free');
  if (!control?.rootOnly) return null;
  try {
    const grant = JSON.parse(control.contents);
    if (grant?.version !== 1 || !['bind-issued-free', 'read-issued-free'].includes(grant.mode) || grant.tenantId !== tenantId
      || Object.keys(grant).length !== 5 || !(utcTimestamp(grant.from) <= Date.now())
      || !Array.isArray(grant.purchases) || grant.purchases.length !== maxRecoveryPurchases
      || new Set(grant.purchases).size !== grant.purchases.length
      || !grant.purchases.every((id: unknown) => typeof id === 'string' && fingerprintPattern.test(id))) return null;
    return { writable: grant.mode === 'bind-issued-free', from: utcTimestamp(grant.from), purchases: grant.purchases as string[] };
  } catch { return null; }
}

type FreeObservation = Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId' | 'facts' | 'binding'>;

// A migration receipt is never an issue or replacement permit. The original approval
// must still exist and the caller must independently verify the stored v3 observation.
export function matchesFreeMigration(raw: string, observation: FreeObservation,
  scope: NonNullable<Awaited<ReturnType<typeof freeResidencyScope>>>, legacy: string[]): boolean {
  const { facts, binding } = observation;
  if (binding.policyVersion !== 3 || facts.purchaseAmountMinor !== 0 || !facts.eligible
    || facts.denialReason !== null || facts.paymentStatus !== 'PAID' || !['NEW', 'ACTIVE'].includes(facts.providerStatus)
    || !(utcTimestamp(facts.activeFrom) < scope.from && scope.from <= Date.now() && Date.now() < utcTimestamp(facts.activeTo))) return false;
  try {
    const receipt = JSON.parse(raw);
    if (receipt?.version !== 1 || Object.keys(receipt).length !== 5
      || typeof receipt.policyDigest !== 'string' || !fingerprintPattern.test(receipt.policyDigest)
      || typeof receipt.publicationId !== 'string' || !receipt.publicationId
      || !Array.isArray(receipt.issued) || receipt.issued.length !== 7
      || !Array.isArray(receipt.legacy) || receipt.legacy.length !== 2) return false;
    const set = [...receipt.issued, ...receipt.legacy];
    if (new Set(set).size !== 9 || !set.every(x => typeof x === 'string' && fingerprintPattern.test(x))) return false;
    const current = legacyZeroBindingDigest(observation, facts, binding);
    const original = legacyZeroBindingDigest(observation, facts, { ...binding, policyVersion: 2,
      policyDigest: receipt.policyDigest, publicationId: receipt.publicationId });
    return (receipt.issued.includes(current) && scope.purchases.includes(original))
      || (receipt.legacy.includes(current) && legacy.includes(original));
  } catch { return false; }
}

export async function migratedFreeRead(observation: FreeObservation): Promise<boolean> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || observation.binding.policyVersion !== 3) return false;
  const scope = await freeResidencyScope(observation.tenantId);
  if (!scope) return false;
  const receipt = await readTrustedControl(filename + '.issued-free-v3');
  return !!receipt?.rootOnly && matchesFreeMigration(receipt.contents, observation, scope, approvedLegacyZeroBindings());
}

export async function freeResidencyAdmitted(
  observation: Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId' | 'facts' | 'binding'>,
  write: boolean
): Promise<boolean> {
  const { tenantId, providerClientId, facts, binding } = observation;
  const scope = await freeResidencyScope(tenantId);
  if (!scope || !facts.eligible || facts.denialReason !== null || facts.paymentStatus !== 'PAID'
    || facts.purchaseAmountMinor !== 0 || !['NEW', 'ACTIVE'].includes(facts.providerStatus)
    || !(utcTimestamp(facts.activeFrom) <= Date.now() && Date.now() < utcTimestamp(facts.activeTo))
    || !(utcTimestamp(facts.activeFrom) >= scope.from
      || scope.purchases.includes(legacyZeroBindingDigest(observation, facts, binding)))) return false;
  if (!write) return true;
  if (!scope.writable) return false;
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate') return false;
  const primary = await readTrustedControl(filename);
  if (!primary?.rootOnly) return false;
  try {
    const current = JSON.parse(primary.contents);
    return current?.mode === 'autoactivate-paid' && current.scope === 'tenant'
      && current.policyDigest === binding.policyDigest && isAutoactivationAdmitted(current, {
        tenantId, providerClientId, providerTransactionId: facts.transactionId,
        clientSubscriptionId: facts.clientSubscriptionId
      }, { phase: 'preflight' });
  } catch { return false; }
}

/** Adopt a single confirmed replacement without opening commercial admission. */
export async function residencyLegacyZeroReplacementAdmitted(
  observation: Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId' | 'facts' | 'binding'>
): Promise<boolean> {
  const { facts, binding } = observation;
  if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT !== 'true'
    || !facts.eligible || facts.denialReason !== null || facts.paymentStatus !== 'PAID'
    || facts.providerStatus !== 'ACTIVE' || facts.purchaseAmountMinor !== 0
    || !(Date.now() < utcTimestamp(facts.activeTo))) return false;
  const fingerprint = legacyZeroBindingDigest(observation, facts, binding);
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (!filename || !approvedLegacyZeroBindings().includes(fingerprint)) return false;
  const grantFile = await readTrustedControl(filename + '.legacy-zero-replacement');
  if (!grantFile?.rootOnly) return false;
  try {
    const grant = JSON.parse(grantFile.contents);
    if (grant?.mode !== 'legacy-zero-replacement' || Object.keys(grant).length !== 7
      || grant.tenantId !== observation.tenantId || grant.policyDigest !== binding.policyDigest
      || grant.purchases?.length !== 1 || !isRecoveryAdmitted(grant, fingerprint)) return false;
    const control = await readTrustedControl(filename);
    if (!control?.rootOnly) return false;
    const current = JSON.parse(control.contents);
    // The operator's one-instance grant has its own expiry. The tenant-wide
    // payment window remains governed by its existing cutoff and expiry.
    return current?.mode === 'autoactivate-paid' && current.scope === 'tenant' && current.policyDigest === binding.policyDigest
      && isAutoactivationAdmitted(current, { tenantId: observation.tenantId,
        providerClientId: observation.providerClientId, providerTransactionId: facts.transactionId,
        clientSubscriptionId: facts.clientSubscriptionId }, { phase: 'preflight' }, true)
      && isRecoveryAdmitted(grant, fingerprint);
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

// Only a veto on the local shortcut. This file is never payment or issuance authority.
export async function residencyPaymentRechecks(tenantId: string): Promise<string[] | null> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (filename === undefined) return []; // Unmanaged mode has no operator exception ledger.
  const source = await readTrustedControl(filename + '.payment-rechecks', 65536);
  if (!source?.rootOnly || !tenantId) return null;
  try {
    const { purchases } = JSON.parse(source.contents);
    if (!Array.isArray(purchases) || !purchases.every((p, i) =>
      typeof p === 'string' && fingerprintPattern.test(p) && (!i || purchases[i - 1] < p))) return null;
    // The guard emits a canonical document. Reject duplicate keys, wrong tenants and extra fields.
    const expected = JSON.stringify({ version: 1, tenantId, purchases }) + '\n';
    return expected === source.contents ? purchases : null;
  } catch { return null; }
}

async function readTrustedControl(filename: string, limit = maxControlBytes): Promise<{ contents: string; ownerOnly: boolean; rootOnly: boolean } | null> {
  if (!isAbsolute(filename)) return null;
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.uid !== 0 && stat.uid !== process.geteuid?.())
      || (stat.mode & 0o022) !== 0 || stat.size < 4 || stat.size > limit) return null;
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
