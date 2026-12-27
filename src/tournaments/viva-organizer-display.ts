import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header,
  Headers, HttpCode, Injectable, NotFoundException, Param, Post, ServiceUnavailableException
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { hasAdminPermission } from '../common/rbac/permissions';
import { RequestUser } from '../common/rbac/request-user.interface';
import { CurrentAdminSession } from '../common/rbac/roles.decorator';
import { VivaTournamentSnapshotService } from '../integrations/viva/viva-tournament-snapshot.service';
import { digest, object, publicTournamentId, uuid } from './tournament-local-operation.contract';
import { TournamentsPersistenceService } from './tournaments-persistence.service';
import { TournamentsService } from './tournaments.service';

export const DISPLAY_SCHEMA = 'viva-organizer-display-v1';
export type DisplayProjection = {
  schema: typeof DISPLAY_SCHEMA;
  date: string;
  items: Array<{id: string; startsAt: string; displayName: string}>;
};
type Target = {
  feedId: string; exerciseId: string; studioId: string; startsAt: string; endsAt: string;
};
type Receipt = {
  operationId: string; actorId: string; action: 'SET' | 'REVOKE'; requestHash: string;
  revision: number; at: Date;
};
export type DisplayDocument = {
  _id: string; target: Target; revision: number; displayName: string | null; receipts: Receipt[];
};

const identifier = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(v);
const iso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(v)
  && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : '';
const validDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && iso(v + 'T00:00:00Z').slice(0, 10) === v;
const moscowDay = (at: string) => new Date(Date.parse(at) + 10800000).toISOString().slice(0, 10);
const validName = (v: unknown): v is string => typeof v === 'string' && v.length <= 120
  && v === v.normalize('NFC') && !/\p{Default_Ignorable_Code_Point}/u.test(v)
  && /^\p{L}[\p{L}\p{M}]*(?:[ '’\-]\p{L}[\p{L}\p{M}]*)*$/u.test(v);
const binding = (t: Target) => digest(DISPLAY_SCHEMA, [t.feedId, t.exerciseId, t.studioId, t.startsAt, t.endsAt]);
function recordId(feedId: string) {
  // Same server-controlled organization as the Viva snapshot. Never accept a client tenant.
  const tenant = (process.env.LK_IDENTITY_EXPECTED_TENANT_KEY ?? 'iSkq6G').trim();
  if (!identifier(tenant)) throw new ServiceUnavailableException();
  return digest(DISPLAY_SCHEMA, [tenant, 'VIVA', feedId]);
}

function confirmedName(row: DisplayDocument) {
  const receipt = Array.isArray(row.receipts) && row.receipts[row.receipts.length - 1];
  return !!receipt && receipt.action === 'SET' && uuid(receipt.operationId)
    && typeof receipt.actorId === 'string' && receipt.actorId.length > 0
    && Number.isSafeInteger(row.revision) && row.revision >= 1 && row.revision <= 511
    && receipt.revision === row.revision && validName(row.displayName)
    && receipt.requestHash === digest(DISPLAY_SCHEMA, [row._id, receipt.actorId, receipt.operationId,
      'SET', row.revision - 1, row.target.startsAt, binding(row.target), row.displayName]);
}

function admin(user?: RequestUser): RequestUser {
  if (!user || user.authSource !== 'token' || user.storedRightsConfirmed === false
    || !user.id || user.id.length > 200 || !hasAdminPermission(user.permissions, 'tournaments:write')) {
    throw new ForbiddenException();
  }
  return user;
}

function eligible(row: Record<string, unknown>, date: string) {
  const start = iso(row.startsAt), end = iso(row.endsAt);
  return start && end && moscowDay(start) === date && end > start && Date.parse(start) > Date.now()
    && (row.isPublic === undefined || row.isPublic === true) && !row.archived
    && (row.rawStatus ?? row.status) === 'REGISTRATION' && row.status === 'REGISTRATION'
    && typeof row.name === 'string' && row.name.trim().length > 0
    && typeof row.maxPlayers === 'number' && Number.isSafeInteger(row.maxPlayers) && row.maxPlayers > 0;
}

// A linked custom tournament can change publication and registration. Reject ambiguous mappings,
// including booking overrides. Never substitute a custom record when the source disappeared.
function validLinks(row: Record<string, unknown>) {
  const details = object(row.details) ? row.details : {};
  const ids = [row.sourceTournamentId, row.exerciseId];
  for (const snapshot of [row.sourceTournamentSnapshot, details.sourceTournamentSnapshot]) {
    if (snapshot == null) continue;
    if (!object(snapshot)) return false;
    ids.push(snapshot.id, snapshot.exerciseId, snapshot.studioId);
  }
  for (const key of ['booking', 'joinFlow']) {
    const flow = details[key];
    if (flow === undefined) continue;
    if (!object(flow) || (flow.viva !== undefined && !object(flow.viva))) return false;
    ids.push(flow.vivaExerciseId, flow.exerciseId, flow.viva?.exerciseId);
  }
  return ids.every(v => v == null || identifier(v));
}

function linksMatch(source: Target, customs: Record<string, unknown>[], date: string) {
  let matches = 0;
  for (const row of customs) {
    const details = object(row.details) ? row.details : {};
    const extra = ['booking', 'joinFlow'].flatMap(key => {
      const flow = details[key];
      return [flow?.exerciseId, flow?.vivaExerciseId, flow?.viva?.exerciseId];
    }).filter(v => v != null);
    const snapshots = [row.sourceTournamentSnapshot, details.sourceTournamentSnapshot].filter(object);
    const aliases = snapshots.flatMap(s => [s.id, s.exerciseId]);
    if (![row.id, row.sourceTournamentId, row.exerciseId, ...extra, ...aliases]
      .some(id => id === source.feedId || id === source.exerciseId)) continue;
    if (++matches > 1 || row.sourceTournamentId !== source.feedId || !eligible(row, date)
      || iso(row.startsAt) !== source.startsAt || iso(row.endsAt) !== source.endsAt
      || (row.studioId != null && row.studioId !== source.studioId)
      || (row.exerciseId != null && row.exerciseId !== source.exerciseId)
      || snapshots.some(s => (s.id != null && s.id !== source.feedId)
        || (s.exerciseId != null && s.exerciseId !== source.exerciseId)
        || (s.studioId != null && s.studioId !== source.studioId))
      || extra.some(id => id !== source.exerciseId)) return false;
  }
  return true;
}

@Injectable()
export class VivaOrganizerDisplay {
  constructor(
    private readonly persistence: TournamentsPersistenceService,
    private readonly tournaments: TournamentsService,
    private readonly snapshots: VivaTournamentSnapshotService
  ) {}

  private async targets(date: string, publicRead = false): Promise<{ targets: Map<string, Target>; deadline: number }> {
    const observation = await this.snapshots.readOwnerPreparationSnapshot(true);
    if (!observation) throw new ServiceUnavailableException();
    const { document: doc, freshnessIntervalMs } = observation;
    const updated = object(doc.dateLastSuccessfulAt) && iso(doc.dateLastSuccessfulAt[date]);
    const now = Date.now();
    // A scheduled date may not have been refreshed recently. This is a normal empty
    // projection, not a transport failure that should disable other dates in the adapter.
    if (publicRead && (!updated || now - Date.parse(updated) >= freshnessIntervalMs)) {
      return { targets: new Map(), deadline: now };
    }
    if (!updated || !iso(doc.generatedAt) || !iso(doc.lastSuccessfulAt)
      || updated > iso(doc.generatedAt) || Date.parse(iso(doc.generatedAt)) > now
      || iso(doc.lastSuccessfulAt) > iso(doc.generatedAt) || !validDay(doc.windowFrom) || !validDay(doc.windowTo)
      || date < doc.windowFrom || date > doc.windowTo || !Number.isFinite(freshnessIntervalMs)
      || freshnessIntervalMs < 1000 || freshnessIntervalMs > 300000
      || now - Date.parse(updated) > freshnessIntervalMs || !Array.isArray(doc.tournaments)
      || doc.tournaments.length !== doc.tournamentsCount || doc.tournaments.length > 10000) {
      throw new ServiceUnavailableException();
    }
    const ids = new Set<string>(), exercises = new Set<string>();
    const candidates: Target[] = [];
    for (const row of doc.tournaments) {
      if (!object(row) || row.source !== 'VIVA' || !identifier(row.id) || ids.has(row.id)
        || (row.exerciseId != null && (!identifier(row.exerciseId) || exercises.has(row.exerciseId)))) {
        throw new ServiceUnavailableException();
      }
      ids.add(row.id);
      if (row.exerciseId) exercises.add(row.exerciseId);
      // The date refresh evicts by the raw date prefix. Started and cross-date rows
      // can survive from a previous snapshot even though the day is marked fresh.
      if (eligible(row, date) && row.startsAt.slice(0, 10) === date && identifier(row.exerciseId) && identifier(row.studioId)
        && Number.isSafeInteger(row.participantsCount) && row.participantsCount >= 0) {
        candidates.push({ feedId: row.id, exerciseId: row.exerciseId, startsAt: iso(row.startsAt), endsAt: iso(row.endsAt),
          studioId: row.studioId });
      }
    }
    const deadline = Date.parse(updated) + freshnessIntervalMs;
    if (!candidates.length) return { targets: new Map(), deadline };
    if (candidates.length > 500) throw new ServiceUnavailableException();
    const keys = [...new Set(candidates.flatMap(t => [t.feedId, t.exerciseId]))];
    const customs = await this.persistence.readOrganizerDisplayLinks(keys);
    if (customs.length > 500 || customs.some(row => !object(row) || !identifier(row.id) || !validLinks(row)
      || !object(row.ownerPreparationMappingTypes)
      || Object.keys(row.ownerPreparationMappingTypes).sort().join(',') !== 'booking,bookingViva,details,joinFlow,joinFlowViva'
      || Object.entries(row.ownerPreparationMappingTypes).some(([k, t]) =>
        !(t === 'object' || t === 'missing' || (t === 'null' && k === 'details'))))) {
      throw new ServiceUnavailableException();
    }
    // Use the two bounded primary reads above. The ordinary listing can fall back to
    // missing custom records and its persistence path may create indexes on first use.
    const targets = new Map<string, Target>();
    for (const t of candidates) {
      if (linksMatch(t, customs, date)) targets.set(t.feedId, t);
    }
    if (Date.now() >= deadline) throw new ServiceUnavailableException();
    return { targets, deadline };
  }

  async project(date: string): Promise<DisplayProjection> {
    if (!validDay(date)) throw new BadRequestException();
    const projection: DisplayProjection = { schema: DISPLAY_SCHEMA, date, items: [] };
    const { targets, deadline } = await this.targets(date, true);
    if (!targets.size) return projection;
    const collection = await this.persistence.organizerDisplayCollection();
    const docs = await collection.find({ _id: { $in: Array.from(targets.keys(), recordId) } },
      { projection: { target: 1, displayName: 1, revision: 1, receipts: { $slice: -1 } }, maxTimeMS: 1500 }).limit(500).toArray();
    if (Date.now() >= deadline) throw new ServiceUnavailableException();
    for (const row of docs) {
      const t = targets.get(row.target?.feedId);
      if (t && Date.parse(t.startsAt) > Date.now() && row._id === recordId(t.feedId) && binding(t) === binding(row.target) && confirmedName(row)) {
        projection.items.push({ id: publicTournamentId(t.feedId), startsAt: t.startsAt, displayName: row.displayName! });
      }
    }
    return projection;
  }

  private async context(feedId: string, user?: RequestUser) {
    const actor = admin(user);
    if (!identifier(feedId)) throw new BadRequestException();
    const collection = await this.persistence.organizerDisplayCollection();
    const _id = recordId(feedId);
    const doc = await collection.findOne({ _id }, { maxTimeMS: 1500 });
    if (doc) {
      if (!doc.target || doc.target.feedId !== feedId || !identifier(doc.target.studioId)
        || !identifier(doc.target.exerciseId) || !iso(doc.target.startsAt) || !iso(doc.target.endsAt)
        || !Array.isArray(doc.receipts) || !Number.isSafeInteger(doc.revision)
        || doc.receipts.length !== doc.revision || doc.revision < 1
        || !(doc.displayName === null || confirmedName(doc))) throw new ServiceUnavailableException();
      this.tournaments.assertOrganizerTargetAccess({ studioId: doc.target.studioId }, actor);
    }
    return { actor, _id, doc, collection };
  }

  private async resolve(feedId: string, startsAt: string, actor: RequestUser) {
    if (!iso(startsAt) || startsAt !== iso(startsAt)) throw new BadRequestException();
    const target = (await this.targets(moscowDay(startsAt))).targets.get(feedId);
    if (!target || target.startsAt !== startsAt || Date.parse(target.startsAt) <= Date.now()) throw new NotFoundException();
    this.tournaments.assertOrganizerTargetAccess({ studioId: target.studioId }, actor);
    return target;
  }

  async read(id: string, startsAt: string, user?: RequestUser) {
    const { actor, doc } = await this.context(id, user);
    let current: Target | undefined;
    try {
      current = await this.resolve(id, startsAt, actor);
    } catch (error) {
      if (!doc?.displayName || error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      // The original station can still withdraw its own publication on loss of the source.
    }
    const canSet = !!current && (!doc || binding(doc.target) === binding(current)) && (doc?.revision ?? 0) < 511;
    if (!canSet && !doc?.displayName) throw new NotFoundException();
    return { revision: doc?.revision ?? 0, displayName: doc?.displayName ?? null,
      target: binding(doc?.target ?? current!), canSet };
  }

  async status(id: string, operationId: string, user?: RequestUser) {
    if (!uuid(operationId)) throw new BadRequestException();
    const { doc, actor } = await this.context(id, user);
    const receipt = doc?.receipts.find(r => r.operationId === operationId && r.actorId === actor.id);
    return receipt ? { operationId, status: 'CONFIRMED', action: receipt.action, revision: receipt.revision }
      : { operationId, status: 'UNKNOWN' };
  }

  async command(id: string, body: unknown, key: string | undefined, user?: RequestUser) {
    const { actor, collection, doc, _id } = await this.context(id, user).catch(error => {
      if (error instanceof ForbiddenException || error instanceof NotFoundException
        || error instanceof BadRequestException) throw error;
      throw new ConflictException({ code: 'DISPLAY_PREVIEW_UNAVAILABLE' });
    });
    if (!object(body) || Object.keys(body).sort().join(',') !==
      'action,confirmed,displayName,expectedRevision,operationId,startsAt,target'
      || body.confirmed !== true || !uuid(body.operationId) || key !== body.operationId
      || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0
      || typeof body.target !== 'string' || !/^[a-f0-9]{64}$/.test(body.target)
      || !iso(body.startsAt) || iso(body.startsAt) !== body.startsAt
      || !(body.action === 'SET' ? validName(body.displayName) : body.action === 'REVOKE' && body.displayName === null)) {
      throw new BadRequestException();
    }
    const { action, operationId, expectedRevision, startsAt, displayName } = body;
    const requestHash = digest(DISPLAY_SCHEMA, [_id, actor.id, operationId, action, expectedRevision, startsAt, body.target, displayName]);
    const prior = doc?.receipts.find(r => r.operationId === operationId);
    if (prior) {
      if (prior.actorId !== actor.id || prior.requestHash !== requestHash) throw new ConflictException();
      return { operationId, status: 'CONFIRMED', action, revision: prior.revision };
    }
    if ((doc?.revision ?? 0) !== expectedRevision || expectedRevision >= 512
      || (action === 'SET' && expectedRevision >= 511) || (action === 'REVOKE' && !doc?.displayName)
      || (doc && body.target !== binding(doc.target))) throw new ConflictException();
    let target: Target;
    try {
      target = action === 'SET' ? await this.resolve(id, startsAt, actor) : doc!.target;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) throw error;
      // The write has not been attempted. A fresh preview is required.
      throw new ConflictException({ code: 'DISPLAY_PREVIEW_EXPIRED' });
    }
    if (body.target !== binding(target)) throw new ConflictException();
    const revision = expectedRevision + 1;
    const receipt: Receipt = { action, actorId: actor.id, operationId, revision, requestHash, at: new Date() };
    // A single atomic document contains the current publication and its private receipts.
    // No retry on an indeterminate outcome. The caller must read the original operation.
    const checkRace = async () => {
      const current = await this.context(id, actor).catch(() => { throw new ServiceUnavailableException(); });
      const winner = current.doc?.receipts.find(r => r.operationId === operationId);
      if (!winner || winner.actorId !== actor.id || winner.requestHash !== requestHash) throw new ConflictException();
      return { operationId, status: 'CONFIRMED', action, revision: winner.revision };
    };
    if (!doc) {
      try {
        await collection.insertOne({ _id, target, revision, displayName, receipts: [receipt] });
      } catch (error) {
        if (object(error) && error.code === 11000) return checkRace();
        throw new ServiceUnavailableException();
      }
    } else {
      const result = await collection.updateOne(
        { _id, revision: expectedRevision, 'receipts.operationId': { $ne: operationId } },
        { $set: { displayName, revision }, $push: { receipts: receipt } }
      ).catch(() => { throw new ServiceUnavailableException(); });
      if (result.modifiedCount !== 1) return checkRace();
    }
    return { operationId, status: 'CONFIRMED', action, revision };
  }
}

@Controller('tournaments/viva/:id/organizer-display')
@Permissions('tournaments:write')
export class VivaOrganizerDisplayController {
  constructor(private readonly service: VivaOrganizerDisplay) {}

  @Get('state/:startsAt') @CurrentAdminSession() @Header('Cache-Control', 'no-store')
  read(@Param('id') id: string, @Param('startsAt') startsAt: string, @CurrentUser() user?: RequestUser) {
    return this.service.read(id, startsAt, user);
  }

  @Get('operations/:op') @CurrentAdminSession() @Header('Cache-Control', 'no-store')
  status(@Param('id') id: string, @Param('op') op: string, @CurrentUser() user?: RequestUser) {
    return this.service.status(id, op, user);
  }

  @Post('operations') @CurrentAdminSession() @HttpCode(200) @Header('Cache-Control', 'no-store')
  @SkipAdminMutationAudit()
  command(@Param('id') id: string, @Body() input: unknown,
    @Headers('idempotency-key') key: string | undefined, @CurrentUser() user?: RequestUser) {
    return this.service.command(id, input, key, user);
  }
}
