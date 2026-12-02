import { Body, Controller, Header, Headers, HttpCode, HttpStatus, Post, UseFilters } from '@nestjs/common';
import { IsIn, IsInt, IsString, Matches, Min, ValidateIf } from 'class-validator';
import { Roles } from '../common/rbac/roles.decorator';
import { RaBoostContextDto } from './ra-boost-runtime.controller';
import { raBoostActions, RaBoostWriterService, type RaBoostAction } from './ra-boost-writer.service';
import { SubscriptionsExceptionFilter } from './subscriptions-exception.filter';

const reference = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;
class IntentDto extends RaBoostContextDto {
  @IsString() @Matches(reference) exerciseId!: string;
  @IsIn(raBoostActions) action!: RaBoostAction;
}
class DispatchDto extends RaBoostContextDto {
  @IsString() @Matches(reference) intentId!: string;
  @IsString() @Matches(reference) transactionId!: string;
}
class ClaimDto extends RaBoostContextDto {
  @IsInt() @Min(0) expectedPriceMinor!: number;
  @IsString() @Matches(reference) priceEvidenceRef!: string;
}
class SettleDto extends RaBoostContextDto {
  @ValidateIf((_object, value) => value !== undefined) @IsString() @Matches(reference) bookingId?: string;
}

@Controller('internal/subscriptions/trusted-shadows')
@Roles()
@UseFilters(SubscriptionsExceptionFilter)
export class RaBoostWriterController {
  constructor(private readonly service: RaBoostWriterService) {}

  @Post('ra-boost-addon-intent')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  intent(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined,
    @Body() dto: IntentDto) {
    return this.service.intent([authorization, integration, writer], dto.purchaseKey, dto.exerciseId, dto.action);
  }

  @Post('ra-boost-repeat-eligibility')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  repeatEligibility(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined) {
    return this.service.repeatEligibility([authorization, integration, writer]);
  }

  @Post('ra-boost-addon-begin-dispatch')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  beginDispatch(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined,
    @Body() dto: RaBoostContextDto) {
    return this.service.beginDispatch([authorization, integration, writer], dto.purchaseKey);
  }

  @Post('ra-boost-addon-dispatch')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  dispatch(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined,
    @Body() dto: DispatchDto) {
    return this.service.dispatch([authorization, integration, writer], dto.purchaseKey, dto.intentId, dto.transactionId);
  }

  @Post('ra-boost-addon-observe')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  observe(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined,
    @Body() dto: RaBoostContextDto) {
    return this.service.observe([authorization, integration, writer], dto.purchaseKey);
  }

  @Post('ra-boost-addon-claim')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  claim(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined,
    @Body() dto: ClaimDto) {
    return this.service.claim([authorization, integration, writer], dto.purchaseKey, dto.expectedPriceMinor, dto.priceEvidenceRef);
  }

  @Post('ra-boost-addon-settle')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  settle(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Headers('x-ra-boost-writer-token') writer: string | undefined,
    @Body() dto: SettleDto) {
    return this.service.settle([authorization, integration, writer], dto.purchaseKey, dto.bookingId);
  }
}
