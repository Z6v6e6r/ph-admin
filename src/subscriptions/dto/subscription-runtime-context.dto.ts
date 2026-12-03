import { IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;

export class SubscriptionRuntimeContextDto {
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  @Matches(ID_PATTERN)
  clientSubscriptionId!: string;
}

export class ResidencyActivationReadbackDto extends SubscriptionRuntimeContextDto {
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  @Matches(ID_PATTERN)
  providerTransactionId!: string;
}

export class ResidencyWorkerActivationDto extends ResidencyActivationReadbackDto {
  @IsUUID()
  providerClientId!: string;
}


export class ResidencyGroupFirstDto extends ResidencyActivationReadbackDto {
  @IsUUID()
  orderId!: string;

  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{1,128}$/)
  exerciseId!: string;
}
