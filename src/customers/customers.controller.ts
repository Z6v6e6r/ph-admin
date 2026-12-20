import {
  Body, ConflictException, Controller, ForbiddenException, Header, HttpCode, NotFoundException,
  Param, Post, Req, ServiceUnavailableException
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { AuthPersistenceService } from '../auth/auth-persistence.service';
import { AuthService } from '../auth/auth.service';
import { CurrentAdminSession } from '../common/rbac/roles.decorator';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { bindCustomerBridge, customerBridge, exchangeCustomerCommand } from './customer-bridge';
import { runCustomerOperation, type Binding, type Command } from './customer-delegation';

@Controller('admin/customers')
export class CustomersController {
  constructor(private readonly auth: AuthService, private readonly store: AuthPersistenceService) {}

  @Post(':station/command')
  @CurrentAdminSession()
  @SkipAdminMutationAudit() // Specific pseudonymous audit below and transactional record in LK2.
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async command(@Req() request: Request, @Param('station') station: string, @Body() command: Command) {
    if (!process.env.CUSTOMER_BRIDGE_FILE || process.env.CUSTOMER_PILOT_RUN === 'STOP') throw new NotFoundException();
    const audit: Binding['audit'] = async entry => {
      if (!this.store.isEnabled()) throw new Error('CUSTOMER_AUDIT_UNAVAILABLE');
      await this.store.appendAudit({
        id: randomUUID(), at: new Date().toISOString(), action: 'customer.' + entry.result,
        targetType: 'RESOURCE', targetId: entry.station,
        ...(entry.staff ? { actor: { id: entry.staff } } : {}),
        metadata: { correlation: entry.correlation, operation: entry.action ?? 'unknown' }
      });
    };
    try {
      const config = await customerBridge();
      if (!config) throw new Error();
      const mutation = command && typeof command === 'object' && 'commandKey' in command;
      if (station !== config.cupStation || request.headers.origin !== config.origin ||
          request.headers['x-customer-request'] !== '1' || !request.is('application/json') ||
          (mutation && (!command.commandKey || request.headers['idempotency-key'] !== command.commandKey))) {
        await audit({ station: config.station, correlation: randomUUID(), result: 'denied' });
        throw new ForbiddenException();
      }
      const result = await runCustomerOperation(this.auth, request, bindCustomerBridge(config, audit),
        command, async (signed, check) => {
          const reply = await exchangeCustomerCommand(config, signed, check);
          // A slow read may outlive its grant. Check the original session again before disclosure.
          if (reply.ok && !mutation && !await check(signed)) throw new ForbiddenException();
          return reply;
        });
      if (!result.ok && result.conflict) throw new ConflictException('CUSTOMER_VERSION_CONFLICT');
      if (!result.ok) throw new ForbiddenException();
      return result;
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (error instanceof ForbiddenException || (error instanceof Error && error.message === 'CUSTOMER_ACCESS_DENIED')) {
        throw new ForbiddenException('CUSTOMER_ACCESS_DENIED');
      }
      throw new ServiceUnavailableException('CUSTOMER_UNAVAILABLE');
    }
  }
}
