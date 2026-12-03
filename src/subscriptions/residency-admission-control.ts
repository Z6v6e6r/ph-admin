import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { RESIDENCY_PRODUCT_ID } from './residency-booking-policy';
import { residencyDigest } from './residency-provider-observation';

const maxControlBytes = 1024;
const maxRecoveryDurationMs = 15 * 60_000;
const maxRecoveryPurchases = 7;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/;
const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function residencyPaidRecoveryFingerprint(purchase: {
  tenantId: string;
  providerClientId: string;
  providerTransactionId: string;
  clientSubscriptionId: string;
}): string {
  return residencyDigest([purchase.tenantId, RESIDENCY_PRODUCT_ID, purchase.providerClientId,
    purchase.providerTransactionId, purchase.clientSubscriptionId]);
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
    return currentRecoveryWindow(permit.issuedAt, permit.expiresAt);
  } catch {
    return false;
  }
}

function currentRecoveryWindow(issuedAt: unknown, expiresAt: unknown): boolean {
  if (typeof issuedAt !== 'string' || typeof expiresAt !== 'string'
    || !utcTimestampPattern.test(issuedAt) || !utcTimestampPattern.test(expiresAt)) return false;
  const start = Date.parse(issuedAt), end = Date.parse(expiresAt), now = Date.now();
  return start <= now && now < end && end - start <= maxRecoveryDurationMs
    && new Date(start).toISOString() === issuedAt && new Date(end).toISOString() === expiresAt;
}

function isRecoveryAdmitted(contents: string, fingerprint: string): boolean {
  const control = JSON.parse(contents);
  if (!control || Object.keys(control).length !== 5 || control.version !== 1 || control.mode !== 'reconcile-paid'
    || !Array.isArray(control.purchases) || control.purchases.length < 1
    || control.purchases.length > maxRecoveryPurchases
    || !control.purchases.every((value: unknown) => typeof value === 'string' && fingerprintPattern.test(value))
    || new Set(control.purchases).size !== control.purchases.length) return false;
  return currentRecoveryWindow(control.issuedAt, control.expiresAt) && control.purchases.includes(fingerprint);
}

/**
 * The unset path retains legacy behavior. A trusted "open" file admits normal
 * writes. A recovery manifest only admits an exact paid public worker purchase.
 */
export async function residencyAdmissionOpen(recoveryFingerprint?: string): Promise<boolean> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (filename === undefined) return true;
  const control = await readTrustedControl(filename);
  if (!control) return false;
  if (control.contents === 'open' || control.contents === 'open\n') return true;
  if (recoveryFingerprint === undefined || !control.rootOnly) return false;
  try {
    return isRecoveryAdmitted(control.contents, recoveryFingerprint);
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
