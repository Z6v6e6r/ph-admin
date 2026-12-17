import https = require('node:https');
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { runProviderIdentityTests } from './subscriptions-provider-identity.test';
import { buildResidencyPolicyCandidate, RESIDENCY_BOOKING_COMPATIBILITY, RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { compileSubscriptionRuntimeProjection } from '../src/subscriptions/subscription-runtime-projection';
import * as assert from 'node:assert/strict';
import {
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { deriveSubscriptionProviderScope } from '../src/subscriptions/subscription-provider-scope';
import {
  StoredSubscriptionInstance,
  StoredSubscriptionPolicyPublication,
  StoredSubscriptionProviderMapping
} from '../src/subscriptions/subscriptions.types';

const HASH = 'a'.repeat(64);
const TOKEN = 'runtime-context-token-'.repeat(2);
const PEPPER = 'runtime-context-pepper-'.repeat(2);
const NOW = '2026-08-20T10:00:00.000Z';
const ENV_NAMES = [
  'SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED',
  'SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED',
  'SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN',
  'SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS',
  'SUBSCRIPTIONS_RUNTIME_TENANT_ID',
  'SUBSCRIPTIONS_RUNTIME_HASH_PEPPER'
] as const;
const originals = new Map(ENV_NAMES.map((name) => [name, process.env[name]]));

const publicationFixture = (): StoredSubscriptionPolicyPublication => {
  const runtimeProjection: StoredSubscriptionPolicyPublication['runtimeProjection'] = {
    runtimeSchemaVersion: 1,
    subscriptionTypeId: 'subscription_type:piter-friendship-12m',
    policyVersion: 1,
    status: 'PUBLISHED',
    effectiveAt: '2026-08-20T09:00:00.000Z',
    timeZone: 'Europe/Moscow',
    createGame: { enabled: true, durationsMinutes: [60] },
    joinGame: { enabled: true, minDurationMinutes: 60, maxDurationMinutes: 120 },
    activeServicesLimit: { enabled: false, max: null, scope: 'SUBSCRIPTION_BENEFIT_ONLY' },
    bookingWindow: { enabled: false, days: null },
    dailyUsageLimit: 1,
    usageUnitsByDuration: { '60': 1, '90': 1, '120': 1 },
    stationAccessRules: [{
      ruleId: 'station_rule:piter', enabled: true, priority: 1,
      selector: { kind: 'STATION_LIST', stationIds: ['1ea77cbf-bc36-49a1-96d6-f35c216a409b'] },
      surcharge: { kind: 'NONE', amountMinor: 0 }
    }],
    benefitRules: [
      {
        ruleId: 'benefit:create-60', enabled: true, category: 'GAME',
        actions: ['CREATE_GAME'], externalEventTypeIds: ['event_type:open-game'],
        productTypeIds: [], durationMinutes: [60],
        stationIds: ['1ea77cbf-bc36-49a1-96d6-f35c216a409b'],
        kind: 'FREE_ENTITLEMENT', valueMinor: null, percentage: null,
        partialPrice: null, priority: 1
      },
      {
        ruleId: 'benefit:join-60-120', enabled: true, category: 'GAME',
        actions: ['JOIN_GAME'], externalEventTypeIds: ['event_type:open-game'],
        productTypeIds: [], durationMinutes: [60, 90, 120],
        stationIds: ['1ea77cbf-bc36-49a1-96d6-f35c216a409b'],
        kind: 'FREE_ENTITLEMENT', valueMinor: null, percentage: null,
        partialPrice: null, priority: 2
      }
    ],
    lifecycle: {
      allowBookingsAfterExpiry: false,
      activationMode: 'FIRST_USE_OR_FIXED_DATE',
      activationWindowDays: 0,
      fixedActivationAt: '2026-09-30T21:00:00.000Z',
      fixedActivationTimeZone: 'Europe/Moscow',
      validityDays: 365
    },
    usage: {
      weeklyUsageLimit: null, monthlyUsageLimit: null, maxFutureBookings: null,
      minHoursBetweenUses: 0, blackoutDates: []
    }
  };
  return {
    schemaVersion: 1,
    publicationId: 'publication:piter-friendship-v1',
    subscriptionTypeId: runtimeProjection.subscriptionTypeId,
    policyVersion: 1,
    policyDigest: computeSubscriptionRuntimeProjectionDigest(runtimeProjection),
    mappingId: 'mapping:piter-friendship',
    dictionaryRevision: 'dictionary:2026-08-20',
    runtimeProjection,
    state: 'PUBLISHED',
    effectiveAt: runtimeProjection.effectiveAt,
    publishedAt: '2026-08-20T09:00:00.000Z',
    publishedBy: 'admin:subscriptions',
    supersededAt: null,
    supersededBy: null,
    impactPreviewRef: 'impact:piter-friendship-v1',
    approvalAuditRef: 'audit:piter-friendship-v1'
  };
};

const mappingFixture = (): StoredSubscriptionProviderMapping => ({
  schemaVersion: 1,
  mappingId: 'mapping:piter-friendship',
  tenantId: 'iSkq6G',
  provider: 'VIVA',
  providerProductId: 'product:piter-friendship',
  providerScope: { kind: 'STATION', scopeId: '1ea77cbf-bc36-49a1-96d6-f35c216a409b' },
  subscriptionTypeId: 'subscription_type:piter-friendship-12m',
  state: 'VERIFIED',
  evidenceRef: 'evidence:mapping-readback',
  verifiedAt: '2026-08-20T09:59:50.000Z',
  verifiedBy: 'admin:subscriptions',
  revision: 2,
  createdAt: '2026-08-20T09:00:00.000Z',
  createdBy: 'admin:subscriptions',
  updatedAt: '2026-08-20T09:59:50.000Z',
  updatedBy: 'admin:subscriptions',
  idempotency: {
    actorId: 'admin:subscriptions', key: 'mapping-create-piter',
    requestHash: HASH, correlationId: 'corr:mapping-piter'
  }
});

const instanceFixture = (): StoredSubscriptionInstance => ({
  schemaVersion: 1,
  subscriptionInstanceId: 'subscription_instance:piter-1',
  tenantId: 'iSkq6G',
  subscriptionTypeId: 'subscription_type:piter-friendship-12m',
  policyVersion: 1,
  policyDigest: publicationFixture().policyDigest,
  mappingId: 'mapping:piter-friendship',
  provider: 'VIVA',
  providerProductId: 'product:piter-friendship',
  providerClientId: 'provider_client:piter-1',
  clientSubscriptionId: 'client_subscription:piter-1',
  clientRefHash: '',
  homeStationId: '1ea77cbf-bc36-49a1-96d6-f35c216a409b',
  releaseProgramId: 'release_program:piter-2026',
  releasePhaseId: 'release_phase:piter-1',
  purchasePrice: { amountMinor: 1980000, currency: 'RUB' },
  state: 'ACTIVE',
  purchasedAt: '2026-08-20T09:00:00.000Z',
  activeFrom: '2026-08-20T09:00:00.000Z',
  activeTo: '2027-08-19T20:59:59.999Z',
  frozenUntil: null,
  renewalPredecessorId: null,
  renewalSuccessorId: null,
  evidence: {
    paymentEvidenceRef: 'evidence:payment-readback',
    providerInstanceEvidenceRef: 'evidence:provider-instance-readback',
    lastReadBackEvidenceRef: 'evidence:provider-instance-readback'
  },
  reconciliation: {
    state: 'CURRENT', asOf: '2026-08-20T09:59:50.000Z',
    evidenceRef: 'evidence:instance-current'
  },
  revision: 3,
  createdAt: '2026-08-20T09:00:00.000Z',
  updatedAt: '2026-08-20T09:59:50.000Z'
});

class FixedClockRuntimeContext extends SubscriptionRuntimeContextService {
  protected override now(): Date { return new Date(NOW); }
}

async function main(): Promise<void> {
  process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED = 'true';
  process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN = TOKEN;
  process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS = '3600';
  process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID = 'iSkq6G';
  process.env.SUBSCRIPTIONS_RUNTIME_HASH_PEPPER = PEPPER;

  const { computeSubscriptionClientRefHash } = await import(
    '../src/subscriptions/subscription-trusted-shadow-adapter.service'
  );
  const instance = instanceFixture();
  instance.clientRefHash = computeSubscriptionClientRefHash({
    pepper: PEPPER, tenantId: 'iSkq6G', providerClientId: instance.providerClientId
  });
  let storedInstance: StoredSubscriptionInstance | null = instance;
  let mapping = mappingFixture();
  let publication = publicationFixture();
  let publications = [publication];
  const identity = {
    verifyTrustedBearer: async () => ({
      actor: {
        tenantKey: 'iSkq6G', clientId: instance.providerClientId,
        issuer: 'issuer:prod', subject: 'subject:piter-1'
      }
    })
  } as any;
  const repository = {
    connectReadOnly: async () => undefined,
    runtimeInstanceByProviderIdentity: async () => storedInstance,
    runtimeProviderMappingById: async () => mapping,
    runtimePolicyPublicationHistoryByType: async () => publications
  } as any;
  const service = new FixedClockRuntimeContext(identity, repository);

  const result = await service.resolve('Bearer user', TOKEN, {
    clientSubscriptionId: instance.clientSubscriptionId
  });
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.policy.createGame.durationsMinutes.length, 1);
  assert.equal(result.policy.joinGame.maxDurationMinutes, 120);
  assert.deepEqual(result.policy.lifecycle, {
    allowBookingsAfterExpiry: false,
    activationMode: 'FIRST_USE_OR_FIXED_DATE',
    activationWindowDays: 0,
    fixedActivationAt: '2026-09-30T21:00:00.000Z',
    fixedActivationTimeZone: 'Europe/Moscow',
    validityDays: 365
  });
  assert.equal(result.instance.subscriptionInstanceId, instance.subscriptionInstanceId);
  assert.equal(result.evidence.mappingRevision, 2);
  assert.doesNotMatch(JSON.stringify(result), /provider_client|clientRefHash|phone|paymentEvidence/);

  const newPublication = publicationFixture();
  newPublication.publicationId = 'publication:piter-friendship-v2';
  newPublication.policyVersion = 2;
  newPublication.effectiveAt = '2026-08-20T09:30:00.000Z';
  newPublication.publishedAt = newPublication.effectiveAt;
  newPublication.runtimeProjection = {
    ...newPublication.runtimeProjection,
    policyVersion: 2,
    effectiveAt: newPublication.effectiveAt
  };
  newPublication.policyDigest = computeSubscriptionRuntimeProjectionDigest(newPublication.runtimeProjection);
  publication = {
    ...publication,
    state: 'SUPERSEDED',
    supersededAt: newPublication.publishedAt,
    supersededBy: newPublication.publicationId
  };
  publications = [publication, newPublication];
  const oldPurchaseResult = await service.resolve('Bearer user', TOKEN, {
    clientSubscriptionId: instance.clientSubscriptionId
  });
  assert.equal(oldPurchaseResult.evidence.publicationId, publication.publicationId);
  const newPurchaseInstance = {
    ...instance,
    purchasedAt: newPublication.effectiveAt,
    policyVersion: newPublication.policyVersion,
    policyDigest: newPublication.policyDigest
  };
  storedInstance = newPurchaseInstance;
  const newPurchaseResult = await service.resolve('Bearer user', TOKEN, {
    clientSubscriptionId: instance.clientSubscriptionId
  });
  assert.equal(newPurchaseResult.evidence.publicationId, newPublication.publicationId);
  publications = [
    { ...publication, state: 'PUBLISHED', supersededAt: null, supersededBy: null },
    newPublication
  ];
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  publications = [{ ...publication, supersededBy: 'publication:broken-chain' }, newPublication];
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  publications = [publication, newPublication];
  storedInstance = { ...instance, purchasedAt: newPublication.effectiveAt };
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  storedInstance = { ...instance, purchasedAt: '2026-08-20T08:59:59.999Z' };
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  const duplicateStartPublication = { ...newPublication };
  duplicateStartPublication.publicationId = 'publication:piter-friendship-v3';
  duplicateStartPublication.policyVersion = 3;
  duplicateStartPublication.runtimeProjection = {
    ...duplicateStartPublication.runtimeProjection,
    policyVersion: 3
  };
  duplicateStartPublication.policyDigest = computeSubscriptionRuntimeProjectionDigest(
    duplicateStartPublication.runtimeProjection
  );
  publications = [publication, newPublication, duplicateStartPublication];
  storedInstance = newPurchaseInstance;
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  publications = [{ ...publication, effectiveAt: 'not-a-date' }];
  storedInstance = instance;
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  storedInstance = instance;
  publications = [publication];

  publication = {
    ...publicationFixture(),
    schemaVersion: 3,
    runtimeCompatibility: {
      adapterId: 'LK_REGIONAL_BOOKING_GATEWAY',
      contractVersion: 1,
      capabilityDigest: `sha256:${HASH}`
    },
    idempotency: {
      actorId: 'admin:subscriptions',
      key: 'publish-piter-schema3',
      requestHash: HASH,
      correlationId: 'corr:publish-piter-schema3'
    }
  };
  publications = [publication];
  const schemaThreeResult = await service.resolve('Bearer user', TOKEN, {
    clientSubscriptionId: instance.clientSubscriptionId
  });
  assert.equal(schemaThreeResult.policyDigest, instance.policyDigest);
  publication = publicationFixture();

  const stationSetPublication = publicationFixture();
  stationSetPublication.runtimeProjection.stationAccessRules[0].selector = {
    kind: 'STATION_LIST',
    stationIds: [instance.homeStationId, 'station:hub-second']
  };
  stationSetPublication.policyDigest = computeSubscriptionRuntimeProjectionDigest(
    stationSetPublication.runtimeProjection
  );
  publication = stationSetPublication;
  publications = [publication];
  storedInstance = { ...instance, policyDigest: stationSetPublication.policyDigest };
  mapping = {
    ...mappingFixture(),
    providerScope: deriveSubscriptionProviderScope(
      stationSetPublication.runtimeProjection.stationAccessRules,
      instance.tenantId
    )
  };
  const stationSetResult = await service.resolve('Bearer user', TOKEN, {
    clientSubscriptionId: instance.clientSubscriptionId
  });
  assert.equal(stationSetResult.policyDigest, stationSetPublication.policyDigest);
  mapping = {
    ...mapping,
    providerScope: { kind: 'STATION_SET', scopeId: `station-set:${'b'.repeat(64)}` }
  };
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  storedInstance = instance;
  mapping = mappingFixture();
  publication = publicationFixture();
  publications = [publication];
  publication = publicationFixture();
  publication = {
    ...publication,
    state: 'SUPERSEDED',
    supersededAt: newPublication.publishedAt,
    supersededBy: newPublication.publicationId
  };
  publications = [publication, newPublication];
  const supersededResult = await service.resolve('Bearer user', TOKEN, {
    clientSubscriptionId: instance.clientSubscriptionId
  });
  assert.equal(supersededResult.instance.policyVersion, instance.policyVersion);
  assert.equal(supersededResult.policyDigest, instance.policyDigest);
  publication = publicationFixture();

  await assert.rejects(
    service.resolve('Bearer user', 'wrong-token', { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ForbiddenException
  );
  storedInstance = null;
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof NotFoundException
  );
  storedInstance = instance;
  mapping = { ...mapping, state: 'DISABLED' };
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );
  mapping = mappingFixture();
  publication = { ...publication, state: 'DISABLED_FOR_NEW_OPERATIONS' };
  publications = [publication];
  await assert.rejects(
    service.resolve('Bearer user', TOKEN, { clientSubscriptionId: instance.clientSubscriptionId }),
    (error) => error instanceof ServiceUnavailableException
  );

  const candidate = buildResidencyPolicyCandidate({effectiveAt:instance.purchasedAt,
    gameEventTypeIds:['viva:direction:4588:type:1613'],groupTrainingEventTypeIds:['viva:direction:6307:type:2349']});
  const projection = compileSubscriptionRuntimeProjection({...candidate,subscriptionTypeId:instance.subscriptionTypeId,version:1,modelVersion:3,status:'PUBLISHED'} as any);
  publication={...publicationFixture(),schemaVersion:3,idempotency:{actorId:'admin:fixture',key:'fixture-residency-publication',requestHash:HASH,correlationId:'corr:residency-fixture'},runtimeCompatibility:RESIDENCY_BOOKING_COMPATIBILITY,
    runtimeProjection:projection,policyDigest:computeSubscriptionRuntimeProjectionDigest(projection)};
  publications=[publication];
  storedInstance={...instance,providerProductId:RESIDENCY_PRODUCT_ID,policyDigest:publication.policyDigest,activeTo:'2026-09-19T09:00:00.000Z'};
  mapping={...mappingFixture(),providerProductId:RESIDENCY_PRODUCT_ID,providerScope:{kind:'TENANT',scopeId:instance.tenantId}};
  const dto={clientSubscriptionId:instance.clientSubscriptionId};
  await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto),ServiceUnavailableException);
  process.env.SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED='true';
  const resident=await service.resolveResidency('Bearer user',TOKEN,dto);
  assert.equal(resident.providerProductId,RESIDENCY_PRODUCT_ID);
  assert.deepEqual(resident.runtimeCompatibility,RESIDENCY_BOOKING_COMPATIBILITY);
  assert.equal(Date.parse(resident.validUntil)-Date.parse(NOW),30000);
  assert.equal(resident.context.instance.state,'ACTIVE');
  assert.equal(resident.purchasedAt,instance.purchasedAt);

  const priorSyncFlag = process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
  const projected = storedInstance;
  let observationCalls = 0;
  let conflict = false;
  const observation = async (actor: { providerClientId: string; clientRefHash: string }, projectionExists: () => Promise<boolean>) => {
    observationCalls++;
    assert.equal(actor.providerClientId, instance.providerClientId);
    assert.equal(actor.clientRefHash, instance.clientRefHash);
    return await projectionExists() ? null : resident;
  };
  const pilotReader = new FixedClockRuntimeContext(identity as any, {
    ...repository,
    runtimeInstanceExistsForSubscription: async (tenantId: string, clientSubscriptionId: string) => {
      assert.equal(tenantId, instance.tenantId);
      assert.equal(clientSubscriptionId, instance.clientSubscriptionId);
      return conflict;
    }
  } as any);
  try {
    process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'true';
    assert.deepEqual(await pilotReader.resolveResidency('Bearer user', TOKEN, dto, observation), resident);
    storedInstance = { ...projected!, clientRefHash: 'a'.repeat(64) };
    await assert.rejects(pilotReader.resolveResidency('Bearer user', TOKEN, dto, observation), NotFoundException);
    assert.equal(observationCalls, 0);
    storedInstance = null;
    await assert.rejects(pilotReader.resolve('Bearer user', TOKEN, dto), NotFoundException);
    await assert.rejects(pilotReader.resolveResidency('Bearer user', 'wrong', dto, observation), ForbiddenException);
    assert.equal(observationCalls, 0);
    assert.deepEqual(await pilotReader.resolveResidency('Bearer user', TOKEN, dto, observation), resident);
    conflict = true;
    await assert.rejects(pilotReader.resolveResidency('Bearer user', TOKEN, dto, observation), NotFoundException);
    process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'false';
    await assert.rejects(pilotReader.resolveResidency('Bearer user', TOKEN, dto, observation), NotFoundException);
    assert.equal(observationCalls, 2);
  } finally {
    storedInstance = projected;
    if (priorSyncFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
    else process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = priorSyncFlag;
  }

  // An authenticated widget token can omit clientId. Only the Residency
  // context may use the same bearer's profile before opening the read-only store.
  const profileUrl = 'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/profile';
  const widgetBearer = 'Bearer widget-fixture';
  const widgetActor = { tenantKey: instance.tenantId, phoneNorm: '70000000000' };
  let actor: typeof widgetActor & { clientId?: string } = widgetActor;
  let profile = { id: instance.providerClientId, phone: '+7' + '0'.repeat(10) };
  let profileReads = 0;
  let repositoryReads = 0;
  let verifiedReads = 0;
  let trusted = true;
  const originalGet = https.get;
  const widget = new FixedClockRuntimeContext({
    verifyTrustedBearer: async (authorization: string) => {
      verifiedReads++;
      assert.equal(authorization, widgetBearer);
      if (!trusted) throw new UnauthorizedException();
      return { actor };
    }
  } as any, {
    ...repository,
    connectReadOnly: async () => { repositoryReads++; },
    runtimeInstanceByProviderIdentity: async (key: Record<string, string>) => {
      assert.equal(key.tenantId, instance.tenantId);
      assert.equal(key.providerClientId, instance.providerClientId);
      return key.clientSubscriptionId === instance.clientSubscriptionId ? storedInstance : null;
    }
  } as any);
  try {
    https.get = ((url: string, options: https.RequestOptions, receive: (r: Readable) => void) => {
      profileReads++;
      assert.equal(url, profileUrl);
      assert.deepEqual(options.headers, { Authorization: widgetBearer, Accept: 'application/json' });
      const response = Readable.from([Buffer.from(JSON.stringify(profile))]);
      process.nextTick(() => receive(Object.assign(response, { statusCode: 200, complete: true })));
      return new EventEmitter();
    }) as unknown as typeof https.get;
    await assert.rejects(widget.resolveResidency(widgetBearer, 'wrong-token', dto), ForbiddenException);
    assert.equal(verifiedReads, 0);
    await assert.rejects(widget.resolve(widgetBearer, TOKEN, dto), UnauthorizedException);
    actor = { ...widgetActor, clientId: 'bad id' };
    await assert.rejects(widget.resolveResidency(widgetBearer, TOKEN, dto), UnauthorizedException);
    actor = { ...widgetActor, tenantKey: 'foreign-tenant' };
    await assert.rejects(widget.resolveResidency(widgetBearer, TOKEN, dto), ForbiddenException);
    actor = widgetActor;
    trusted = false;
    await assert.rejects(widget.resolveResidency(widgetBearer, TOKEN, dto), UnauthorizedException);
    trusted = true;
    assert.deepEqual([profileReads, repositoryReads], [0, 0]);

    assert.deepEqual(await widget.resolveResidency(widgetBearer, TOKEN, dto), resident);
    assert.deepEqual([profileReads, repositoryReads], [1, 1]);
    await assert.rejects(widget.resolveResidency(widgetBearer, TOKEN, {
      clientSubscriptionId: 'client_subscription:foreign'
    }), NotFoundException);
    assert.deepEqual([profileReads, repositoryReads], [2, 2]);

    profile = { ...profile, phone: '70000000001' };
    await assert.rejects(widget.resolveResidency(widgetBearer, TOKEN, dto), UnauthorizedException);
    assert.deepEqual([profileReads, repositoryReads], [3, 2]);
    actor = { ...widgetActor, clientId: instance.providerClientId };
    assert.deepEqual(await widget.resolveResidency(widgetBearer, TOKEN, dto), resident);
    assert.deepEqual([profileReads, repositoryReads], [3, 3]);
  } finally {
    https.get = originalGet;
  }

  storedInstance={...storedInstance!,activeFrom:'2026-08-20T09:00:01.000Z'};
  await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto),ForbiddenException);
  storedInstance={...storedInstance!,activeFrom:instance.activeFrom,activeTo:'2026-08-21T09:00:00.000Z'};
  await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto),ForbiddenException);
  storedInstance={...storedInstance!,activeTo:'2026-09-19T09:00:00.000Z',reconciliation:{...storedInstance!.reconciliation,asOf:'2026-08-20T09:59:01.000Z'}};
  mapping={...mapping,verifiedAt:'2026-08-20T09:59:01.000Z'};
  process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS='60';
  assert.equal((await service.resolveResidency('Bearer user',TOKEN,dto)).validUntil,'2026-08-20T10:00:01.000Z');
  process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS='3600';
  storedInstance={...storedInstance!,reconciliation:instance.reconciliation};
  mapping={...mapping,verifiedAt:'2026-08-20T09:59:50.000Z'};

  assert.equal(Object.prototype.hasOwnProperty.call(await service.resolve('Bearer user',TOKEN,dto),'providerProductId'),false);
  for(const state of ['FROZEN','EXPIRED','PENDING_ACTIVATION'] as const) {
    storedInstance={...storedInstance!,state};
    await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto));
  }
  storedInstance={...storedInstance!,state:'ACTIVE',activeTo:NOW};
  await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto),ForbiddenException);
  storedInstance={...storedInstance!,activeTo:'2026-09-19T09:00:00.000Z'};
  mapping={...mapping,verifiedAt:'2026-08-19T00:00:00.000Z'};
  await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto),ServiceUnavailableException);
  mapping={...mapping,verifiedAt:'2026-08-20T09:59:50.000Z'};
  storedInstance={...storedInstance,reconciliation:{...storedInstance.reconciliation,asOf:'2026-08-19T00:00:00.000Z'}};
  await assert.rejects(service.resolveResidency('Bearer user',TOKEN,dto),ServiceUnavailableException);

  console.log('subscriptions runtime context tests passed');
}

main().finally(() => {
  for (const name of ENV_NAMES) {
    const value = originals.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}).then(runProviderIdentityTests).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
