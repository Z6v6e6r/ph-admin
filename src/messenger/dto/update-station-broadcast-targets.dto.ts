import { Type } from 'class-transformer';
import { IsDefined, IsObject, IsUUID, ValidateIf, ValidateNested } from 'class-validator';
import type { TournamentBroadcastTargets } from '../messenger.types';

class StationBroadcastTargetsDto implements TournamentBroadcastTargets {
  @IsUUID()
  right_arena!: string;

  @IsUUID()
  left_arena!: string;
}

export class UpdateStationBroadcastTargetsDto {
  @ValidateIf((_dto, value) => value !== null)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => StationBroadcastTargetsDto)
  tournamentBroadcastTargets!: StationBroadcastTargetsDto | null;

  @ValidateIf((_dto, value) => value !== null)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => StationBroadcastTargetsDto)
  expectedTargets!: StationBroadcastTargetsDto | null;
}
