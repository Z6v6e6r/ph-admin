import { CallHandler, ExecutionContext, Injectable, NestInterceptor, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { mergeMap, type Observable } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import type { RequestUser, RequestWithUser } from '../common/rbac/request-user.interface';
import { MessengerController } from '../messenger/messenger.controller';
import { MessengerService } from '../messenger/messenger.service';
import type { StationDialogSummary } from '../messenger/messenger.types';
import { SupportService } from '../support/support.service';
import { withDialogSources } from './customer-dialogs';

@Injectable()
export class CustomerDialogInterceptor implements NestInterceptor {
  constructor(private readonly auth: AuthService, private readonly messenger: MessengerService,
    private readonly support: SupportService) {}

  // Recheck the same owner as getCompatibleThread, before any lossy legacy connector conversion.
  private matches = (row: StationDialogSummary, staff: RequestUser): boolean => {
    try {
      const current = this.messenger.getThreadById(row.threadId, staff);
      return current.id === row.threadId && current.clientId === row.clientId &&
        current.stationId === row.stationId && current.connector === row.connector;
    } catch (error) {
      // Read-through rows may be newer than the support cache. EMAIL, PHONE_CALL and
      // BITRIX all collapse to MAX_BOT on this endpoint, so that alias is ambiguous.
      if (!(error instanceof NotFoundException) || row.connector === 'MAX_BOT') return false;
      try {
        const current = this.support.getDialogSummary(row.threadId, staff);
        return current.dialogId === row.threadId && current.clientId === row.clientId &&
          current.stationId === row.stationId && String(current.connector) === row.connector &&
          (!current.currentStationId || current.currentStationId === row.stationId);
      } catch {
        return false;
      }
    }
  };

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http' || context.getClass() !== MessengerController) return next.handle();
    const handler = context.getHandler();
    const list = handler === MessengerController.prototype.listDialogs;
    if (!list && handler !== MessengerController.prototype.listDialogUpdates) return next.handle();
    const http = context.switchToHttp();
    const request = http.getRequest<RequestWithUser>();
    const user = request.user;
    if (!user) return next.handle();
    http.getResponse<Response>().setHeader('Cache-Control', 'private, no-store');
    return next.handle().pipe(mergeMap(async result => {
      const rows = list ? result : result.dialogs;
      const dialogs = await withDialogSources(rows, user, request, this.auth, this.matches);
      return list ? dialogs : { ...result, dialogs };
    }));
  }
}
