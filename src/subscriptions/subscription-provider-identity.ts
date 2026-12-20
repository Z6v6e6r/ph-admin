import { get } from 'node:https';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

const PROFILE_URL = 'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/profile';
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;
const phone = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\D/g, '');
  const normalized = digits.length === 11 && digits.startsWith('8') ? '7' + digits.slice(1) : digits;
  return /^7\d{10}$/.test(normalized) ? normalized : null;
};

// Viva rejects fetch on this end-user route. A single native HTTPS GET never follows redirects.
function readProfile(authorization: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = get(PROFILE_URL, {
      headers: { Authorization: authorization, Accept: 'application/json' }, signal
    }, response => {
      response.on('error', reject);
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('Profile unavailable'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          response.destroy(new Error('Profile too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          if (!response.complete) throw new Error('Incomplete profile');
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
  });
}

/** The already verified widget JWT may omit the provider id. Resolve only its own profile. */
export async function resolveResidencyProviderIdentity(authorization: string | undefined,
  tenantId: string, phoneNorm: string): Promise<string> {
  if (tenantId !== 'iSkq6G' || !/^Bearer\s+\S+$/i.test(authorization || '') || phone(phoneNorm) !== phoneNorm) {
    throw new UnauthorizedException({ code: 'SUBSCRIPTIONS_RUNTIME_PROVIDER_CLIENT_REQUIRED' });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const profile = await readProfile(authorization!, controller.signal);
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('Invalid profile');
    const row = profile as Record<string, unknown>;
    const phones = [row.phone, row.phoneNumber, row.mobile].filter(value => value !== undefined && value !== null);
    if (typeof row.id !== 'string' || !ID.test(row.id) || !phones.length
      || phones.some(value => phone(value) !== phoneNorm)) {
      throw new UnauthorizedException({ code: 'SUBSCRIPTIONS_RUNTIME_PROFILE_IDENTITY_MISMATCH' });
    }
    return row.id;
  } catch (error) {
    if (error instanceof UnauthorizedException) throw error;
    throw new ServiceUnavailableException({ code: 'SUBSCRIPTIONS_RUNTIME_PROFILE_UNAVAILABLE' });
  } finally { clearTimeout(timeout); }
}
