import { MaxReceipt, isMaxConnector } from './max-outbox-store';
import { timingSafeEqual } from 'node:crypto';
import { containsMaxReceiptFields, maxOutboxMode } from '../common/release-capabilities';
import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  ForbiddenException,
  Get,
  Headers,
  Param,
  ParseEnumPipe,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  ServiceUnavailableException,
  UnauthorizedException,
  UseInterceptors
} from '@nestjs/common';
import { SupportMediaInterceptor } from './support-media.interceptor';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { Role } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { IngestSupportEventDto } from './dto/ingest-support-event.dto';
import { ConfirmMaxStationContactDto } from './dto/confirm-max-station-contact.dto';
import { ReplySupportDialogDto } from './dto/reply-support-dialog.dto';
import { vivaCallbackBinding } from './support-viva-callback';
import { SupportService } from './support.service';
import {
  SupportConnectorRoute,
  SupportConnectorSummary,
  SupportDailyAnalytics,
  SupportDialogsExportResult,
  SupportDialogSummary,
  SupportIngestEventResult,
  SupportMessage,
  SupportOutboxCommand,
  SupportStationSummary
} from './support.types';

@Controller('support')
@UseInterceptors(SupportMediaInterceptor)
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  @Get('clients/resolve')
  async resolveClient(
    @Headers('x-integration-token') token?: string,
    @Query('phone') phone?: string,
    @Query('email') email?: string,
    @Query('connector') connector?: SupportConnectorRoute,
    @Query('externalUserId') externalUserId?: string,
    @Query('externalChatId') externalChatId?: string,
    @Query('username') username?: string
  ) {
    this.assertIntegrationToken(token);
    return this.supportService.resolveClient({
      phone,
      email,
      connector,
      externalUserId,
      externalChatId,
      username
    });
  }

  @Post('dialogs/events')
  async ingestEvent(
    @Headers('x-integration-token') token: string | undefined,
    @Body() dto: IngestSupportEventDto,
    @Headers('x-support-media-token') mediaToken?: string,
    @Headers('x-viva-original-issuer') issuer?: string,
    @Headers('idempotency-key') originalKey?: string,
    @Headers('x-viva-original-wire-sha256') wireSha256?: string,
    @Headers('x-viva-relay-token') relayToken?: string
  ): Promise<SupportIngestEventResult> {
    this.assertIntegrationToken(token);
    if (dto.attachments?.length) this.supportService.authorizeMediaIngest(dto, mediaToken ?? token);
    const viva = [dto.meta?.source, dto.metadata?.source].some(
      source => typeof source === 'string' && source.trim().toLowerCase() === 'viva_crm');
    if (issuer !== undefined || wireSha256 !== undefined || relayToken !== undefined
      || (viva && process.env.SUPPORT_C06_VIVA_DURABLE_ACK === 'true')) {
      throw new ServiceUnavailableException({ code: 'C06_STRICT_ROUTE_REQUIRED' });
    }
    return this.supportService.ingestEvent(dto);
  }

  // A prior release has neither endpoint. Never fall back to dialogs/events.
  @Post('viva-c06/events')
  async ingestStrictVivaEvent(
    @Headers('x-integration-token') token: string | undefined,
    @Body() dto: IngestSupportEventDto,
    @Headers('x-viva-original-issuer') issuer?: string,
    @Headers('idempotency-key') originalKey?: string,
    @Headers('x-viva-original-wire-sha256') wireSha256?: string,
    @Headers('x-viva-relay-token') relayToken?: string
  ) {
    return this.vivaReceipt(false, token, dto, issuer, originalKey, wireSha256, relayToken);
  }

  @Post('viva-c06/receipt')
  async readStrictVivaReceipt(
    @Headers('x-integration-token') token: string | undefined,
    @Body() dto: IngestSupportEventDto,
    @Headers('x-viva-original-issuer') issuer?: string,
    @Headers('idempotency-key') originalKey?: string,
    @Headers('x-viva-original-wire-sha256') wireSha256?: string,
    @Headers('x-viva-relay-token') relayToken?: string
  ) {
    return this.vivaReceipt(true, token, dto, issuer, originalKey, wireSha256, relayToken);
  }

  private async vivaReceipt(readOnly: boolean, token: string | undefined, dto: IngestSupportEventDto,
    issuer?: string, originalKey?: string, wireSha256?: string, relayToken?: string) {
    this.assertIntegrationToken(token);
    if (process.env.SUPPORT_C06_VIVA_DURABLE_ACK !== 'true') {
      throw new ServiceUnavailableException({ code: 'C06_DURABLE_INGRESS_DISABLED' });
    }
    const binding = vivaCallbackBinding(dto, issuer, originalKey, wireSha256, relayToken);
    const stored = await this.supportService.ingestVivaCallback(dto, binding, readOnly);
    return { durableReceipt: stored.durableReceipt, messageId: stored.message?.id, outboxId: stored.outbox?.id };
  }

  @Post('max/station-contact')
  async confirmMaxStationContact(
    @Headers('x-max-station-contact-token') token: string | undefined,
    @Body() dto: ConfirmMaxStationContactDto
  ) {
    const expected = process.env.SUPPORT_MAX_STATION_CONTACT_TOKEN?.trim();
    const otherCredentials = [
      process.env.SUPPORT_INTEGRATION_TOKEN?.trim(),
      process.env.SUPPORT_MAX_OUTBOX_INTEGRATION_TOKEN?.trim(),
      process.env.SUPPORT_MEDIA_INTEGRATION_TOKEN?.trim()
    ];
    if (!expected || expected.length < 32 || otherCredentials.includes(expected)) {
      throw new ServiceUnavailableException({ code: 'MAX_STATION_CONTACT_UNCONFIGURED' });
    }
    const provided = Buffer.from(typeof token === 'string' ? token : '');
    const credential = Buffer.from(expected);
    if (provided.length !== credential.length || !timingSafeEqual(provided, credential)) {
      throw new ForbiddenException('Invalid MAX station contact token');
    }
    const result = await this.supportService.confirmMaxStationContact(dto);
    return {
      clientId: result.client.id,
      dialogId: result.dialog.id,
      messageId: result.message?.id
    };
  }

  @Get('connectors')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  listConnectors(@CurrentUser() user?: RequestUser): SupportConnectorSummary[] {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.listConnectors(user);
  }

  @Get('connectors/:connector/stations')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  listStationsByConnector(
    @Param('connector', new ParseEnumPipe(SupportConnectorRoute))
    connector: SupportConnectorRoute,
    @CurrentUser() user?: RequestUser
  ): SupportStationSummary[] {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.listStationsByConnector(connector, user);
  }

  @Get('connectors/:connector/stations/:stationId/dialogs')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  listDialogsByStation(
    @Param('connector', new ParseEnumPipe(SupportConnectorRoute))
    connector: SupportConnectorRoute,
    @Param('stationId') stationId: string,
    @CurrentUser() user?: RequestUser
  ): SupportDialogSummary[] {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.listDialogsByStation(connector, stationId, user);
  }

  @Get('dialogs')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  listDialogs(@CurrentUser() user?: RequestUser): SupportDialogSummary[] {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.listDialogs(user);
  }

  @Get('dialogs/:dialogId/messages')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  listMessages(
    @Param('dialogId') dialogId: string,
    @Query('limit', new ParseIntPipe({ optional: true })) limit: number | undefined,
    @Query('before') before: string | undefined,
    @Query('includeService') includeService: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<SupportMessage[]> {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.listMessages(dialogId, user, {
      limit,
      before,
      includeService: this.parseOptionalBoolean(includeService)
    });
  }

  @Get('dialogs/:dialogId/service-messages')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  async listServiceMessages(
    @Param('dialogId') dialogId: string,
    @Query('limit', new ParseIntPipe({ optional: true })) limit: number | undefined,
    @Query('before') before: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<SupportMessage[]> {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.listServiceMessages(dialogId, user, {
      limit,
      before
    });
  }

  @Post('dialogs/:dialogId/reply')
  @Permissions('dialogs:write')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER
  )
  replyToDialog(
    @Param('dialogId') dialogId: string,
    @Body() dto: ReplySupportDialogDto,
    @CurrentUser() user?: RequestUser
  ) {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.replyToDialogWithReadThrough(dialogId, dto, user);
  }

  @Patch('dialogs/:dialogId/resolution')
  @Permissions('dialogs:write')
  @Roles(Role.SUPER_ADMIN, Role.SUPPORT, Role.STATION_ADMIN, Role.MANAGER)
  setDialogResolution(
    @Param('dialogId') dialogId: string,
    @Body() body: { resolved?: boolean } = {},
    @CurrentUser() user?: RequestUser
  ): Promise<SupportDialogSummary> {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    if (typeof body.resolved !== 'boolean') {
      throw new BadRequestException('resolved must be boolean');
    }
    return this.supportService.setDialogResolution(dialogId, body.resolved, user);
  }

  @Get('analytics/daily')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  getDailyAnalytics(
    @Query('date') date: string | undefined,
    @CurrentUser() user?: RequestUser
  ): SupportDailyAnalytics {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.getDailyAnalytics(date, user);
  }

  @Get('analytics/dialogs')
  @Permissions('dialogs:read')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SUPPORT,
    Role.STATION_ADMIN,
    Role.MANAGER,
    Role.TOURNAMENT_MANAGER,
    Role.GAME_MANAGER
  )
  getDialogsAnalyticsExport(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('includeService') includeService: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<SupportDialogsExportResult> {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.getDialogsExport(
      {
        from,
        to,
        includeService: this.parseOptionalBoolean(includeService)
      },
      user
    );
  }

  @Get('debug/runtime')
  @Permissions('settings:read')
  @Roles(Role.SUPER_ADMIN, Role.SUPPORT, Role.MANAGER)
  async getRuntimeDiagnostics(@CurrentUser() user?: RequestUser) {
    if (!user) {
      throw new UnauthorizedException('User context is missing');
    }
    return this.supportService.getRuntimeDiagnostics(user);
  }

  @Get('outbox/health')
  getMaxOutboxHealth(
    @Headers('x-integration-token') token: string | undefined,
    @Query('connector', new ParseEnumPipe(SupportConnectorRoute)) connector: SupportConnectorRoute
  ) {
    this.assertMaxOutboxIntegrationToken(token);
    return this.supportService.getMaxOutboxHealth(connector);
  }

  @Get('outbox/pull')
  async pullOutbox(
    @Headers('x-integration-token') token: string | undefined,
    @Query('connector', new ParseEnumPipe(SupportConnectorRoute))
    connector: SupportConnectorRoute,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
    @Query('leaseSec', new ParseIntPipe({ optional: true })) leaseSec?: number,
    @Query('receiptProtocol') receiptProtocol?: string
  ): Promise<{ commands: SupportOutboxCommand[] }> {
    if (maxOutboxMode() === 'receipt-v1' && isMaxConnector(connector)) this.assertMaxOutboxIntegrationToken(token);
    else this.assertIntegrationToken(token);
    return {
      commands: await this.supportService.pullOutbox(connector, limit ?? 20, leaseSec ?? 30, receiptProtocol)
    };
  }

  @Post('outbox/:id/ack')
  ackOutbox(
    @Headers('x-integration-token') token: string | undefined,
    @Param('id') id: string,
    @Body() body: MaxReceipt = {}
  ): Promise<SupportOutboxCommand> {
    this.assertDedicatedReceiptShape(token, body);
    if (maxOutboxMode() === 'receipt-v1' && containsMaxReceiptFields(body)) this.assertMaxOutboxIntegrationToken(token);
    else this.assertIntegrationToken(token);
    return this.supportService.ackOutbox(id, body);
  }

  @Post('outbox/:id/fail')
  failOutbox(
    @Headers('x-integration-token') token: string | undefined,
    @Param('id') id: string,
    @Body() body: MaxReceipt & { error?: string; requeue?: boolean } = {}
  ): Promise<SupportOutboxCommand> {
    this.assertDedicatedReceiptShape(token, body);
    if (maxOutboxMode() === 'receipt-v1' && containsMaxReceiptFields(body)) this.assertMaxOutboxIntegrationToken(token);
    else this.assertIntegrationToken(token);
    return this.supportService.failOutbox(id, body?.error, body?.requeue !== false, body);
  }

  private assertIntegrationToken(token?: string, requireConfigured = false): void {
    const expected = String(process.env.SUPPORT_INTEGRATION_TOKEN ?? '').trim();
    if (!expected) {
      if (requireConfigured) throw new ServiceUnavailableException({ code: 'MAX_OUTBOX_INTEGRATION_UNCONFIGURED' });
      return;
    }
    if (token === expected) {
      return;
    }
    throw new ForbiddenException('Invalid integration token');
  }

  private assertDedicatedReceiptShape(token: string | undefined, body: unknown): void {
    const dedicated = String(process.env.SUPPORT_MAX_OUTBOX_INTEGRATION_TOKEN ?? '').trim();
    const ingress = String(process.env.SUPPORT_INTEGRATION_TOKEN ?? '').trim();
    if (maxOutboxMode() === 'receipt-v1' && dedicated && dedicated !== ingress
      && token === dedicated && !containsMaxReceiptFields(body)) {
      throw new ConflictException({ code: 'MAX_OUTBOX_RECEIPT_REQUIRED' });
    }
  }

  private assertMaxOutboxIntegrationToken(token?: string): void {
    // A dedicated queue credential does not change legacy ingress/lookup callers.
    // Existing deployments with only SUPPORT_INTEGRATION_TOKEN remain compatible.
    const expected = String(process.env.SUPPORT_MAX_OUTBOX_INTEGRATION_TOKEN
      ?? process.env.SUPPORT_INTEGRATION_TOKEN ?? '').trim();
    if (!expected) throw new ServiceUnavailableException({ code: 'MAX_OUTBOX_INTEGRATION_UNCONFIGURED' });
    if (token !== expected) throw new ForbiddenException('Invalid integration token');
  }

  private parseOptionalBoolean(value: string | undefined): boolean | undefined {
    if (value === undefined) {
      return undefined;
    }
    const normalized = String(value).trim().toLowerCase();
    if (!normalized) {
      return undefined;
    }
    if (['1', 'true', 'yes', 'on'].includes(normalized)) {
      return true;
    }
    if (['0', 'false', 'no', 'off'].includes(normalized)) {
      return false;
    }
    return undefined;
  }
}
