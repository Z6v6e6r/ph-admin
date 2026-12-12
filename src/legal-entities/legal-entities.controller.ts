import {
  Body, Controller, ForbiddenException, Get, Header, Param, Post, Put, Req, UnsupportedMediaTypeException
} from '@nestjs/common';
import { CurrentAdminSession } from '../common/rbac/roles.decorator';
import { LEGAL_ENTITIES_SCOPE } from '../common/rbac/permissions';
import type { RequestWithUser } from '../common/rbac/request-user.interface';
import { LegalEntitiesService } from './legal-entities.service';

export function requireLegalEntitiesAccess(request: RequestWithUser, write = false): string {
  if (request.authSource !== 'token' || !request.user ||
      request.user.permissionStationScopes?.[LEGAL_ENTITIES_SCOPE] !== null) {
    throw new ForbiddenException('Для управления юрлицами требуется глобальная роль суперадминистратора.');
  }
  const origin = request.get('origin');
  const fetchSite = request.get('sec-fetch-site');
  const bearer = /^Bearer\s+\S+$/i.test(request.get('authorization') ?? '');
  if ((fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
      (origin && origin !== `${request.protocol}://${request.get('host')}`) ||
      (write && !origin && !bearer)) {
    throw new ForbiddenException('Недоверенный источник запроса.');
  }
  if (write && !request.is('application/json')) {
    throw new UnsupportedMediaTypeException('Ожидается application/json.');
  }
  return request.user.id;
}

@Controller('legal-entities')
export class LegalEntitiesController {
  constructor(private readonly service: LegalEntitiesService) {}

  @Get()
  @CurrentAdminSession()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: RequestWithUser) {
    requireLegalEntitiesAccess(request);
    return { entities: await this.service.list() };
  }

  @Get(':id')
  @CurrentAdminSession()
  @Header('Cache-Control', 'private, no-store')
  get(@Req() request: RequestWithUser, @Param('id') id: string) {
    requireLegalEntitiesAccess(request);
    return this.service.get(id);
  }

  @Post()
  @CurrentAdminSession()
  @Header('Cache-Control', 'private, no-store')
  create(@Req() request: RequestWithUser, @Body() body: unknown) {
    return this.service.create(body, requireLegalEntitiesAccess(request, true));
  }

  @Put(':id')
  @CurrentAdminSession()
  @Header('Cache-Control', 'private, no-store')
  update(@Req() request: RequestWithUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.update(id, body, requireLegalEntitiesAccess(request, true));
  }

  @Put(':id/connections/:bank/:environment')
  @CurrentAdminSession()
  @Header('Cache-Control', 'private, no-store')
  updateConnection(@Req() request: RequestWithUser, @Param('id') id: string, @Param('bank') bank: string,
    @Param('environment') environment: string, @Body() body: unknown) {
    return this.service.updateConnection(id, bank, environment, body, requireLegalEntitiesAccess(request, true));
  }
}
