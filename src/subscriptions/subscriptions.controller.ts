import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Optional,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
  UseFilters
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Response } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { CreatePolicyVersionDto } from './dto/create-policy-version.dto';
import { CreateReleaseProgramDto } from './dto/create-release-program.dto';
import { CreateSubscriptionTypeDto } from './dto/create-subscription-type.dto';
import { SubscriptionProviderMappingPreviewDto } from './dto/subscription-provider-mapping-preview.dto';
import { SubscriptionShadowQuoteAdapterDto } from './dto/subscription-shadow-quote-adapter.dto';
import { ResidencyActivationReadbackDto, ResidencyWorkerActivationDto, SubscriptionRuntimeContextDto } from './dto/subscription-runtime-context.dto';
import {
  ConfirmSubscriptionEntitlementDto,
  PreflightSubscriptionEntitlementDto,
  ReadbackSubscriptionEntitlementDto,
  ReleaseSubscriptionEntitlementDto,
  ReserveSubscriptionEntitlementDto
} from './dto/subscription-entitlement-lifecycle.dto';
import { SubscriptionSaleReadinessDto } from './dto/subscription-sale-readiness.dto';
import { ConfirmSubscriptionSaleBindingDto } from './dto/confirm-subscription-sale-binding.dto';
import {
  SubscriptionSaleReadinessResult,
  SubscriptionSaleReadinessService
} from './subscription-sale-readiness.service';
import {
  SubscriptionSaleBindingResult,
  SubscriptionSaleBindingService
} from './subscription-sale-binding.service';
import { SubscriptionShadowQuoteJournalService } from './subscription-shadow-quote-journal.service';
import { ActivateSubscriptionTestOfferDto } from './dto/activate-subscription-test-offer.dto';
import { ActivateSubscriptionFirstUseDto } from './dto/activate-subscription-first-use.dto';
import { CreateSubscriptionTestReservationDto } from './dto/create-subscription-test-reservation.dto';
import { FakeConfirmSubscriptionTestPurchaseDto } from './dto/fake-confirm-subscription-test-purchase.dto';
import { SubscriptionUsageTestQuoteDto } from './dto/subscription-usage-test-quote.dto';
import { SubscriptionUsageResolvedQuoteDto } from './dto/subscription-usage-resolved-quote.dto';
import { SubscriptionImpactPreviewDto } from './dto/subscription-impact-preview.dto';
import {
  PublishSubscriptionPolicyDto,
  SubscriptionPolicyPublicationPreviewDto
} from './dto/subscription-policy-publication.dto';
import { SubscriptionsService } from './subscriptions.service';
import { SubscriptionProviderMappingPreviewService } from './subscription-provider-mapping-preview.service';
import { SubscriptionPublicationService } from './subscription-publication.service';
import { SubscriptionTrustedShadowAdapterService } from './subscription-trusted-shadow-adapter.service';
import {
  SubscriptionEntitlementLifecycleService,
  SubscriptionEntitlementReadbackResult,
  SubscriptionEntitlementPreflightResult,
  SubscriptionEntitlementReserveResult,
  SubscriptionEntitlementTransitionResult
} from './subscription-entitlement-lifecycle.service';
import {
  SubscriptionActivationResult,
  SubscriptionActivationService
} from './subscription-activation.service';
import {
  SubscriptionRuntimeContextResult,
  SubscriptionRuntimeContextService
} from './subscription-runtime-context.service';
import {
  SubscriptionPolicyRegistryResult,
  SubscriptionPolicyRegistryService
} from './subscription-policy-registry.service';
import { SubscriptionsTestRuntimeService } from './subscriptions-test-runtime.service';
import { SubscriptionsExceptionFilter } from './subscriptions-exception.filter';
import { ResidencyProviderSyncService } from './residency-provider-sync.service';
import { ResidencyQuoteContextService } from './residency-quote-context.service';
import {
  ReleaseProgram,
  ReleaseProgramPage,
  SubscriptionPolicyImpactPreview,
  SubscriptionPolicyPublicationPreview,
  SubscriptionPolicyPublicationResult,
  SubscriptionProviderMappingPreview,
  SubscriptionShadowQuoteResult,
  SubscriptionPolicyVersion,
  SubscriptionTestActivationResult,
  SubscriptionTestInventorySnapshot,
  SubscriptionTestOfferView,
  SubscriptionTestPurchaseView,
  SubscriptionTestReservationResult,
  SubscriptionUsageTestQuoteResult,
  SubscriptionUsageResolvedQuoteResult,
  SubscriptionUsageTestScenarioView,
  SubscriptionType,
  SubscriptionTypePage
} from './subscriptions.types';

@Controller('v1/admin')
@Roles(...STAFF_ROLES)
@UseFilters(SubscriptionsExceptionFilter)
export class SubscriptionsController {
  constructor(
    private readonly service: SubscriptionsService,
    private readonly testRuntime: SubscriptionsTestRuntimeService,
    private readonly providerMappingPreview: SubscriptionProviderMappingPreviewService,
    private readonly publication: SubscriptionPublicationService
  ) {}

  @Get('subscription-types')
  @Permissions('subscriptions:read')
  listTypes(
    @Query('stationId') stationId: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionTypePage> {
    return this.service.listTypes(stationId, cursor, user);
  }

  @Post('subscription-types')
  @Permissions('subscriptions:catalog:write')
  async createType(
    @Body() dto: CreateSubscriptionTypeDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @CurrentUser() user: RequestUser | undefined,
    @Res({ passthrough: true }) response: Response
  ): Promise<SubscriptionType> {
    const result = await this.service.createType(dto, { idempotencyKey, correlationId }, user);
    this.applyCommandHeaders(response, result.correlationId, result.replayed);
    return result.item;
  }

  @Post('subscription-types/:subscriptionTypeId/policy-versions')
  @Permissions('subscriptions:catalog:write')
  async createPolicyVersion(
    @Param('subscriptionTypeId') subscriptionTypeId: string,
    @Body() dto: CreatePolicyVersionDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @CurrentUser() user: RequestUser | undefined,
    @Res({ passthrough: true }) response: Response
  ): Promise<SubscriptionPolicyVersion> {
    const result = await this.service.createPolicyVersion(
      subscriptionTypeId,
      dto,
      { idempotencyKey, correlationId },
      user
    );
    this.applyCommandHeaders(response, result.correlationId, result.replayed);
    return result.item;
  }

  @Get('subscription-types/:subscriptionTypeId/policy-versions')
  @Permissions('subscriptions:read')
  listPolicyVersions(
    @Param('subscriptionTypeId') subscriptionTypeId: string,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionPolicyVersion[]> {
    return this.service.listPolicyVersions(subscriptionTypeId, user);
  }

  @Post('subscription-types/:subscriptionTypeId/policy-versions/:version/provider-mapping-preview')
  @Permissions('subscriptions:catalog:write')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  previewProviderMapping(
    @Param('subscriptionTypeId') subscriptionTypeId: string,
    @Param('version') version: string,
    @Body() dto: SubscriptionProviderMappingPreviewDto,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionProviderMappingPreview> {
    return this.providerMappingPreview.preview(subscriptionTypeId, version, dto, user);
  }

  @Post('subscription-types/:subscriptionTypeId/policy-versions/:version/publication-preview')
  @Permissions('subscriptions:publication:write')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  previewPublication(
    @Param('subscriptionTypeId') subscriptionTypeId: string,
    @Param('version') version: string,
    @Body() dto: SubscriptionPolicyPublicationPreviewDto,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionPolicyPublicationPreview> {
    return this.publication.preview(subscriptionTypeId, version, dto, user);
  }

  @Post('subscription-types/:subscriptionTypeId/policy-versions/:version/publish')
  @Permissions('subscriptions:publication:write')
  @Header('Cache-Control', 'no-store')
  async publishPolicy(
    @Param('subscriptionTypeId') subscriptionTypeId: string,
    @Param('version') version: string,
    @Body() dto: PublishSubscriptionPolicyDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @CurrentUser() user: RequestUser | undefined,
    @Res({ passthrough: true }) response: Response
  ): Promise<SubscriptionPolicyPublicationResult> {
    const result = await this.publication.publish(
      subscriptionTypeId,
      version,
      dto,
      { idempotencyKey, correlationId },
      user
    );
    this.applyCommandHeaders(response, result.correlationId, result.replayed);
    return result.item;
  }

  @Post('subscription-types/:subscriptionTypeId/policy-versions/:version/impact-preview')
  @Permissions('subscriptions:read')
  impactPreview(
    @Param('subscriptionTypeId') subscriptionTypeId: string,
    @Param('version') version: string,
    @Body() _dto: SubscriptionImpactPreviewDto,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionPolicyImpactPreview> {
    return this.testRuntime.impactPreview(
      subscriptionTypeId,
      Number(version),
      _dto.releaseProgramId,
      user
    );
  }

  @Get('subscription-release-programs')
  @Permissions('subscriptions:read')
  listReleasePrograms(
    @Query('stationId') stationId: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<ReleaseProgramPage> {
    return this.service.listReleasePrograms(stationId, cursor, user);
  }

  @Post('subscription-release-programs')
  @Permissions('subscriptions:release:write')
  async createReleaseProgram(
    @Body() dto: CreateReleaseProgramDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @CurrentUser() user: RequestUser | undefined,
    @Res({ passthrough: true }) response: Response
  ): Promise<ReleaseProgram> {
    const result = await this.service.createReleaseProgram(
      dto,
      { idempotencyKey, correlationId },
      user
    );
    this.applyCommandHeaders(response, result.correlationId, result.replayed);
    return result.item;
  }

  @Post('subscription-release-programs/:releaseProgramId/test-activate')
  @Permissions('subscriptions:release:write')
  @Header('Cache-Control', 'no-store')
  async activateTestOffer(
    @Param('releaseProgramId') releaseProgramId: string,
    @Body() dto: ActivateSubscriptionTestOfferDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @CurrentUser() user: RequestUser | undefined,
    @Res({ passthrough: true }) response: Response
  ): Promise<SubscriptionTestActivationResult> {
    const result = await this.testRuntime.activateTestOffer(
      releaseProgramId,
      dto,
      { idempotencyKey, correlationId },
      user
    );
    this.applyCommandHeaders(response, result.correlationId, result.replayed);
    return result;
  }

  @Get('subscription-test-offers/:offerId/inventory')
  @Permissions('subscriptions:read')
  testOfferInventory(
    @Param('offerId') offerId: string,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionTestInventorySnapshot> {
    return this.testRuntime.adminInventory(offerId, user);
  }

  @Get('subscription-release-programs/:releaseProgramId/test-inventory')
  @Permissions('subscriptions:read')
  testInventoryByReleaseProgram(
    @Param('releaseProgramId') releaseProgramId: string,
    @CurrentUser() user?: RequestUser
  ): Promise<SubscriptionTestInventorySnapshot> {
    return this.testRuntime.adminInventoryByReleaseProgram(releaseProgramId, user);
  }

  private applyCommandHeaders(response: Response, correlationId: string, replayed: boolean): void {
    response.setHeader('X-Correlation-Id', correlationId);
    if (replayed) response.setHeader('Idempotency-Replayed', 'true');
  }
}

@Controller('internal/subscriptions')
@Roles()
@UseFilters(SubscriptionsExceptionFilter)
export class SubscriptionTrustedShadowController {
  constructor(
    private readonly adapter: SubscriptionTrustedShadowAdapterService,
    private readonly entitlements: SubscriptionEntitlementLifecycleService,
    private readonly runtimeContext: SubscriptionRuntimeContextService,
    private readonly policyRegistry: SubscriptionPolicyRegistryService,
    private readonly activation: SubscriptionActivationService,
    private readonly saleReadinessService: SubscriptionSaleReadinessService,
    private readonly saleBindingService: SubscriptionSaleBindingService,
    private readonly quoteJournal: SubscriptionShadowQuoteJournalService,
    @Optional() private readonly residencySync?: ResidencyProviderSyncService,
    @Optional() private readonly residencyQuote?: ResidencyQuoteContextService
  ) {}

  @Post('shadow-quote')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async quote(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() dto: SubscriptionShadowQuoteAdapterDto
  ): Promise<SubscriptionShadowQuoteResult> {
    const result = await this.adapter.quote(authorization, integrationToken, dto);
    await this.quoteJournal.journalLk1Quote({
      result,
      action: dto.action,
      targetId: dto.target.targetId,
      correlationId: correlationId ?? null
    });
    return result;
  }

  @Post('entitlements/preflight')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  preflightEntitlement(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-correlation-id') _correlationId: string | undefined,
    @Body() dto: PreflightSubscriptionEntitlementDto
  ): Promise<SubscriptionEntitlementPreflightResult> {
    return this.entitlements.preflight(authorization, integrationToken, dto);
  }

  @Post('entitlements/readback')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  readbackEntitlement(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-correlation-id') _correlationId: string | undefined,
    @Body() dto: ReadbackSubscriptionEntitlementDto
  ): Promise<SubscriptionEntitlementReadbackResult> {
    return this.entitlements.readback(authorization, integrationToken, dto);
  }

  @Post('entitlements/reserve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  reserveEntitlement(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() dto: ReserveSubscriptionEntitlementDto
  ): Promise<SubscriptionEntitlementReserveResult> {
    return this.entitlements.reserve(authorization, integrationToken, dto, {
      idempotencyKey,
      correlationId
    });
  }

  @Post('entitlements/confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  confirmEntitlement(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-subscription-owner-evidence') ownerEvidence: string | undefined,
    @Body() dto: ConfirmSubscriptionEntitlementDto
  ): Promise<SubscriptionEntitlementTransitionResult> {
    return this.entitlements.confirm(authorization, integrationToken, dto, ownerEvidence);
  }

  @Post('entitlements/release')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  releaseEntitlement(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-subscription-owner-evidence') ownerEvidence: string | undefined,
    @Body() dto: ReleaseSubscriptionEntitlementDto
  ): Promise<SubscriptionEntitlementTransitionResult> {
    return this.entitlements.release(authorization, integrationToken, dto, ownerEvidence);
  }

  @Post('runtime-context')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  context(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: SubscriptionRuntimeContextDto
  ): Promise<SubscriptionRuntimeContextResult> {
    return this.runtimeContext.resolve(authorization, integrationToken, dto);
  }

  @Post('residency-booking-context')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  residencyBookingContext(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: SubscriptionRuntimeContextDto
  ) {
    const residencySync = this.residencySync;
    return this.runtimeContext.resolveResidency(authorization, integrationToken, dto,
      residencySync ? (actor, projectionExists) =>
        residencySync.readPilotObservation(actor, dto.clientSubscriptionId, projectionExists) : undefined);
  }

  @Post('residency-activation-readback')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  residencyActivationReadback(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: ResidencyActivationReadbackDto
  ) {
    if (!this.residencySync) throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_DISABLED' });
    return this.residencySync.readActivationProof(authorization, integrationToken, dto);
  }

  @Post('residency-activate-paid-order')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  activatePaidResidencyOrder(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: ResidencyActivationReadbackDto
  ) {
    if (!this.residencySync) throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_DISABLED' });
    return this.residencySync.activatePaidOrder(authorization, integrationToken, dto);
  }

  @Post('residency-worker-activate')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  activateResidencyBackground(
    @Headers('x-residency-worker-token') workerToken: string | undefined,
    @Body() dto: ResidencyWorkerActivationDto
  ) {
    if (!this.residencySync) throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_DISABLED' });
    return this.residencySync.settleBackground(workerToken, dto, false);
  }

  @Post('residency-worker-readback')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  readbackResidencyBackground(
    @Headers('x-residency-worker-token') workerToken: string | undefined,
    @Body() dto: ResidencyWorkerActivationDto
  ) {
    if (!this.residencySync) throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_DISABLED' });
    return this.residencySync.settleBackground(workerToken, dto, true);
  }

  @Post('residency-booking-refresh')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  residencyBookingRefresh(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: SubscriptionRuntimeContextDto
  ) {
    if (!this.residencySync) throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_DISABLED' });
    return this.residencySync.refresh(authorization, integrationToken, dto);
  }

  @Post('lk-test-residency-quote-context')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  residencyQuoteContext(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-residency-quote-context-token') quoteToken: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: SubscriptionRuntimeContextDto
  ) {
    if (integrationToken !== undefined) throw new ForbiddenException({ code: 'RESIDENCY_QUOTE_CONTEXT_FORBIDDEN' });
    if (!this.residencyQuote) throw new ServiceUnavailableException({ code: 'RESIDENCY_QUOTE_CONTEXT_DISABLED' });
    return this.residencyQuote.read(authorization, quoteToken, dto);
  }

  @Get('orbit-booking-policy')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  orbitBookingPolicy(@Headers('x-subscriptions-integration-token') token: string | undefined) {
    return this.runtimeContext.orbitBookingPolicy(token);
  }

  @Get('policy-registry')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  registry(
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined
  ): Promise<SubscriptionPolicyRegistryResult> {
    return this.policyRegistry.read(integrationToken);
  }

  @Post('sale-readiness')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  saleReadiness(
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() dto: SubscriptionSaleReadinessDto,
    @Res({ passthrough: true }) response: Response
  ): Promise<SubscriptionSaleReadinessResult> {
    const validCorrelationId = typeof correlationId === 'string'
      && correlationId === correlationId.trim()
      && !/\s/.test(correlationId)
      && correlationId.length >= 8
      && correlationId.length <= 128;
    response.setHeader(
      'X-Correlation-Id',
      validCorrelationId ? correlationId : `corr:${randomUUID()}`
    );
    return this.saleReadinessService.check(integrationToken, dto);
  }

  @Post('sale-bindings/confirm')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async confirmSaleBinding(
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() dto: ConfirmSubscriptionSaleBindingDto,
    @Res({ passthrough: true }) response: Response
  ): Promise<SubscriptionSaleBindingResult> {
    const result = await this.saleBindingService.confirm(
      integrationToken,
      idempotencyKey,
      correlationId,
      dto
    );
    if (result.replayed) response.setHeader('Idempotency-Replayed', 'true');
    return result;
  }

  @Post('activate-first-use')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  activateFirstUse(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() dto: ActivateSubscriptionFirstUseDto
  ): Promise<SubscriptionActivationResult> {
    return this.activation.activateFirstUse(
      authorization,
      integrationToken,
      dto,
      { correlationId }
    );
  }
}

@Controller('v1/subscription-test')
@Roles()
@UseFilters(SubscriptionsExceptionFilter)
export class SubscriptionTestController {
  constructor(private readonly testRuntime: SubscriptionsTestRuntimeService) {}

  @Get('offers/:offerId')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  offer(
    @Param('offerId') offerId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined
  ): Promise<SubscriptionTestOfferView> {
    return this.testRuntime.offerByCredentials(offerId, accessToken ?? '');
  }

  @Get('offers/:offerId/usage-scenarios')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  usageScenarios(
    @Param('offerId') offerId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined
  ): Promise<SubscriptionUsageTestScenarioView> {
    return this.testRuntime.usageScenarios(offerId, accessToken ?? '');
  }

  @Post('offers/:offerId/usage-scenarios/quote')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  quoteUsageScenario(
    @Param('offerId') offerId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined,
    @Body() dto: SubscriptionUsageTestQuoteDto
  ): Promise<SubscriptionUsageTestQuoteResult> {
    return this.testRuntime.quoteUsageScenario(offerId, accessToken ?? '', dto);
  }

  @Post('offers/:offerId/usage-scenarios/resolved-quote')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  quoteResolvedUsageScenario(
    @Param('offerId') offerId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined,
    @Body() dto: SubscriptionUsageResolvedQuoteDto
  ): Promise<SubscriptionUsageResolvedQuoteResult> {
    return this.testRuntime.quoteResolvedUsageScenario(offerId, accessToken ?? '', dto);
  }

  @Post('offers/:offerId/reservations')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  reserve(
    @Param('offerId') offerId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined,
    @Body() dto: CreateSubscriptionTestReservationDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined
  ): Promise<SubscriptionTestReservationResult> {
    return this.testRuntime.reserve(offerId, accessToken ?? '', dto, { idempotencyKey, correlationId });
  }

  @Post('purchases/:purchaseId/fake-confirm')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  fakeConfirm(
    @Param('purchaseId') purchaseId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined,
    @Body() dto: FakeConfirmSubscriptionTestPurchaseDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined
  ): Promise<SubscriptionTestPurchaseView> {
    return this.testRuntime.fakeConfirm(
      purchaseId,
      accessToken ?? '',
      dto,
      { idempotencyKey, correlationId }
    );
  }

  @Get('purchases/:purchaseId')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  purchase(
    @Param('purchaseId') purchaseId: string,
    @Headers('x-subscription-test-token') accessToken: string | undefined
  ): Promise<SubscriptionTestPurchaseView> {
    return this.testRuntime.getPurchase(purchaseId, accessToken ?? '');
  }
}
