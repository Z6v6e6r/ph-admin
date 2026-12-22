import { isLocalHistory } from './message-change';
import { MaxReceipt, isMaxConnector } from './max-outbox-store';
import { timingSafeEqual } from 'node:crypto';
import { containsMaxReceiptFields, maxOutboxMode } from '../common/release-capabilities';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
    @Headers('x-support-media-token') mediaToken?: string
  ): Promise<SupportIngestEventResult> {
    this.assertIntegrationToken(token);
    if (dto.attachments?.length) this.supportService.authorizeMediaIngest(dto, mediaToken ?? token);
    return this.supportService.ingestEvent(dto);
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

  @Patch('dialogs/:dialogId/messages/:messageId')
  @Permissions('dialogs:write')
  @Roles(Role.SUPER_ADMIN, Role.SUPPORT, Role.STATION_ADMIN, Role.MANAGER)
  editMessage(@Param('dialogId') dialogId: string, @Param('messageId') messageId: string,
    @Body() body: unknown, @CurrentUser() user?: RequestUser) {
    if (!user) throw new UnauthorizedException();
    return this.supportService.changeMessage(dialogId, messageId, 'EDIT', body, user);
  }

  @Delete('dialogs/:dialogId/messages/:messageId')
  @Permissions('dialogs:write')
  @Roles(Role.SUPER_ADMIN, Role.SUPPORT, Role.STATION_ADMIN, Role.MANAGER)
  deleteMessage(@Param('dialogId') dialogId: string, @Param('messageId') messageId: string,
    @Body() body: unknown, @CurrentUser() user?: RequestUser) {
    if (!user) throw new UnauthorizedException();
    return this.supportService.changeMessage(dialogId, messageId, 'DELETE', body, user);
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
    else if (isLocalHistory(connector)) this.assertWebOutboxToken(token);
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
    if (id.startsWith('lk-') && containsMaxReceiptFields(body)) throw new ConflictException('WEB_OUTBOX_RECEIPT_INVALID');
    this.assertDedicatedReceiptShape(token, body);
    if (maxOutboxMode() === 'receipt-v1' && containsMaxReceiptFields(body)) this.assertMaxOutboxIntegrationToken(token);
    else if (id.startsWith('lk-')) this.assertWebOutboxToken(token);
    else this.assertIntegrationToken(token, body?.providerMessageId !== undefined);
    return this.supportService.ackOutbox(id, body);
  }

  @Post('outbox/:id/fail')
  failOutbox(
    @Headers('x-integration-token') token: string | undefined,
    @Param('id') id: string,
    @Body() body: MaxReceipt & { error?: string; requeue?: boolean } = {}
  ): Promise<SupportOutboxCommand> {
    if (id.startsWith('lk-') && containsMaxReceiptFields(body)) throw new ConflictException('WEB_OUTBOX_RECEIPT_INVALID');
    this.assertDedicatedReceiptShape(token, body);
    if (maxOutboxMode() === 'receipt-v1' && containsMaxReceiptFields(body)) this.assertMaxOutboxIntegrationToken(token);
    else if (id.startsWith('lk-')) this.assertWebOutboxToken(token);
    else this.assertIntegrationToken(token);
    return this.supportService.failOutbox(id, body?.error, body?.requeue !== false, body);
  }

  private assertWebOutboxToken(token?: string): void {
    if (!process.env.SUPPORT_INTEGRATION_TOKEN?.trim()) {
      throw new ServiceUnavailableException({ code: 'WEB_OUTBOX_INTEGRATION_UNCONFIGURED' });
    }
    this.assertIntegrationToken(token);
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
