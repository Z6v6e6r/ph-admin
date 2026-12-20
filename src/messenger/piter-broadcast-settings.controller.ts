import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Patch,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { hasAdminPermission } from '../common/rbac/permissions';
import { RequestUser } from '../common/rbac/request-user.interface';
import { Role } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { UpdateStationBroadcastTargetsDto } from './dto/update-station-broadcast-targets.dto';
import { MessengerPersistenceService } from './messenger-persistence.service';
import type { TournamentBroadcastTargets } from './messenger.types';

const STATION_ID = 'Piter';

@Controller('messenger/settings/stations/Piter/broadcast-targets')
@Roles(Role.SUPER_ADMIN, Role.MANAGER)
export class PiterBroadcastSettingsController {
  constructor(private readonly persistence: MessengerPersistenceService) {}

  @Get()
  async get(@CurrentUser() user?: RequestUser) {
    this.ensureAccess(user);
    return {
      stationId: STATION_ID,
      tournamentBroadcastTargets: await this.persistence.loadStationBroadcastTargets(STATION_ID)
    };
  }

  @Patch()
  async update(@Body() dto: UpdateStationBroadcastTargetsDto, @CurrentUser() user?: RequestUser) {
    this.ensureAccess(user);
    const targets = this.normalize(dto.tournamentBroadcastTargets);
    const expected = this.normalize(dto.expectedTargets);
    if (targets && targets.right_arena === targets.left_arena) {
      throw new BadRequestException('Для двух экранов укажите разные UUID приставок');
    }
    if (!await this.persistence.persistStationBroadcastTargets(STATION_ID, targets, expected)) {
      throw new ConflictException('Привязки приставок изменились. Обновите карточку станции');
    }
    return { stationId: STATION_ID, tournamentBroadcastTargets: targets };
  }

  private ensureAccess(user?: RequestUser): void {
    if (!user) throw new UnauthorizedException('User context is missing');
    if (!user.roles.includes(Role.SUPER_ADMIN) && !user.roles.includes(Role.MANAGER)
      && !hasAdminPermission(user.permissions, '*')) {
      throw new ForbiddenException('Only super admin or manager can modify broadcast settings');
    }
    if (!this.persistence.isEnabled()) {
      throw new ServiceUnavailableException('Хранилище привязок приставок недоступно');
    }
  }

  private normalize(targets: TournamentBroadcastTargets | null): TournamentBroadcastTargets | null {
    return targets && {
      right_arena: targets.right_arena.toLowerCase(),
      left_arena: targets.left_arena.toLowerCase()
    };
  }
}
