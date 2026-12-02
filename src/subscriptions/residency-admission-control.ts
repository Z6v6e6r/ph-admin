import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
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

function isRecoveryAdmitted(contents: string, fingerprint: string): boolean {
  const control = JSON.parse(contents);
  if (!control || Object.keys(control).length !== 5 || control.version !== 1 || control.mode !== 'reconcile-paid'
    || !Array.isArray(control.purchases) || control.purchases.length < 1
    || control.purchases.length > maxRecoveryPurchases
    || !control.purchases.every((value: unknown) => typeof value === 'string' && fingerprintPattern.test(value))
    || new Set(control.purchases).size !== control.purchases.length) return false;
  const { issuedAt, expiresAt } = control;
  if (typeof issuedAt !== 'string' || typeof expiresAt !== 'string'
    || !utcTimestampPattern.test(issuedAt) || !utcTimestampPattern.test(expiresAt)) return false;
  const start = Date.parse(issuedAt), end = Date.parse(expiresAt), now = Date.now();
  return start <= now && now < end && end - start <= maxRecoveryDurationMs
    && new Date(start).toISOString() === issuedAt && new Date(end).toISOString() === expiresAt
    && control.purchases.includes(fingerprint);
}

/**
 * The unset path retains legacy behavior. A trusted "open" file admits normal
 * writes. A recovery manifest only admits an exact paid public worker purchase.
 */
export async function residencyAdmissionOpen(recoveryFingerprint?: string): Promise<boolean> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  if (filename === undefined) return true;
  if (!isAbsolute(filename)) return false;
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return false;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.uid !== 0 && stat.uid !== process.geteuid?.())
      || (stat.mode & 0o022) !== 0 || stat.size < 4 || stat.size > maxControlBytes) return false;
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) return false;
    const mode = bytes.toString('utf8', 0, bytesRead);
    if (mode === 'open' || mode === 'open\n') return true;
    return recoveryFingerprint !== undefined && stat.uid === 0 && (stat.mode & 0o777) === 0o600
      && isRecoveryAdmitted(mode, recoveryFingerprint);
  } catch {
    return false;
  } finally {
    await file.close().catch(() => undefined);
  }
}
