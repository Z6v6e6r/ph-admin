import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable,
  NotFoundException, Optional, ServiceUnavailableException, UnauthorizedException
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';

import { AuthPersistenceService } from '../auth/auth-persistence.service';
import { AuthService } from '../auth/auth.service';
import { gameSalesAccess } from '../common/rbac/game-sales-access';
import { requirePilotActor, type PilotActorDirectory } from '../common/rbac/game-sales-identity';
import type { RequestWithUser } from '../common/rbac/request-user.interface';
import { isUuid, isVersion } from '../legal-entities/seller-profile';
import { PilotFinanceService } from '../pilot-finance/finance-service';
import { CatalogOwner, catalogProjection } from './catalog-adapter';
import { FinanceOwner, financeAdapter } from './finance-adapter';
import { type BoundRoster, rosterAccess, rosterOperation, rosterRequest } from './roster-adapter';
import { readTestTopUpCard, type TopUpReviewOwner } from './topup-review';
import { SellerOwner, sellerOperation } from './seller-adapter';
import { localWorkplaceServices, PilotWorkplace, WORKPLACE_SERVICES, WorkplaceServices,
  workplaceAccess, workplaceOperation } from './workplace';

export const PILOT_BACKEND = Symbol('PILOT_BACKEND');
interface Station {
  tenantId: string;
  stationId: string;
  cupStationKey: string;
  environment: 'test' | 'production';
  revision: number;
  contractVersion: 1;
}

// No fallback to admin proxy credentials or a second data source. One binding
// represents one pre-approved station. Keep its identity stable until revoked.
export interface PilotBinding extends Station {
  readonly enabled: true;
  readonly origin: string;
  readonly stationName: string;
  readonly actorDirectory: PilotActorDirectory;
  open(input: { cupActorId: string; actorId: string; identityRevision: number;
    correlationId: string; signal: AbortSignal }): Promise<PilotSession>;
}
export interface PilotSession extends Station {
  cupActorId: string;
  actorId: string;
  identityRevision: number;
  grants: readonly string[];
  sellerPublisher: boolean;
  current(): boolean;
  finance?: FinanceOwner;
  catalog?: CatalogOwner;
  seller?: SellerOwner;
  workplace?: PilotWorkplace;
  roster?: BoundRoster;
  topUpReview?: TopUpReviewOwner;
}
export interface PilotBackend {
  current(): Readonly<PilotBinding> | undefined;
}

const noAccess = () => new ForbiddenException('GAME_SALES_FORBIDDEN');
const unavailable = () => new ServiceUnavailableException('GAME_SALES_UNAVAILABLE');
type Feature = 'finance' | 'catalog' | 'seller' | 'desk' | 'reports' | 'roster';
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
function implemented(value: unknown, methods: string[]) {
  return !!value && methods.every(method => typeof (value as Record<string, unknown>)[method] === 'function');
}

@Injectable()
export class PilotAdminService {
  constructor(
    private readonly auth: AuthService,
    private readonly persistence: AuthPersistenceService,
    @Optional() @Inject(PILOT_BACKEND) private readonly backend?: PilotBackend,
    @Optional() @Inject(WORKPLACE_SERVICES) private readonly modules: WorkplaceServices = localWorkplaceServices()
  ) {}

  private binding() {
    const route = this.backend?.current();
    if (route?.enabled !== true || route.contractVersion !== 1 || !isVersion(route.revision) ||
        !isUuid(route.tenantId) || !isUuid(route.stationId) || !route.cupStationKey?.trim() ||
        !route.stationName?.trim() || !['production', 'test'].includes(route.environment) ||
        !route.origin.startsWith('https://') || new URL(route.origin).origin !== route.origin) {
      throw new NotFoundException();
    }
    return route;
  }

  private async open(request: Request, cupActorId: string, route: Readonly<PilotBinding>,
    correlationId: string, signal: AbortSignal) {
    if (!this.auth.isEnabled() || !this.persistence.isEnabled()) throw noAccess();
    // resolveCustomerStaff explicitly reloads an active persisted staff record
    // and current role definitions with legacy header fallback disabled.
    const staff = await this.auth.resolveCustomerStaff(request);
    if (!staff || !cupActorId || staff.id !== cupActorId || staff.authSource !== 'token' ||
        staff.storedRightsConfirmed === false) throw new UnauthorizedException();
    const roles = await this.persistence.loadRoles();
    if (!roles.length || !this.persistence.isEnabled() || signal.aborted) throw noAccess();
    const directory = route.actorDirectory;
    const { actorId, identityRevision, expiresAt } = requirePilotActor(directory, route, cupActorId);
    const session = await route.open({ cupActorId, actorId, identityRevision, correlationId, signal });
    const review = session.topUpReview;
    const granted = JSON.stringify([session.grants, session.sellerPublisher]);
    const check = () => {
      if (signal.aborted || session.topUpReview !== review || this.backend?.current() !== route || route.enabled !== true ||
          route.contractVersion !== 1 || route.actorDirectory !== directory || !this.auth.isEnabled() ||
          !this.persistence.isEnabled() || session.current() !== true || session.contractVersion !== 1 ||
          session.cupActorId !== cupActorId || session.identityRevision !== identityRevision ||
          JSON.stringify([session.grants, session.sellerPublisher]) !== granted ||
          session.revision !== route.revision || session.actorId !== actorId || session.tenantId !== route.tenantId ||
          session.environment !== route.environment || session.stationId !== route.stationId ||
          session.cupStationKey !== route.cupStationKey) throw noAccess();
      const current = requirePilotActor(directory, route, cupActorId);
      if (current.actorId !== actorId || current.identityRevision !== identityRevision ||
          current.expiresAt !== expiresAt) throw noAccess();
    };
    check();
    // Staff permissions and station caps still come from CUP. All downstream
    // command, audit and separation checks compare canonical LK2 identities.
    const access = gameSalesAccess({ ...staff, id: actorId, storedRightsConfirmed: true }, roles, session);
    const finance = access.finance && implemented(session.finance, ['lookup', 'audit', 'deliverOnce']) &&
      implemented(session.finance?.desk, ['shift', 'refunds', 'refund', 'decide', 'recordEvidence', 'verify']);
    const catalog = access.catalog && implemented(session.catalog, ['read', 'publish']);
    const seller = access.seller && implemented(session.seller, ['selected', 'deliverInOrder', 'isAcknowledged', 'publishGameSaleSellerProfile']) &&
      implemented(session.seller?.journal, ['read', 'append']) && implemented(session.seller?.routes, ['isApproved']);
    const workplace = workplaceAccess(session.workplace, access.financeUser, this.modules);
    const roster = rosterAccess(session.roster, access.financeUser, route);
    // A dedicated read-only test shift. Do not silently drop finance evidence
    // or change invitation/recovery behavior on a mixed or incomplete binding.
    if (review !== undefined && (!review || route.environment !== 'test' || review.environment !== 'test' ||
        review.tenantId !== route.tenantId || review.stationId !== route.stationId || review.actorId !== actorId ||
        !access.finance || !roster?.rosterList || roster.rosterInvite || review.roster !== session.roster ||
        !implemented(review, ['current', 'read']))) throw noAccess();
    if (!finance && !catalog && !seller && !workplace.desk && !workplace.reports && !roster) throw noAccess();
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
    const context = createHash('sha256').update(JSON.stringify([route.tenantId, route.stationId,
      route.cupStationKey, route.environment, route.revision, cupActorId, actorId, identityRevision, day,
      ...(workplace.desk || workplace.reports ? [workplace] : []), ...(roster ? [roster] : []),
      ...(review ? ['top-up-review'] : [])])).digest('hex');
    const manifest = { version: 1, stationId: route.stationId, stationName: route.stationName,
      day, timeZone: 'Europe/Moscow', context, finance, catalog, seller, ...workplace, ...roster };
    return { manifest, session, access, check, review };
  }

  // UI bootstrap never exposes backend ports, grants or route identifiers.
  async preview(request: Request, actorId: string) {
    if (!this.backend) return undefined;
    try {
      const route = this.binding();
      return await this.bounded(async signal =>
        (await this.open(request, actorId, route, randomUUID(), signal)).manifest);
    } catch {
      return undefined;
    }
  }

  async handle(request: RequestWithUser, feature: string, correlationId: string, command?: { body: unknown }) {
    try {
      const route = this.binding();
      if (request.authSource !== 'token' || request.user?.authSource !== 'token' ||
          request.user.storedRightsConfirmed === false) throw noAccess();
      if (request.get('X-Game-Sales-Version') !== '1' || Object.keys(request.query || {}).length ||
          !['finance', 'catalog', 'seller', 'desk', 'reports', 'roster'].includes(feature)) throw new BadRequestException();
      const origin = request.get('Origin');
      if ((command || origin !== undefined) && origin !== route.origin) throw noAccess();
      const key = request.get('Idempotency-Key') ?? '';
      if (command && (!keyPattern.test(key) || !request.is('application/json'))) throw new BadRequestException();
      const actorId = request.user.id;
      return await this.bounded(async signal => {
        const { session, access, manifest, check, review } = await this.open(request, actorId, route, correlationId, signal);
        if (!manifest[feature as Feature] || request.get('X-Game-Sales-Context') !== manifest.context) throw noAccess();
        const { tenantId, stationId, cupStationKey, environment } = route;
        const { user, financeUser } = access;
        const execute = async () => {
          if (feature === 'roster') {
            if (!command) throw new BadRequestException();
            const owner = session.roster;
            if (!owner || environment !== 'test') throw noAccess();
            const active = () => {
              check();
              const allow = rosterAccess(owner, financeUser, route);
              if (session.roster !== owner || !allow || allow.rosterInvite !== manifest.rosterInvite ||
                  allow.rosterList !== manifest.rosterList || allow.rosterNames !== manifest.rosterNames ||
                  allow.rosterRecovery !== manifest.rosterRecovery ||
                  allow.rosterReservation !== manifest.rosterReservation) throw noAccess();
            };
            if (review) {
              const input = rosterRequest(command.body);
              if (input.op === 'card') {
                if (review.roster !== owner) throw noAccess();
                return readTestTopUpCard(review, { tenantId, stationId, day: input.day, user: financeUser },
                  input.gameId, active);
              }
            }
            return rosterOperation(owner, { tenantId, stationId, user: financeUser }, command.body, key,
              correlationId, manifest.rosterInvite === true, active);
          }
          if (feature === 'desk' || feature === 'reports') {
            if (!command || !session.workplace) throw new BadRequestException();
            return workplaceOperation(this.modules, session.workplace, feature, command.body, key, correlationId,
              { tenantId, stationId, user: financeUser }, manifest.finance ? session.finance : undefined, check);
          }
          if (feature === 'finance' && session.finance) {
            const financeCheck = () => {
              check();
              if (session.workplace && session.workplace.current({
                tenantId, stationId, day: manifest.day, actorId: session.actorId, feature: 'finance'
              }) !== true) throw noAccess();
            };
            financeCheck();
            const service = new PilotFinanceService(financeAdapter(session.finance, financeCheck));
            const scope = { tenantId, stationId, day: manifest.day, user: financeUser };
            const result = command ? await service.submit(scope, command.body, key, correlationId) : await service.list(scope);
            financeCheck();
            return result;
          }
          if (feature === 'seller' && session.seller) {
            return sellerOperation(session.seller, { tenantId, stationId, environment, user }, check, correlationId,
              command && { key, body: command.body });
          }
          if (feature === 'catalog' && session.catalog) {
            const operator = { tenantId, user, scheduleWriteStationIds: [stationId] };
            if (command) {
              const result = await session.catalog.publish(operator, cupStationKey, command.body, key, check);
              if (result.stationId !== stationId || !isUuid(result.courtId) || !isVersion(result.version)) throw unavailable();
              return { stationId, courtId: result.courtId, version: result.version, publishedAt: result.publishedAt };
            }
            const view = await session.catalog.read(operator, cupStationKey);
            if (view.stationId !== stationId || view.timeZone !== manifest.timeZone) throw noAccess();
            return catalogProjection(view);
          }
          throw noAccess();
        };
        const result = await execute();
        check();
        return result;
      });
    } catch (error) {
      // Never proxy provider bodies, logs, contact values or raw upstream errors.
      const status = error instanceof HttpException ? error.getStatus() : 503;
      if (status === 400) throw new BadRequestException('GAME_SALES_INVALID');
      if (status === 401) throw new UnauthorizedException('GAME_SALES_SESSION');
      if (status === 403) throw noAccess();
      if (status === 404) throw new NotFoundException('GAME_SALES_DISABLED');
      if (status === 409) throw new ConflictException('GAME_SALES_RECHECK');
      throw unavailable();
    }
  }

  private async bounded<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([run(controller.signal), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, 8000);
      })]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
