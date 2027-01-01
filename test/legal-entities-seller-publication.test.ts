import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import {
  LEGAL_ENTITIES_SCOPE, SellerProfile, SellerPublicationContext, readSellerProfile
} from '../src/legal-entities/seller-profile';
import {
  SellerPublication, SellerPublicationJournal, SellerPublicationService
} from '../src/legal-entities/seller-publication.service';

// lk2 0d8c59d81, packages/api-contracts/src/fixtures/game-sales-v1.json, profile
const profile: SellerProfile = {
  sellerProfileId: '00000000-0000-4000-8000-000000000001',
  sellerProfileVersion: 3,
  tenantId: '00000000-0000-4000-8000-000000000002',
  stationId: '00000000-0000-4000-8000-000000000003',
  serviceVersion: 5,
  serviceId: '00000000-0000-4000-8000-000000000004',
  channel: 'lk2_web',
  validFrom: '2030-01-01T00:00:00Z',
  validUntil: '2030-02-01T00:00:00Z',
  state: 'published',
  environment: 'test',
  sellerId: '00000000-0000-4000-8000-000000000005',
  sellerKind: 'legal_entity',
  acquiringRouteId: '00000000-0000-4000-8000-000000000006',
  fiscalRouteId: '00000000-0000-4000-8000-000000000007',
  fiscalIssuer: 'direct',
  fiscalPolicyVersion: 2
};

const other = '00000000-0000-4000-8000-000000000022';
const context: SellerPublicationContext = {
  tenantId: profile.tenantId, stationId: profile.stationId, environment: 'test',
  user: {
    id: 'synthetic-publisher', authSource: 'token', storedRightsConfirmed: true, roleIds: [Role.SUPER_ADMIN],
    permissions: ['*'], roles: [Role.SUPER_ADMIN], stationIds: [], connectorRoutes: [],
    permissionStationScopes: { [LEGAL_ENTITIES_SCOPE]: null }
  }
};
const revoke = { ...profile, state: 'revoked' } as const;

function command(payload: unknown = profile, expectedRevision = 0, idempotencyKey = 'publication-01') {
  return { profile: payload, expectedRevision, idempotencyKey, correlationId: 'correlation-01' };
}

function fixture() {
  const events: SellerPublication[] = [];
  const controls = { approved: true, failAfterAppend: false };
  const journal: SellerPublicationJournal = {
    async read(tenantId) {
      return events.filter(e => e.profile.tenantId === tenantId);
    },
    async append(tenantId, expectedRevision, entry) {
      if (events.filter(e => e.profile.tenantId === tenantId).length !== expectedRevision) return false;
      events.push(entry);
      if (controls.failAfterAppend) throw new Error('test-only transport failure');
      return true;
    }
  };
  const service = new SellerPublicationService(journal, {
    async isApproved(snapshot) {
      return controls.approved && snapshot.fiscalIssuer === 'direct' && snapshot.fiscalPolicyVersion === 2;
    }
  });
  const preview = (at = profile.validFrom, target = context) =>
    service.forNewSale(target, profile.serviceId, profile.serviceVersion, new Date(at));
  const historical = (target = context) =>
    service.historical(target, profile.sellerProfileId, profile.sellerProfileVersion);
  return { service, events, controls, preview, historical };
}

test('the 17-field profile is closed to extra data, missing fields and invalid values', () => {
  assert.deepEqual(readSellerProfile(profile), profile);
  assert.equal(Object.keys(profile).length, 17);
  for (const key of Object.keys(profile)) {
    const incomplete: Record<string, unknown> = { ...profile };
    delete incomplete[key];
    assert.throws(() => readSellerProfile(incomplete), /SELLER_PROFILE_INVALID/);
  }
  for (const change of [
    { credentials: {} }, { permissionStationScopes: { [LEGAL_ENTITIES_SCOPE]: null } },
    { authSource: 'token' }, { storedRightsConfirmed: true }, { idempotencyKey: 'payload-key' },
    { sellerId: 'merchant' }, { sellerKind: 'company' }, { channel: 'other' },
    { serviceVersion: 0 }, { sellerProfileVersion: 1.5 }, { fiscalPolicyVersion: 2147483648 },
    { fiscalIssuer: 'unconfigured' }, { state: 'draft' }, { environment: 'other' },
    { validFrom: '2030-01-01' }, { validUntil: '2030-02-30T00:00:00Z' },
    { validUntil: '2030-13-01T00:00:00Z' }, { validUntil: '2030-02-29T00:00:00Z' },
    { validUntil: '2030-01-01T03:00:00+03:00' }
  ]) assert.throws(() => readSellerProfile({ ...profile, ...change }), /SELLER_PROFILE_INVALID/);
});

test('scoped, stale, header-only and legacy admins cannot publish or inspect another profile', async () => {
  const { service, preview, historical, events } = fixture();
  await service.publish(context, command());
  for (const user of [
    { ...context.user, authSource: 'headers' as const },
    { ...context.user, authSource: 'anonymous' as const },
    { ...context.user, storedRightsConfirmed: undefined },
    { ...context.user, storedRightsConfirmed: false },
    { ...context.user, roleIds: [Role.STATION_ADMIN] },
    { ...context.user, stationIds: [profile.stationId] },
    { ...context.user, permissionStationScopes: { 'gift-certificates:super-admin-sales': null } },
    { ...context.user, permissionStationScopes: { [LEGAL_ENTITIES_SCOPE]: [profile.stationId] } }
  ]) {
    const scoped = { ...context, user };
    await assert.rejects(service.currentRevision(scoped), /SELLER_PROFILE_FORBIDDEN/);
    await assert.rejects(service.publish(scoped, command()), /SELLER_PROFILE_FORBIDDEN/);
    await assert.rejects(preview(undefined, scoped), /SELLER_PROFILE_FORBIDDEN/);
    await assert.rejects(historical(scoped), /SELLER_PROFILE_FORBIDDEN/);
  }
  for (const target of [
    { ...context, tenantId: other }, { ...context, stationId: other },
    { ...context, environment: 'production' as const }
  ]) {
    await assert.rejects(service.publish(target, command()), /SELLER_PROFILE_FORBIDDEN/);
    await assert.rejects(preview(undefined, target), /SALE_PROFILE_INACTIVE/);
    await assert.rejects(historical(target), /SELLER_SNAPSHOT_NOT_FOUND/);
  }
  assert.equal(events.length, 1);
});

test('exact retry after a lost response returns the committed result without republishing', async () => {
  const { service, events, controls } = fixture();
  const forged = { ...command(), user: context.user };
  await assert.rejects(service.publish(context, forged), /COMMAND_INVALID/);
  await assert.rejects(service.publish(context, command(profile, 0, 'short')), /COMMAND_INVALID/);
  await assert.rejects(service.publish(context, { ...command(), correlationId: '' }), /COMMAND_INVALID/);
  controls.failAfterAppend = true;
  await assert.rejects(service.publish(context, command()), /SELLER_PUBLICATION_UNAVAILABLE/);
  controls.failAfterAppend = false;
  const replay = await service.publish(context, { ...command(), correlationId: 'after-restart' });
  assert.equal(events.length, 1);
  assert.equal(replay.commandId, events[0].commandId);
  assert.equal(replay.revision, 1);
  assert.equal(events[0].actorId, context.user.id);
  assert.equal(events[0].correlationId, 'correlation-01');
  assert.equal(JSON.stringify(events).includes('publication-01'), false);
  await assert.rejects(service.publish(context, command({ ...profile, acquiringRouteId: other })),
    /IDEMPOTENCY_KEY_REUSED/);
  await assert.rejects(service.publish(context, command(profile, 1)), /IDEMPOTENCY_KEY_REUSED/);
});

test('a concurrent retry is deduplicated and competing edits cannot overwrite a revision', async () => {
  const { service, events } = fixture();
  const results = await Promise.all([service.publish(context, command()), service.publish(context, command())]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(events.length, 1);
  const changes = await Promise.allSettled([
    service.publish(context, command(revoke, 1, 'revoke-001')),
    service.publish(context, command(revoke, 1, 'revoke-002'))
  ]);
  assert.equal(changes.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(changes.filter(r => r.status === 'rejected' && /SALE_VERSION_CONFLICT/.test(r.reason.message)).length, 1);
  assert.equal(events.length, 2);
});

test('one approved route per service version and half-open interval, including across sellers', async () => {
  const { service, preview, controls, events } = fixture();
  await assert.rejects(service.publish(context, command({ ...profile, fiscalIssuer: 'bank' })), /SALE_PROFILE_INACTIVE/);
  await service.publish(context, command());
  const alternate = { ...profile, sellerId: other, sellerProfileId: other };
  await assert.rejects(service.publish(context, command(alternate, 1, 'alternate-01')), /SALE_VERSION_CONFLICT/);
  assert.deepEqual((await preview()).profile, profile);
  await assert.rejects(preview(profile.validUntil), /SALE_PROFILE_INACTIVE/);
  const next = { ...alternate, validFrom: profile.validUntil, validUntil: '2030-03-01T00:00:00Z' };
  await service.publish(context, command(next, 1, 'alternate-02'));
  assert.deepEqual((await preview(profile.validUntil)).profile, next);
  controls.approved = false;
  await assert.rejects(preview(), /SALE_PROFILE_INACTIVE/);
  assert.equal(events.length, 2);
});

test('revocation survives replay and changing the merchant preserves the old order snapshot', async () => {
  const { service, preview, historical, controls, events } = fixture();
  const original = { ...profile };
  const first = await service.publish(context, command(original));
  original.acquiringRouteId = other;
  assert.equal(Object.isFrozen((await preview()).profile), true);
  await assert.rejects(service.publish(context, command({ ...revoke, acquiringRouteId: other }, 1, 'bad-revoke')),
    /SALE_VERSION_CONFLICT/);
  controls.approved = false;
  await service.publish(context, command(revoke, 1, 'revoke-001'));
  assert.equal(await service.currentRevision(context), 2);
  controls.approved = true;
  assert.deepEqual(await service.publish(context, command()), first);
  await assert.rejects(preview(), /SALE_PROFILE_INACTIVE/);
  await assert.rejects(service.publish(context, command(profile, 2, 'new-key-01')), /SALE_VERSION_CONFLICT/);
  const replacement = { ...profile, acquiringRouteId: other, sellerProfileVersion: 4 };
  await service.publish(context, command(replacement, 2, 'replacement-01'));
  assert.deepEqual((await preview()).profile, replacement);
  assert.deepEqual(await historical(), profile);
  assert.equal(events.length, 3);
});

test('an incomplete revision history fails closed', async () => {
  const { service, preview, events } = fixture();
  await service.publish(context, command());
  events[0] = { ...events[0], revision: 2 };
  await assert.rejects(preview(), /SELLER_PUBLICATION_UNAVAILABLE/);
});

test('revoked session cannot replay a successful request or read a prior order', async () => {
  const { service, events, historical } = fixture();
  await service.publish(context, command());
  const revokedSession = { ...context, user: undefined } as unknown as SellerPublicationContext;
  await assert.rejects(service.publish(revokedSession, command()), /SELLER_PROFILE_FORBIDDEN/);
  await assert.rejects(historical(revokedSession), /SELLER_PROFILE_FORBIDDEN/);
  assert.equal(events.length, 1);
});

test('a later version cannot reassign an identity to a different station or environment', async () => {
  const { service, preview } = fixture();
  await service.publish(context, command());
  for (const change of [{ stationId: other }, { environment: 'production' as const }]) {
    const switched = { ...context, ...change };
    const request = command({ ...profile, ...change, sellerProfileVersion: 4 }, 1, 'new-scope');
    await assert.rejects(service.publish(switched, request), /SALE_VERSION_CONFLICT/);
  }
  const production = { ...context, environment: 'production' as const };
  const separate = { ...profile, sellerProfileId: other, environment: 'production' as const,
    acquiringRouteId: other, fiscalRouteId: other };
  await service.publish(production, command(separate, 1, 'production-test'));
  assert.deepEqual((await preview(undefined, production)).profile, separate);
  assert.deepEqual((await preview()).profile, profile);
});
