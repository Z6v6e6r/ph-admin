import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { LkIdentityService } from '../src/lk-identity/lk-identity.service';
import { RESIDENCY_BOOKING_COMPATIBILITY } from '../src/subscriptions/residency-booking-policy';
import { ResidencyObservationRepository } from '../src/subscriptions/residency-observation.repository';
import { normalizeResidencyProviderFacts, residencyDigest, residencyInstanceId, StoredResidencyObservation } from '../src/subscriptions/residency-provider-observation';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { ResidencyQuoteContextService } from '../src/subscriptions/residency-quote-context.service';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { SubscriptionTrustedShadowController } from '../src/subscriptions/subscriptions.controller';
import { actor, bindingFixture, NOW, providerFixture } from './residency-provider-sync.test';

export const quoteFixture = (now = new Date(NOW), id = 'subscription:residency-test') => {
  const binding = bindingFixture(false, ['viva:direction:3108:type:605']);
  binding.mapping.revision = 165;
  const source = providerFixture();
  const start = new Date(now.getTime() - 3_600_000).toISOString();
  source.subscription.subscriptionId = id;
  source.subscription.purchaseDate = start;
  source.subscription.activationDate = start;
  source.subscription.expirationDate = new Date(Date.parse(start) + 30 * 86400000).toISOString();
  source.transaction.paymentDate = start;
  source.instanceObservedAt = new Date(now.getTime() - 1000).toISOString();
  source.productObservedAt = new Date(now.getTime() - 1010).toISOString();
  const published = binding.publications[0];
  binding.fence = buildSubscriptionProjectionFence({ mapping: binding.mapping, publication: published, previous: null });
  const facts = normalizeResidencyProviderFacts({
    ...source, clientSubscriptionId: id, providerClientId: actor.providerClientId, observedAt: now.toISOString()
  });
  const original = new Date(now.getTime() - 60_000).toISOString();
  const observation: StoredResidencyObservation = {
    schemaVersion: 1, sourceKind: 'VIVA_OWNED_SUBSCRIPTION_READ',
    subscriptionInstanceId: residencyInstanceId(actor.tenantId, id), ...actor, clientSubscriptionId: id,
    facts,
    binding: {
      subscriptionTypeId: published.subscriptionTypeId, policyVersion: published.policyVersion,
      policyDigest: published.policyDigest, mappingId: published.mappingId, publicationId: published.publicationId
    },
    evidence: { instanceObservedAt: original, productObservedAt: original, productEvidenceRef: source.productEvidenceRef,
      sourceDigest: facts.sourceDigest, mappingRevision: 156 },
    revision: 116, createdAt: original, updatedAt: original, refreshId: residencyDigest({ id })
  };
  return { binding, source, observation };
};

export function quoteHarness(
  fixture: ReturnType<typeof quoteFixture>,
  now: Date,
  changes: {
    binding?: (read: number, value: ReturnType<typeof quoteFixture>['binding']) => void;
    observation?: (read: number, value: StoredResidencyObservation) => StoredResidencyObservation | null;
  } = {}
) {
  let bindings = 0, observations = 0, provider = 0;
  const { binding, source, observation } = fixture;
  const repository: Pick<ResidencyObservationRepository, 'quoteBinding' | 'quoteObservation'> = {
    quoteBinding: async (tenant, deadline) => {
      assert.equal(tenant, actor.tenantId);
      assert.ok(deadline > Date.now());
      const result = structuredClone(binding);
      bindings++;
      changes.binding?.(bindings, result);
      return result;
    },
    quoteObservation: async owner => {
      assert.deepEqual(owner, { tenantId: actor.tenantId, providerClientId: actor.providerClientId,
        clientSubscriptionId: observation.clientSubscriptionId });
      observations++;
      const result = structuredClone(observation);
      return changes.observation ? changes.observation(observations, result) : result;
    }
  };
  const viva: Pick<VivaAdminService, 'readResidencyQuoteEvidence'> = {
    readResidencyQuoteEvidence: async input => {
      provider++;
      assert.equal(input.clientId, actor.providerClientId);
      assert.equal(input.clientSubscriptionId, observation.clientSubscriptionId);
      assert.equal(input.studioId, 'studio:fixture');
      return source;
    }
  };
  class FixedClock extends ResidencyQuoteContextService {
    protected now(): Date { return now; }
  }
  const identity = { authorizeResidencyQuote: async () => actor } as SubscriptionRuntimeContextService;
  const service = new FixedClock(identity, repository as ResidencyObservationRepository, viva as VivaAdminService);
  return {
    read: () => service.read('Bearer fixture', 'fixture', { clientSubscriptionId: observation.clientSubscriptionId }),
    counts: () => ({ bindings, observations, provider })
  };
}

const code = (expected: string) => (error: unknown) =>
  error instanceof HttpException && (error.getResponse() as { code?: string }).code === expected;

if (require.main === module) {
  test('uses fresh Viva evidence and the actual purchase-bound policy with no instance projection or writes', async () => {
    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID = 'studio:fixture';
    const fixture = quoteFixture();
    // A past observation can be stale or inactive. The current provider state is authoritative.
    fixture.observation.facts.eligible = false;
    const harness = quoteHarness(fixture, new Date(NOW));
    const result = await harness.read();
    assert.deepEqual(harness.counts(), { bindings: 2, observations: 2, provider: 1 });
    assert.equal(result.observedAt, fixture.source.productObservedAt);
    assert.equal(result.validUntil, '2026-11-10T13:00:28.990Z');
    assert.deepEqual(result.runtimeCompatibility, RESIDENCY_BOOKING_COMPATIBILITY);
    assert.equal(result.context.policyDigest, fixture.binding.publications[0].policyDigest);
    assert.deepEqual(result.context.policy.benefitRules.map(rule => rule.category), ['GAME', 'GROUP_TRAINING']);
    assert.deepEqual(result.context.evidence, {
      mappingId: fixture.binding.mapping.mappingId, mappingRevision: 165, mappingVerifiedAt: fixture.binding.mapping.verifiedAt,
      publicationId: fixture.binding.publications[0].publicationId, publishedAt: fixture.binding.publications[0].publishedAt,
      instanceRevision: 116, instanceAsOf: fixture.observation.evidence.instanceObservedAt
    });
    assert.equal(result.context.instance.activeFrom, fixture.source.transaction.paymentDate);
  });

  test('fails closed before the provider for a missing, foreign or invalid immutable observation', async () => {
    for (const change of [
      () => null,
      (_: number, saved: StoredResidencyObservation) => ({ ...saved, clientRefHash: 'f'.repeat(64) }),
      (_: number, saved: StoredResidencyObservation) => ({ ...saved, providerClientId: 'client:foreign' }),
      (_: number, saved: StoredResidencyObservation) => ({ ...saved, revision: 0 })
    ]) {
      const harness = quoteHarness(quoteFixture(), new Date(NOW), { observation: change });
      await assert.rejects(harness.read(), code('RESIDENCY_QUOTE_CONTEXT_OBSERVATION_UNAVAILABLE'));
      assert.deepEqual(harness.counts(), { bindings: 1, observations: 1, provider: 0 });
    }
  });

  test('rejects evidence drift, inactive or foreign Viva results, and stale or future reads', async () => {
    const cases: Array<[string, (fixture: ReturnType<typeof quoteFixture>) => void]> = [
      ['RESIDENCY_QUOTE_CONTEXT_PURCHASE_BINDING_CHANGED', f => { f.observation.binding.policyVersion++; }],
      ['RESIDENCY_QUOTE_CONTEXT_PURCHASE_BINDING_CHANGED', f => { f.observation.facts.acquisitionInstantNs += '1'; }],
      ['RESIDENCY_QUOTE_CONTEXT_PURCHASE_BINDING_CHANGED', f => { f.observation.facts.purchaseAmountMinor = 71100; }],
      ['RESIDENCY_QUOTE_CONTEXT_NOT_ACTIVE', f => { f.source.subscription.status = 'HOLD'; }],
      ['RESIDENCY_SYNC_PROVIDER_IDENTITY', f => { f.source.transaction.client.id = 'client:foreign'; }],
      ['RESIDENCY_QUOTE_CONTEXT_OBSERVATION_EXPIRED', f => { f.source.productObservedAt = '2026-11-10T12:59:30.000Z'; }],
      ['RESIDENCY_QUOTE_CONTEXT_OBSERVATION_EXPIRED', f => { f.source.instanceObservedAt = '2026-11-10T13:00:00.010Z'; }]
    ];
    for (const [expected, change] of cases) {
      const fixture = quoteFixture();
      change(fixture);
      await assert.rejects(quoteHarness(fixture, new Date(NOW)).read(), code(expected));
    }
    for (const change of [
      { binding: (read: number, b: ReturnType<typeof quoteFixture>['binding']) => { if (read === 2) b.fence.coordinationRevision++; } },
      { observation: (read: number, o: StoredResidencyObservation) => read === 1 ? o : { ...o, revision: o.revision + 1 } }
    ]) {
      const harness = quoteHarness(quoteFixture(), new Date(NOW), change);
      await assert.rejects(harness.read(), code('RESIDENCY_QUOTE_CONTEXT_BINDING_CHANGED'));
      assert.deepEqual(harness.counts(), { bindings: 2, observations: 2, provider: 1 });
    }
  });

  test('quote access is default-deny and isolated from the refresh credentials and flags', async () => {
    const token = 'q'.repeat(32), broadToken = 'b'.repeat(32);
    const flags = {
      SUBSCRIPTIONS_RUNTIME_TENANT_ID: actor.tenantId,
      SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN: broadToken,
      SUBSCRIPTIONS_RUNTIME_HASH_PEPPER: 'p'.repeat(32),
      SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED: 'false',
      SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_TOKEN: token,
      SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_VIVA_CLIENT_ID: actor.providerClientId,
      SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED: 'false',
      SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED: 'true'
    };
    Object.assign(process.env, flags);
    let called = 0;
    let presentedActor = { tenantKey: actor.tenantId, clientId: actor.providerClientId };
    const identity = { verifyTrustedBearer: async (value: string) => {
      called++;
      if (value !== 'Bearer fixture') throw new UnauthorizedException();
      return { actor: presentedActor };
    } } as LkIdentityService;
    const service = new SubscriptionRuntimeContextService(identity, {} as SubscriptionsRepository);
    await assert.rejects(service.authorizeResidencyQuote('Bearer fixture', token), code('RESIDENCY_QUOTE_CONTEXT_DISABLED'));
    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = 'true';
    for (const bad of [undefined, broadToken, 'x'.repeat(32)]) {
      await assert.rejects(service.authorizeResidencyQuote('Bearer fixture', bad), ForbiddenException);
    }
    assert.equal(called, 0);
    await assert.rejects(service.authorizeResidencyQuote(undefined, token), UnauthorizedException);
    assert.equal((await service.authorizeResidencyQuote('Bearer fixture', token)).providerClientId, actor.providerClientId);
    presentedActor = { ...presentedActor, clientId: 'client:foreign' };
    await assert.rejects(service.authorizeResidencyQuote('Bearer fixture', token), ForbiddenException);
    presentedActor = { tenantKey: 'tenant:foreign', clientId: actor.providerClientId };
    await assert.rejects(service.authorizeResidencyQuote('Bearer fixture', token), ForbiddenException);
    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_TOKEN = broadToken;
    await assert.rejects(service.authorizeResidencyQuote('Bearer fixture', broadToken), code('RESIDENCY_QUOTE_CONTEXT_CONFIG_INVALID'));
    await assert.rejects(service.authorizeResidencyRefresh('Bearer fixture', broadToken), code('RESIDENCY_SYNC_DISABLED'));
  });

  test('the quote endpoint delegates to the read-only service and rejects the legacy header', () => {
    const dto = { clientSubscriptionId: 'subscription:residency-test' };
    const controller: SubscriptionTrustedShadowController = Object.assign(
      Object.create(SubscriptionTrustedShadowController.prototype), {
        residencySync: { refresh: () => assert.fail('Quote must not call refresh') },
        residencyQuote: {
          read: (authorization: string, token: string, body: typeof dto) => {
            assert.equal(authorization, 'Bearer fixture');
            assert.equal(token, 'fixture-quote');
            assert.equal(body, dto);
            return 'quote-context';
          }
        }
      }
    );
    assert.throws(() => controller.residencyQuoteContext('Bearer fixture', 'fixture-quote', 'legacy', dto),
      code('RESIDENCY_QUOTE_CONTEXT_FORBIDDEN'));
    assert.equal(controller.residencyQuoteContext('Bearer fixture', 'fixture-quote', undefined, dto), 'quote-context');
  });
}
