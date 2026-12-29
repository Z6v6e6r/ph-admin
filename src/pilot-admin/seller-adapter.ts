import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isUuid, isVersion, matchesScope, readSellerProfile, SellerProfile, SellerPublicationContext } from '../legal-entities/seller-profile';
import { SellerPublication, SellerPublicationJournal, SellerPublicationService, SellerRouteVerifier } from '../legal-entities/seller-publication.service';

interface Observation {
  commandId: string;
  version: number;
  observedAt: string;
}

function assertObservation(value: Observation) {
  const at = value?.observedAt;
  const day = typeof at === 'string' ? at.slice(0, 10) : '';
  if (!isUuid(value?.commandId) || !isVersion(value.version) ||
      typeof at !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(at) ||
      !Number.isFinite(Date.parse(at)) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day) throw new ServiceUnavailableException();
}

export interface SellerOwner {
  journal: SellerPublicationJournal;
  routes: SellerRouteVerifier;
  // A prepared, approved revision is selected on the server. No merchant,
  // route, credential, policy or environment input is accepted from a browser.
  selected(): Promise<unknown>;
  // The trusted delivery queue must serialize revisions per tenant, retain the
  // original key after timeout and block new sales on a missing acknowledgement.
  deliverInOrder(receipt: { revision: number; commandId: string }, send: (entry: SellerPublication) => Promise<Observation>):
    Promise<{ revision: number; commandId: string; observation: Observation }>;
  // The LK2 observation ID is not the CUP command ID. Confirm their durable
  // association with the exact tenant, station, version and state, also on replay.
  isAcknowledged(receipt: { revision: number; commandId: string }, profile: SellerProfile, observation: Observation): Promise<boolean>;
  publishGameSaleSellerProfile(profile: SellerProfile, key: string, correlationId: string): Promise<Observation>;
}

export async function sellerOperation(owner: SellerOwner, context: SellerPublicationContext,
  check: () => void, correlationId: string, command?: { body: unknown; key: string }) {
  const service = new SellerPublicationService({
    read: tenantId => owner.journal.read(tenantId),
    append(tenantId, revision, entry) {
      // Route verification may have outlived the request or the station grant.
      check();
      return owner.journal.append(tenantId, revision, entry);
    }
  }, owner.routes);
  const profile = readSellerProfile(await owner.selected());
  if (!matchesScope(context, profile)) throw new ConflictException();
  const review = createHash('sha256').update(JSON.stringify([context.user.id, profile])).digest('hex');
  if (!command) {
    return { review, expectedRevision: await service.currentRevision(context),
      profileVersion: profile.sellerProfileVersion, serviceVersion: profile.serviceVersion,
      effectiveFrom: profile.validFrom, effectiveUntil: profile.validUntil,
      environment: profile.environment, state: profile.state };
  }
  const body = command.body as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
      !Object.prototype.hasOwnProperty.call(body, 'review') || !Object.prototype.hasOwnProperty.call(body, 'expectedRevision') ||
      (body.expectedRevision !== 0 && !isVersion(body.expectedRevision))) throw new BadRequestException();
  if (body.review !== review) throw new ConflictException();
  check();
  const accepted = await service.publish(context, { profile, expectedRevision: body.expectedRevision,
    idempotencyKey: command.key, correlationId });
  check();
  const receipt = await owner.deliverInOrder(accepted, async entry => {
    check();
    const snapshot = readSellerProfile(entry.profile);
    if (entry.commandId !== accepted.commandId || entry.revision !== accepted.revision ||
        entry.actorId !== context.user.id || !isUuid(entry.commandId) || !isUuid(entry.correlationId) ||
        JSON.stringify(snapshot) !== JSON.stringify(profile)) throw new ServiceUnavailableException();
    const observation = await owner.publishGameSaleSellerProfile(snapshot, entry.commandId, entry.correlationId);
    assertObservation(observation);
    return observation;
  });
  if (receipt?.commandId !== accepted.commandId || receipt.revision !== accepted.revision) {
    throw new ServiceUnavailableException();
  }
  assertObservation(receipt.observation);
  check();
  if (await owner.isAcknowledged(accepted, profile, receipt.observation) !== true) {
    throw new ServiceUnavailableException();
  }
  return { revision: accepted.revision, acknowledged: true };
}
