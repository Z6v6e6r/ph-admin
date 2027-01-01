import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { Role } from '../common/rbac/role.enum';

// C06 grants this only after checking the built-in role and both persisted station caps.
// An older server that does not issue this scope cannot publish seller profiles.
export const LEGAL_ENTITIES_SCOPE = 'legal-entities:global';

export interface SellerPublicationContext {
  readonly user: RequestUser;
  readonly tenantId: string;
  readonly stationId: string;
  readonly environment: 'test' | 'production';
}

// Internal GameSaleSellerProfile v1. Neither a legal entity draft nor a credential container.
export interface SellerProfile {
  readonly tenantId: string;
  readonly sellerProfileId: string;
  readonly sellerProfileVersion: number;
  readonly sellerId: string;
  readonly sellerKind: 'legal_entity' | 'individual_entrepreneur';
  readonly stationId: string;
  readonly serviceId: string;
  readonly serviceVersion: number;
  readonly channel: 'lk2_web';
  readonly validFrom: string;
  readonly validUntil: string;
  readonly environment: 'test' | 'production';
  readonly acquiringRouteId: string;
  readonly fiscalRouteId: string;
  readonly fiscalIssuer: 'bank' | 'direct';
  readonly fiscalPolicyVersion: number;
  readonly state: 'published' | 'revoked';
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export function isVersion(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 2147483647;
}

function isTime(value: unknown): boolean {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) return false;
  // Date.parse normalizes impossible dates such as February 30.
  const day = value.slice(0, 10);
  const parsedDay = new Date(day);
  return Number.isFinite(parsedDay.getTime()) && parsedDay.toISOString().slice(0, 10) === day;
}

const validation: Record<keyof SellerProfile, (value: unknown) => boolean> = {
  tenantId: isUuid,
  sellerProfileId: isUuid,
  sellerProfileVersion: isVersion,
  sellerId: isUuid,
  sellerKind: v => v === 'legal_entity' || v === 'individual_entrepreneur',
  stationId: isUuid,
  serviceId: isUuid,
  serviceVersion: isVersion,
  channel: v => v === 'lk2_web',
  validFrom: isTime,
  validUntil: isTime,
  environment: v => v === 'test' || v === 'production',
  acquiringRouteId: isUuid,
  fiscalRouteId: isUuid,
  fiscalIssuer: v => v === 'bank' || v === 'direct',
  fiscalPolicyVersion: isVersion,
  state: v => v === 'published' || v === 'revoked'
};

export function requirePublisher(context: SellerPublicationContext): RequestUser {
  const user = context?.user;
  if (!user || user.authSource !== 'token' || user.storedRightsConfirmed !== true ||
      typeof user.id !== 'string' || !user.id.trim() ||
      !Array.isArray(user.roleIds) || !user.roleIds.includes(Role.SUPER_ADMIN) ||
      !Array.isArray(user.permissions) || !user.permissions.includes('*') ||
      !Array.isArray(user.stationIds) || user.stationIds.length !== 0 ||
      user.permissionStationScopes?.[LEGAL_ENTITIES_SCOPE] !== null ||
      !isUuid(context.tenantId) || !isUuid(context.stationId) ||
      (context.environment !== 'test' && context.environment !== 'production')) {
    throw new ForbiddenException('SELLER_PROFILE_FORBIDDEN');
  }
  return user;
}

export function matchesScope(context: SellerPublicationContext, profile: SellerProfile): boolean {
  return profile.tenantId === context.tenantId && profile.stationId === context.stationId &&
    profile.environment === context.environment;
}

export function readSellerProfile(input: unknown): SellerProfile {
  const invalid = () => new BadRequestException('SELLER_PROFILE_INVALID');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const fields = Object.keys(validation) as (keyof SellerProfile)[];
  const body = input as Record<string, unknown>;
  if (Object.keys(body).length !== fields.length) throw invalid();
  // Project once in canonical order, with no imported nested data or unknown fields.
  const normalized = Object.fromEntries(fields.map(key => {
    const value = body[key];
    if (!Object.prototype.hasOwnProperty.call(body, key) || !validation[key](value)) throw invalid();
    return [key, value];
  })) as unknown as SellerProfile;
  if (Date.parse(normalized.validFrom) >= Date.parse(normalized.validUntil)) throw invalid();
  return Object.freeze(normalized);
}
