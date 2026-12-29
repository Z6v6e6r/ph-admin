import {
  BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  isUuid, isVersion, matchesScope, readSellerProfile, requirePublisher, SellerProfile, SellerPublicationContext
} from './seller-profile';

export interface SellerPublicationCommand {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly profile: unknown;
}

// This single append is also the audit and the pending delivery to LK2.
// C06 sends only profile + commandId as transport key + correlationId, in revision order.
export interface SellerPublication {
  readonly revision: number;
  readonly commandId: string;
  readonly occurredAt: string;
  readonly actorId: string;
  readonly correlationId: string;
  readonly replayDigest: string;
  readonly profile: SellerProfile;
}

export interface SellerPublicationJournal {
  // A consistent tenant snapshot in ascending contiguous revision order, without pagination gaps.
  read(tenantId: string): Promise<readonly SellerPublication[]>;
  // Atomically append only at the expected tenant revision. A concurrent winner returns false.
  append(tenantId: string, expectedRevision: number, entry: SellerPublication): Promise<boolean>;
}

export interface SellerRouteVerifier {
  // Trusted server-side registry. Verify both opaque routes, station, seller, environment,
  // fiscal policy and a single issuer for this exact profile. Never use a caller-supplied flag.
  isApproved(profile: SellerProfile): Promise<boolean>;
}

const requestId = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const conflict = () => new ConflictException('SALE_VERSION_CONFLICT');
const inactive = () => new ConflictException('SALE_PROFILE_INACTIVE');
const unavailable = () => new ServiceUnavailableException('SELLER_PUBLICATION_UNAVAILABLE');

function sameVersion(a: SellerProfile, b: SellerProfile): boolean {
  return a.sellerProfileId === b.sellerProfileId && a.sellerProfileVersion === b.sellerProfileVersion;
}

function applyChange(active: SellerProfile[], next: SellerProfile): SellerProfile[] {
  if (next.state === 'revoked') {
    const original = active.find(p => sameVersion(p, next));
    if (!original || JSON.stringify({ ...original, state: 'revoked' }) !== JSON.stringify(next)) {
      throw conflict();
    }
    return active.filter(p => p !== original);
  }
  const overlap = active.some(p =>
    p.stationId === next.stationId && p.environment === next.environment && p.channel === next.channel &&
    p.serviceId === next.serviceId && p.serviceVersion === next.serviceVersion &&
    Date.parse(p.validFrom) < Date.parse(next.validUntil) &&
    Date.parse(next.validFrom) < Date.parse(p.validUntil)
  );
  if (overlap) throw conflict();
  return [...active, next];
}

function assertVersion(history: readonly SellerProfile[], next: SellerProfile): void {
  if (next.state === 'revoked') return;
  const previous = history.filter(p => p.sellerProfileId === next.sellerProfileId);
  if (previous.some(p =>
    p.sellerProfileVersion >= next.sellerProfileVersion || p.stationId !== next.stationId ||
    p.environment !== next.environment || p.sellerId !== next.sellerId || p.sellerKind !== next.sellerKind
  )) throw conflict();
}

function receipt(record: SellerPublication) {
  // Local acceptance only. Acknowledgement from LK2 is a separate delivery result.
  return { commandId: record.commandId, revision: record.revision, occurredAt: record.occurredAt };
}

/** Internal CUP service, intentionally not registered as an HTTP entry point. */
export class SellerPublicationService {
  constructor(
    private readonly journal: SellerPublicationJournal,
    private readonly routes: SellerRouteVerifier
  ) {}

  // Available even when no profile is currently active or a prior one was revoked.
  async currentRevision(context: SellerPublicationContext): Promise<number> {
    requirePublisher(context);
    return (await this.snapshot(context.tenantId)).records.length;
  }

  async publish(context: SellerPublicationContext, command: SellerPublicationCommand) {
    const { id: actorId } = requirePublisher(context);
    if (!command || Object.keys(command).some(key =>
      !['expectedRevision', 'idempotencyKey', 'correlationId', 'profile'].includes(key))) {
      throw new BadRequestException('SELLER_PUBLICATION_COMMAND_INVALID');
    }
    const { expectedRevision, idempotencyKey, correlationId } = command;
    if ((expectedRevision !== 0 && !isVersion(expectedRevision)) ||
        typeof idempotencyKey !== 'string' || !requestId.test(idempotencyKey) ||
        typeof correlationId !== 'string' || !requestId.test(correlationId)) {
      throw new BadRequestException('SELLER_PUBLICATION_COMMAND_INVALID');
    }
    const profile = readSellerProfile(command.profile);
    if (!matchesScope(context, profile)) throw new ForbiddenException('SELLER_PROFILE_FORBIDDEN');
    const tenantId = context.tenantId;
    const replayDigest = createHash('sha256')
      .update(JSON.stringify([tenantId, actorId, idempotencyKey])).digest('hex');
    const snapshot = await this.snapshot(tenantId);
    const replay = (records: readonly SellerPublication[]) => {
      const prior = records.find(r => r.replayDigest === replayDigest);
      if (!prior) return;
      if (prior.revision !== expectedRevision + 1 ||
          JSON.stringify(readSellerProfile(prior.profile)) !== JSON.stringify(profile)) {
        throw new ConflictException('IDEMPOTENCY_KEY_REUSED');
      }
      return receipt(prior);
    };
    const accepted = replay(snapshot.records);
    if (accepted) return accepted;
    if (expectedRevision !== snapshot.records.length) throw conflict();
    assertVersion(snapshot.history, profile);
    applyChange(snapshot.active, profile);
    // Revocation must remain possible when a route has already been disabled.
    if (profile.state === 'published') await this.assertApproved(profile);
    const entry: SellerPublication = Object.freeze({
      revision: expectedRevision + 1, commandId: randomUUID(), occurredAt: new Date().toISOString(),
      actorId, correlationId, replayDigest, profile
    });
    try {
      if (await this.journal.append(tenantId, expectedRevision, entry)) return receipt(entry);
    } catch {
      // The write may have succeeded. The caller must retry the exact command and key.
      throw unavailable();
    }
    const winner = replay((await this.snapshot(tenantId)).records);
    if (winner) return winner;
    throw conflict();
  }

  // This is a CUP preview, not authority to charge. LK2 must check its acknowledged state.
  async forNewSale(context: SellerPublicationContext, serviceId: string, serviceVersion: number, at: Date) {
    requirePublisher(context);
    if (!isUuid(serviceId) || !isVersion(serviceVersion) || !(at instanceof Date) || !Number.isFinite(at.getTime())) {
      throw new BadRequestException('SELLER_SELECTION_INVALID');
    }
    const instant = at.getTime();
    const snapshot = await this.snapshot(context.tenantId);
    const matches = snapshot.active.filter(p => matchesScope(context, p) && p.serviceId === serviceId &&
      p.serviceVersion === serviceVersion && Date.parse(p.validFrom) <= instant && instant < Date.parse(p.validUntil));
    if (matches.length !== 1) throw inactive();
    await this.assertApproved(matches[0]);
    return { revision: snapshot.records.length, profile: matches[0] };
  }

  // Use only the reference pinned on an existing order. Never substitute the latest route.
  async historical(context: SellerPublicationContext, sellerProfileId: string, version: number) {
    requirePublisher(context);
    const { history } = await this.snapshot(context.tenantId);
    const profile = history.find(p => matchesScope(context, p) && p.state === 'published' &&
      p.sellerProfileId === sellerProfileId && p.sellerProfileVersion === version);
    if (!profile) throw new NotFoundException('SELLER_SNAPSHOT_NOT_FOUND');
    return profile;
  }

  private async assertApproved(profile: SellerProfile) {
    let approved: boolean;
    try {
      approved = await this.routes.isApproved(profile);
    } catch {
      throw unavailable();
    }
    if (approved !== true) throw inactive();
  }

  private async snapshot(tenantId: string) {
    try {
      const records = await this.journal.read(tenantId);
      const history: SellerProfile[] = [];
      let active: SellerProfile[] = [];
      for (const record of records) {
        const profile = readSellerProfile(record.profile);
        if (record.revision !== history.length + 1 || profile.tenantId !== tenantId) throw unavailable();
        assertVersion(history, profile);
        active = applyChange(active, profile);
        history.push(profile);
      }
      return { records, history, active };
    } catch {
      throw unavailable();
    }
  }
}
