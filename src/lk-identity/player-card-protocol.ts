import { createHmac, timingSafeEqual } from 'node:crypto';

// Identical wire contract in LK2 and CUP. Only server configuration selects the tenant.
export const route = '/api/internal/lk2/player-card/v1';
export const lifetimeMs = 12000;
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const digest = /^[\da-f]{64}$/;
export const phonePattern = /^\+7\d{10}$/;

export function signature(
  secret: string,
  step: 'binding' | 'challenge' | 'ticket' | 'resolve' | 'result',
  ...fields: (string | number)[]
): string {
  return createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(JSON.stringify(['POST', route, 'local-padel', 'iSkq6G', 'PLAYER_ID', step, ...fields]))
    .digest('hex');
}

export function authentic(actual: unknown, expected: string): boolean {
  return (
    typeof actual === 'string' &&
    digest.test(actual) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

export function exactObject(input: unknown, keys: string[]): input is Record<string, unknown> {
  return (
    typeof input === 'object' &&
    input !== null &&
    !Array.isArray(input) &&
    Object.keys(input).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(input, key))
  );
}
