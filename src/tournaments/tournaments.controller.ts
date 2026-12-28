import { DISPLAY_SCHEMA, DisplayProjection, VivaOrganizerDisplay } from './viva-organizer-display';
import { OrganizerEditorMode, TournamentOrganizerService } from './tournament-organizer.service';
import { TournamentCheckoutService } from './tournament-checkout.service';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  ForbiddenException,
  Header,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException
} from '@nestjs/common';
import { Request, Response } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { Role } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { AmericanoRatingSimulationResult } from './americano-rating.types';
import { AmericanoScheduleResult } from './americano-schedule.types';
import { CreateCustomTournamentFromVivaLinkDto } from './dto/create-custom-tournament-from-viva-link.dto';
import { CreateCustomTournamentFromSourceDto } from './dto/create-custom-tournament-from-source.dto';
import { GenerateTournamentScheduleDto } from './dto/generate-tournament-schedule.dto';
import { SimulateTournamentRatingDto } from './dto/simulate-tournament-rating.dto';
import { UpdateCustomTournamentDto } from './dto/update-custom-tournament.dto';
import {
  CustomTournament,
  Tournament,
  TournamentCustomEnergyCheckoutResponse,
  TournamentListSnapshotResponse,
  TournamentResultsView
} from './tournaments.types';
import { TournamentResultsExportService } from './tournament-results-export.service';
import { TournamentsVivaStatusSyncService } from './tournaments-viva-status-sync.service';
import { TournamentsService } from './tournaments.service';
import { TournamentServerBookingService } from './tournament-server-booking.service';
import type { TournamentServerBookingView } from './tournament-server-booking';
import type { TournamentLevelAdmissionReport, TournamentLevelDecision } from './tournament-level-admission';

@Controller('tournaments')
@Roles(
  Role.SUPER_ADMIN,
  Role.TOURNAMENT_MANAGER,
  Role.MANAGER,
  Role.STATION_ADMIN,
  Role.GAME_MANAGER
)
export class TournamentsController {
  constructor(
    private readonly tournamentsService: TournamentsService,
    private readonly vivaStatusSyncService: TournamentsVivaStatusSyncService,
    private readonly tournamentResultsExportService: TournamentResultsExportService,
    @Optional() private readonly serverBookingService?: TournamentServerBookingService,
    @Optional() private readonly checkoutService?: TournamentCheckoutService,
    @Optional() private readonly organizerService?: TournamentOrganizerService,
    @Optional() private readonly display?: VivaOrganizerDisplay
  ) {}

  @Get()
  @Roles()
  findAll(
    @Query('date') date?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('refresh') refresh?: string,
    @CurrentUser() user?: RequestUser,
    @Query('projection') projection?: string,
    @Res({ passthrough: true }) response?: Response,
    @Query() query?: Record<string, unknown>
  ): Promise<Tournament[] | TournamentListSnapshotResponse | DisplayProjection> {
    if (projection !== undefined) {
      response?.setHeader('Cache-Control', 'private, no-store');
      if (projection !== DISPLAY_SCHEMA || !date || from !== undefined || to !== undefined
        || refresh !== undefined || Object.keys(query ?? {}).some(key => !['projection', 'date'].includes(key))) {
        throw new BadRequestException('Invalid tournament projection');
      }
      if (!this.display) throw new ServiceUnavailableException();
      return this.display.project(date);
    }
    const options = { date, from, to, user };
    return refresh === 'if-stale'
      ? this.tournamentsService.findAllWithSnapshotRevalidation(options)
      : this.tournamentsService.findAll(options);
  }

  @Get('export/results.xlsx')
  @Permissions('tournaments:read')
  @Roles()
  async exportResults(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('station') station: string | undefined,
    @Query('direction') direction: string | undefined,
    @CurrentUser() user: RequestUser | undefined,
    @Res() response: Response
  ): Promise<void> {
    const exported = await this.tournamentResultsExportService.buildExport({
      from,
      to,
      station,
      direction,
      user
    });
    response.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${exported.fileName}"`
    );
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Export-Tournaments, X-Export-Rows, X-Export-Unique-Participants'
    );
    response.setHeader('X-Export-Tournaments', String(exported.tournamentsCount));
    response.setHeader('X-Export-Rows', String(exported.resultRowsCount));
    response.setHeader('X-Export-Unique-Participants', String(exported.uniqueParticipantsCount));
    response.send(exported.buffer);
  }

  @Post('snapshot/refresh-on-open')
  @Permissions('tournaments:read')
  @Roles()
  refreshSnapshotOnOpen(): ReturnType<TournamentsService['refreshVivaTournamentSnapshotOnAdminOpen']> {
    return this.tournamentsService.refreshVivaTournamentSnapshotOnAdminOpen();
  }

  @Post('snapshot/refresh-day')
  @Roles()
  refreshSnapshotDay(
    @Body() body: Record<string, unknown> | undefined,
    @Req() request: Request
  ): ReturnType<TournamentsService['refreshVivaTournamentSnapshotDay']> {
    return this.tournamentsService.refreshVivaTournamentSnapshotDay({
      date: body?.date,
      authorizationHeader: this.pickString(request.headers.authorization),
      tenantKeyHeader: this.pickString(request.headers['x-padlhub-tenant-key'])
    });
  }

  @Post('snapshot/admin-refresh-day')
  @Permissions('tournaments:write')
  @Roles()
  refreshSnapshotAdminDay(
    @Body() body: Record<string, unknown> | undefined,
    @CurrentUser() user?: RequestUser
  ): ReturnType<TournamentsService['refreshVivaTournamentSnapshotAdminDay']> {
    return this.tournamentsService.refreshVivaTournamentSnapshotAdminDay(body?.date, user);
  }

  @Get(':exerciseId/mechanics-roster')
  @Roles()
  @Header('Cache-Control', 'private, no-store')
  getMechanicsRoster(@Param('exerciseId') exerciseId: string, @Req() request: Request) {
    return this.readMechanicsRoster(exerciseId, request, false);
  }

  @Post(':exerciseId/mechanics-roster')
  @Roles()
  @Header('Cache-Control', 'private, no-store')
  refreshMechanicsRoster(@Param('exerciseId') exerciseId: string, @Req() request: Request) {
    return this.readMechanicsRoster(exerciseId, request, true);
  }

  private readMechanicsRoster(exerciseId: string, request: Request, refresh: boolean) {
    return this.tournamentsService.getVivaMechanicsRoster({
      exerciseId,
      refresh,
      authorizationHeader: this.pickString(request.headers.authorization),
      tenantKeyHeader: this.pickString(request.headers['x-padlhub-tenant-key'])
    });
  }

  @Post('snapshot/admin-refresh-range')
  @Permissions('tournaments:write')
  @Roles()
  refreshSnapshotAdminRange(
    @Body() body: Record<string, unknown> | undefined,
    @CurrentUser() user?: RequestUser
  ): ReturnType<TournamentsService['refreshVivaTournamentSnapshotAdminRange']> {
    return this.tournamentsService.refreshVivaTournamentSnapshotAdminRange(
      body?.from,
      body?.to,
      user
    );
  }

  @Post('backfill/pricing-snapshots')
  @Permissions('access:manage')
  backfillPricingSnapshots(): Promise<{
    windowStart: string;
    candidatesCount: number;
    readyCount: number;
    staleCount: number;
    missingCount: number;
  }> {
    return this.tournamentsService.backfillPricingSnapshots();
  }

  @Post('custom/from-source/:sourceTournamentId')
  @Permissions('tournaments:write')
  createCustomFromSource(
    @Param('sourceTournamentId') sourceTournamentId: string,
    @Body() dto: CreateCustomTournamentFromSourceDto,
    @CurrentUser() user?: RequestUser
  ): Promise<CustomTournament> {
    return this.tournamentsService.createCustomFromSource(sourceTournamentId, {
      ...dto,
      ...(user ? { actor: this.toActor(user) } : {})
    }, user);
  }

  @Post('custom/from-viva-link')
  @Permissions('tournaments:write')
  createCustomFromVivaLink(
    @Body() dto: CreateCustomTournamentFromVivaLinkDto,
    @CurrentUser() user?: RequestUser
  ): Promise<CustomTournament> {
    return this.tournamentsService.createCustomFromVivaLink(dto.vivaUrl, {
      ...dto,
      ...(user ? { actor: this.toActor(user) } : {})
    }, user);
  }

  @Get('custom/:id')
  @Permissions('tournaments:read')
  async findCustomById(
    @Param('id') id: string,
    @CurrentUser() user?: RequestUser
  ): Promise<CustomTournament & { organizerEditorMode: OrganizerEditorMode }> {
    const tournament = await this.tournamentsService.findCustomById(id, user);
    const organizerEditorMode = await this.organizerService?.editorMode(id, user) ?? 'hidden';
    return { ...tournament, organizerEditorMode };
  }

  /** Read-only: v2 level decision for everyone already on the roster (incl. Viva-synced bookings). */
  @Get('custom/:id/level-admission-report')
  @Permissions('tournaments:read')
  getLevelAdmissionReport(
    @Param('id') id: string,
    @CurrentUser() user?: RequestUser
  ): Promise<TournamentLevelAdmissionReport> {
    return this.tournamentsService.getLevelAdmissionReport(id, user);
  }

  @Patch('custom/:id')
  @Permissions('tournaments:write')
  updateCustom(
    @Param('id') id: string,
    @Body() dto: UpdateCustomTournamentDto,
    @CurrentUser() user?: RequestUser
  ): Promise<CustomTournament> {
    return this.tournamentsService.updateCustom(id, {
      ...dto,
      ...(user ? { actor: this.toActor(user) } : {})
    }, {
      rebuildPricingSnapshot: true
    }, user);
  }

  @Post('generate-schedule')
  @Permissions('tournaments:write')
  generateSchedule(
    @Body() dto: GenerateTournamentScheduleDto
  ): Promise<AmericanoScheduleResult> {
    return this.tournamentsService.generateSchedule(dto);
  }

  @Post('simulate-rating')
  @Permissions('tournaments:write')
  simulateRating(
    @Body() dto: SimulateTournamentRatingDto
  ): Promise<AmericanoRatingSimulationResult> {
    return this.tournamentsService.simulateRating(dto);
  }

  @Get(':id/results')
  @Permissions('tournaments:read')
  getResults(
    @Param('id') id: string,
    @CurrentUser() user?: RequestUser
  ): Promise<TournamentResultsView> {
    return this.tournamentsService.getResults(id, user);
  }

  @Get(':id/registration/me')
  @Roles()
  async getMyRegistration(
    @Param('id') id: string,
    @Req() request: Request,
    @CurrentUser() user?: RequestUser
  ): Promise<{
    status: 'NONE' | 'REGISTERED' | 'WAITLIST' | 'PAYMENT_PENDING';
    bookingId?: string;
    placeNumber?: number;
    waitlistNumber?: number;
    canRegister: boolean;
    canCancel: boolean;
    message: string;
    levelDecision?: TournamentLevelDecision;
  }> {
    const client = await this.resolveLkClient(request, user);
    const registration = await this.tournamentsService.getPublicRegistrationByTournamentRef(id, client.phone, client);
    if (registration.status !== 'NONE' || !registration.canRegister) return registration;
    // Existing registrations are never re-evaluated; only a new registration is gated.
    const levelDecision = await this.tournamentsService.getLevelDecisionByTournamentRef(
      id,
      this.pickString(request.headers.authorization),
      client
    );
    if (levelDecision.enforced && !levelDecision.allowed) {
      return { ...registration, canRegister: false, message: levelDecision.message, levelDecision };
    }
    return { ...registration, levelDecision };
  }

  /**
   * Server level decision for the authenticated LK player. Consumed by LK1 before checkout and by
   * server gateways (Node-RED subscription bookings) before a booking is created. Level, range and
   * tolerance are never accepted from the caller.
   */
  @Get(':id/level-decision')
  @Roles()
  getMyLevelDecision(
    @Param('id') id: string,
    @Req() request: Request
  ): Promise<TournamentLevelDecision & { tournamentId: string }> {
    return this.tournamentsService.getLevelDecisionByTournamentRef(
      id,
      this.pickString(request.headers.authorization)
    );
  }

  /**
   * Server-owned booking (TOURNAMENT_SERVER_BOOKING_MODE=enabled, level mode enforce): CUP
   * decides, books in Viva and issues the payment. Requires `Idempotency-Key`. Disabled by default.
   */
  @Post(':id/server-booking')
  @Roles()
  joinWithServerBooking(@Param('id') id: string, @Req() request: Request): Promise<TournamentServerBookingView> {
    if (!this.serverBookingService) throw new ServiceUnavailableException({ code: 'SERVER_BOOKING_DISABLED' });
    return this.serverBookingService.join(
      id,
      this.pickString(request.headers.authorization),
      this.pickString(request.headers['idempotency-key'])
    );
  }

  @Get(':id/server-booking')
  @Roles()
  getServerBookingStatus(@Param('id') id: string, @Req() request: Request): Promise<TournamentServerBookingView> {
    if (!this.serverBookingService) throw new ServiceUnavailableException({ code: 'SERVER_BOOKING_DISABLED' });
    return this.serverBookingService.status(id, this.pickString(request.headers.authorization));
  }

  @Post(':id/register')
  @Roles()
  async registerFromLkWidget(
    @Param('id') id: string,
    @Req() request: Request,
    @Body() body?: Record<string, unknown>,
    @CurrentUser() user?: RequestUser
  ): Promise<{
    status: 'NONE' | 'REGISTERED' | 'WAITLIST';
    placeNumber?: number;
    waitlistNumber?: number;
    canRegister: boolean;
    canCancel: boolean;
    message: string;
  }> {
    const client = await this.resolveLkClient(request, user, body);
    if (!client.phone) {
      return {
        status: 'NONE',
        canRegister: false,
        canCancel: false,
        message: 'Не удалось определить номер телефона для записи.'
      };
    }

    const outcome = await this.tournamentsService.registerPublicParticipantByTournamentRef(id, {
      trustedIdentity: client,
      clientId: client.clientId,
      name: client.name || client.phone,
      phone: client.phone,
      levelLabel: client.levelLabel,
      notes: this.pickString(body?.notes) ?? undefined,
      vivaAuthorizationHeader: this.pickString(request.headers.authorization) ?? undefined
    });
    return this.toLkRegistrationState(outcome);
  }

  @Delete(':id/register')
  @Roles()
  async cancelLkWidgetRegistration(
    @Param('id') id: string,
    @Req() request: Request,
    @CurrentUser() user?: RequestUser
  ): Promise<{
    status: 'NONE';
    canRegister: boolean;
    canCancel: false;
    message: string;
  }> {
    const client = await this.resolveLkClient(request, user);
    return this.tournamentsService.cancelPublicRegistrationByTournamentRef(id, client.phone, client);
  }

  @Post(':id/checkout')
  @Roles()
  checkout(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.checkout(id, this.pickString(request.headers.authorization), body,
      this.pickString(request.headers['idempotency-key']));
  }

  @Post(':id/checkout/reconcile')
  @Roles()
  checkoutStatus(@Param('id') id: string, @Req() request: Request, @Body() body?: Record<string, unknown>) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    const auth = this.pickString(request.headers.authorization);
    if (body && Object.prototype.hasOwnProperty.call(body, 'residency7291BookingId')) {
      if (body.cancelledBookingId !== undefined) throw new BadRequestException();
      return this.checkoutService.reconcileResidency7291(id, auth, body.residency7291BookingId);
    }
    return this.checkoutService.reconcile(id, auth, body?.cancelledBookingId);
  }

  @Post(':id/residency-7291/quote')
  @Header('Cache-Control', 'private, no-store')
  @Roles()
  quoteResidency7291(@Param('id') id: string, @Body('clientSubscriptionId') clientSubscriptionId: unknown, @Req() request: Request) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.quoteResidency7291(id, clientSubscriptionId, this.pickString(request.headers.authorization));
  }

  @Post(':id/residency-7291')
  @Roles()
  residency7291(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.residency7291(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']), body);
  }

  @Get('residency-fpr-exceptions')
  @Permissions('tournaments:read')
  listFprExceptions(@Query('after') after: string | undefined, @CurrentUser() user?: RequestUser) {
    if (user?.authSource !== 'token' || !user.id) throw new ForbiddenException();
    return this.tournamentsService.listFprExceptions(user, after ?? '');
  }

  @Get(':exerciseId/residency-fpr-exception')
  @Permissions('tournaments:read')
  getFprException(@Param('exerciseId') exerciseId: string, @Query('tournamentId') tournamentId: string | undefined,
    @CurrentUser() user?: RequestUser) {
    if (user?.authSource !== 'token' || !user.id) throw new ForbiddenException();
    return this.tournamentsService.readFprException(exerciseId, user, tournamentId);
  }

  @Patch(':exerciseId/residency-fpr-exception')
  @Permissions('tournaments:write')
  setFprException(@Param('exerciseId') exerciseId: string, @Body() body: Record<string, unknown>,
    @Query('tournamentId') tournamentId: string | undefined, @CurrentUser() user?: RequestUser) {
    if (user?.authSource !== 'token' || !user.id) throw new ForbiddenException();
    return this.tournamentsService.writeFprException(exerciseId, user, body, tournamentId);
  }

  @Post(':id/residency-fpr-v5/admit')
  @Roles()
  admitFprV5(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.residencyFprV5(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']),
      this.pickString(request.headers['x-fpr-compatibility-digest']), body);
  }

  @Post(':id/residency-fpr-v5/quote')
  @Header('Cache-Control', 'no-store')
  @Roles()
  quoteFprV5(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.residencyFprV5(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']),
      this.pickString(request.headers['x-fpr-compatibility-digest']), body, false, true);
  }

  @Post(':id/residency-fpr-v5/dispatch')
  @Roles()
  dispatchFprV5(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.dispatchFprV5(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']),
      this.pickString(request.headers['x-fpr-compatibility-digest']), body);
  }

  @Get(':id/residency-fpr-v5/status')
  @Header('Cache-Control', 'no-store')
  @Roles()
  reconcileFprV5(@Param('id') id: string, @Req() request: Request,
    @Query('operationId') operationId: unknown, @Query('clientSubscriptionId') clientSubscriptionId: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.reconcileFprV5(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']), { operationId, clientSubscriptionId });
  }

  @Post(':id/residency-fpr-v5/withdraw')
  @Roles()
  withdrawFprV5(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.residencyFprV5(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']), undefined, body, true);
  }

  @Post(':id/subscription-admission/abort')
  @Roles()
  abortSubscriptionAdmission(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.abortSubscription(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']), body);
  }

  @Post(':id/subscription-admission/copay')
  @Roles()
  recordSubscriptionCopay(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.completeSubscription(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']), body, true);
  }

  @Post(':id/subscription-admission/complete')
  @Roles()
  completeSubscriptionAdmission(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.completeSubscription(id, this.pickString(request.headers.authorization),
      this.pickString(request.headers['x-cup-integration-token']), body);
  }

  @Post(':id/subscription-admission')
  @Roles()
  subscriptionAdmission(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    if (!this.checkoutService) throw new ServiceUnavailableException();
    return this.checkoutService.subscriptionAdmission(id, this.pickString(request.headers.authorization), body);
  }

  @Post(':exerciseId/custom-energy-checkout')
  @Roles()
  createCustomEnergyCheckout(
    @Param('exerciseId') exerciseId: string,
    @Req() request: Request,
    @Body() body?: Record<string, unknown>
  ): Promise<TournamentCustomEnergyCheckoutResponse> {
    return this.tournamentsService.createCustomEnergyCheckout(exerciseId, {
      body: body && typeof body === 'object' && !Array.isArray(body) ? body : {},
      authorizationHeader: this.pickString(request.headers.authorization),
      authSourceHeader: this.pickString(request.headers['x-padlhub-auth-source']),
      tenantKeyHeader: this.pickString(request.headers['x-padlhub-tenant-key'])
    });
  }

  @Get('debug/viva-status-sync')
  @Permissions('tournaments:read')
  @Roles(Role.SUPER_ADMIN, Role.TOURNAMENT_MANAGER, Role.MANAGER)
  getVivaStatusSyncDiagnostics(): {
    enabled: boolean;
    intervalMs: number;
    forwardDays: number;
    runOnStartup: boolean;
    inProgress: boolean;
    lastStartedAt?: string;
    lastCompletedAt?: string;
    lastDurationMs?: number;
    lastError?: string;
    lastRunStatus?: 'SUCCESS' | 'ERROR' | 'SKIPPED';
    lastRunMessage?: string;
    lastResult?: {
      windowStart: string;
      windowEnd: string;
      candidatesCount: number;
      checkedCount: number;
      updatedCount: number;
      sourceNotFoundCount: number;
      sourceNotCanceledCount: number;
    };
    recentRuns: Array<{
      trigger: 'startup' | 'interval';
      status: 'SUCCESS' | 'ERROR' | 'SKIPPED';
      startedAt: string;
      completedAt?: string;
      durationMs?: number;
      message?: string;
      error?: string;
      result?: {
        windowStart: string;
        windowEnd: string;
        candidatesCount: number;
        checkedCount: number;
        updatedCount: number;
        sourceNotFoundCount: number;
        sourceNotCanceledCount: number;
      };
    }>;
  } {
    return this.vivaStatusSyncService.getRuntimeDiagnostics();
  }

  @Get('debug/viva-snapshot')
  @Roles(Role.SUPER_ADMIN, Role.TOURNAMENT_MANAGER, Role.MANAGER)
  getVivaTournamentSnapshotDiagnostics(): ReturnType<TournamentsService['getVivaTournamentSnapshotDiagnostics']> {
    return this.tournamentsService.getVivaTournamentSnapshotDiagnostics();
  }

  @Get('debug/viva-reference-cache')
  @Roles(Role.SUPER_ADMIN, Role.TOURNAMENT_MANAGER, Role.MANAGER)
  getVivaReferenceCacheDiagnostics(): ReturnType<TournamentsService['getVivaReferenceCacheDiagnostics']> {
    return this.tournamentsService.getVivaReferenceCacheDiagnostics();
  }

  @Get('debug/viva-governor')
  @Roles(Role.SUPER_ADMIN, Role.TOURNAMENT_MANAGER, Role.MANAGER)
  getVivaGovernorDiagnostics(): ReturnType<TournamentsService['getVivaGovernorDiagnostics']> {
    return this.tournamentsService.getVivaGovernorDiagnostics();
  }

  @Get(':id')
  @Roles()
  findById(
    @Param('id') id: string,
    @CurrentUser() user?: RequestUser
  ): Promise<Tournament> {
    return this.tournamentsService.findById(id, user);
  }

  private toActor(user: RequestUser): { id: string; login?: string; name: string } {
    return {
      id: user.id,
      ...(user.login ? { login: user.login } : {}),
      name: user.title || user.login || user.id
    };
  }

  private toLkRegistrationState(outcome: {
    ok: boolean;
    code: string;
    message: string;
    participant?: { status?: string };
  }): {
    status: 'NONE' | 'REGISTERED' | 'WAITLIST';
    code: string;
    canRegister: boolean;
    canCancel: boolean;
    message: string;
  } {
    const participantStatus = String(outcome.participant?.status ?? '').toUpperCase();
    const status =
      outcome.code === 'REGISTERED' ||
      outcome.code === 'ALREADY_REGISTERED' ||
      participantStatus === 'REGISTERED'
        ? 'REGISTERED'
        : outcome.code === 'WAITLISTED' ||
            outcome.code === 'ALREADY_WAITLISTED' ||
            participantStatus === 'WAITLIST'
          ? 'WAITLIST'
          : 'NONE';
    return {
      status,
      code: outcome.code,
      canRegister: status === 'NONE' && outcome.ok !== false,
      canCancel: status !== 'NONE',
      message: outcome.message
    };
  }

  private async resolveLkClient(
    request: Request,
    _user?: RequestUser,
    _body?: Record<string, unknown>
  ) {
    return this.tournamentsService.resolveTrustedLkRegistrationClient(
      this.pickString(request.headers.authorization)
    );
  }

  private pickString(value: unknown): string | undefined {
    if (Array.isArray(value)) {
      return this.pickString(value[0]);
    }
    const normalized = String(value ?? '').trim();
    return normalized || undefined;
  }
}
