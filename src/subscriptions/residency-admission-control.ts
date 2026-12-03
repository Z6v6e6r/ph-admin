import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { RESIDENCY_PRODUCT_ID } from './residency-booking-policy';
import { residencyDigest } from './residency-provider-observation';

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

export interface ResidencyGroupFirstTarget {
  orderId: string;
  exerciseId: string;
}

export function residencyGroupFirstFingerprint(purchase: Parameters<typeof residencyPaidRecoveryFingerprint>[0], target: ResidencyGroupFirstTarget): string {
  return residencyDigest(['GROUP_FIRST_V1', residencyPaidRecoveryFingerprint(purchase), target.orderId, target.exerciseId]);
}

/** A root-owned, short-lived permit for one exact paid GROUP order. */
export async function residencyGroupFirstAdmitted(fingerprint: string): Promise<boolean> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_GROUP_FIRST_CONTROL_FILE;
  if (!filename || !isAbsolute(filename) || !fingerprintPattern.test(fingerprint)) return false;
  try {
    const directory = dirname(filename);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || await realpath(directory) !== directory) return false;
    const control = await readTrustedControl(filename);
    if (!control?.rootOnly) return false;
    const permit = JSON.parse(control.contents);
    if (!permit || Object.keys(permit).length !== 5 || permit.version !== 1 || permit.mode !== 'group-first'
      || permit.purchaseFingerprint !== fingerprint) return false;
    const start = utcTimestamp(permit.issuedAt), end = utcTimestamp(permit.expiresAt), now = Date.now();
    return start <= now && now < end && end - start <= maxRecoveryDurationMs;
  } catch {
    return false;
  }
}

function isAutoactivationAdmitted(
  control: { [key: string]: unknown }, purchase: PublicPurchase, proof: PaidProof
): boolean {
  if (Object.keys(control).length !== 8 || control.version !== 1 || control.tenantId !== purchase.tenantId
    || typeof control.policyDigest !== 'string' || !fingerprintPattern.test(control.policyDigest)) return false;
  const tenantScope = control.scope === 'tenant';
  if (!tenantScope && control.scope !== residencyAutoactivationOrderFingerprint(purchase)) return false;
  const now = Date.now();
  const start = utcTimestamp(control.issuedAt), end = utcTimestamp(control.expiresAt);
  const paidFrom = utcTimestamp(control.paidFrom);
  if (!(start <= now && now < end && paidFrom <= start
    && end - start <= (tenantScope ? maxAutoactivationDurationMs : maxRecoveryDurationMs))
    || (!tenantScope && paidFrom !== start)) return false;
  if (proof.phase === 'preflight') return true;
  const paidAt = utcTimestamp(proof.activeFrom);
  return proof.policyDigest === control.policyDigest && paidFrom <= paidAt && paidAt <= now;
}

function isRecoveryAdmitted(control: { [key: string]: unknown }, fingerprint: string): boolean {
  if (Object.keys(control).length !== 5 || control.version !== 1
    || !Array.isArray(control.purchases) || control.purchases.length < 1
    || control.purchases.length > maxRecoveryPurchases
    || !control.purchases.every((value: unknown) => typeof value === 'string' && fingerprintPattern.test(value))
    || new Set(control.purchases).size !== control.purchases.length) return false;
  const start = utcTimestamp(control.issuedAt), end = utcTimestamp(control.expiresAt), now = Date.now();
  return start <= now && now < end && end - start <= maxRecoveryDurationMs
    && control.purchases.includes(fingerprint);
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
      return isRecoveryAdmitted(manifest, recoveryFingerprint);
    }
    return manifest?.mode === 'autoactivate-paid' && autoactivation !== undefined
      && isAutoactivationAdmitted(manifest, autoactivation.purchase, autoactivation.proof);
  } catch {
    return false;
  }
}

export async function residencyPublicPaymentAdmitted(purchase: PublicPurchase, proof: PaidProof): Promise<boolean> {
  if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate') return false;
  return residencyAdmissionOpen(residencyPaidRecoveryFingerprint(purchase), { purchase, proof });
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
