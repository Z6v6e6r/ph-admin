import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Post
} from '@nestjs/common';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import { EvaluateTrainingEligibilityDto } from './dto/evaluate-training-eligibility.dto';
import { TrainingRestrictionsService } from './training-restrictions.service';
import { TrainingEligibilityResult } from './training-restrictions.types';

@Controller('internal/training-eligibility')
@Roles()
export class TrainingEligibilityController {
  constructor(private readonly service: TrainingRestrictionsService) {}

  @Post('evaluate')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async evaluate(
    @Headers('x-cup-training-eligibility-token') integrationToken: string | undefined,
    @Body() dto: EvaluateTrainingEligibilityDto
  ): Promise<TrainingEligibilityResult> {
    await this.service.assertIntegrationToken(integrationToken);
    return this.service.evaluate(dto);
  }
}
