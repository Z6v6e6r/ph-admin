import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Logger,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import {
  authentic,
  digest,
  exactObject,
  lifetimeMs,
  phonePattern,
  signature,
  uuid
} from './player-card-protocol';

function credentials() {
  const key = process.env.CUP_PLAYER_LOOKUP_SECRET;
  const account = process.env.CUP_PLAYER_LOOKUP_ACCOUNT_SHA256;
  const organization = process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_ID;
  if (
    process.env.CUP_PLAYER_LOOKUP_BINDING !== 'iSkq6G:local-padel' ||
    (process.env.LK_IDENTITY_EXPECTED_TENANT_KEY ?? 'iSkq6G') !== 'iSkq6G' ||
    (process.env.PADLHUB_PLAYER_LEVEL_PROJECTION_TENANT_KEY ?? 'local-padel') !== 'local-padel' ||
    !organization ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(organization) ||
    !key ||
    !/^[\w-]{43}$/.test(key) ||
    Buffer.from(key, 'base64url').toString('base64url') !== key ||
    new Set(key).size < 12 ||
    !account ||
    !digest.test(account) ||
    Object.entries(process.env).some(([k, v]) => k !== 'CUP_PLAYER_LOOKUP_SECRET' && v === key)
  ) {
    throw new NotFoundException();
  }
  return { key, account, organization };
}

function validateRequest(body: unknown, id: string, key: string) {
  if (
    typeof id !== 'string' ||
    !uuid.test(id) ||
    !exactObject(body, ['binding', 'expires', 'proof']) ||
    typeof body.binding !== 'string' ||
    !digest.test(body.binding) ||
    typeof body.expires !== 'number' ||
    !Number.isSafeInteger(body.expires) ||
    body.expires <= Date.now() ||
    body.expires > Date.now() + lifetimeMs + 1000 ||
    !authentic(body.proof, signature(key, 'challenge', id, body.binding, body.expires))
  ) {
    throw new UnauthorizedException();
  }
  return { binding: body.binding, expires: body.expires };
}

@Controller('internal/lk2/player-card/v1')
export class Lk2PlayerCardController {
  private readonly logger = new Logger(Lk2PlayerCardController.name);
  // A ticket is valid only in its issuing process. Restart or routing to another
  // instance loses the ticket and cannot allow replay of a captured resolve.
  private readonly tickets = new Map<string, { id: string; binding: string; expires: number }>();
  private readonly issued: number[] = [];
  private failures = 0;
  private openUntil = 0;
  private pending = 0;

  constructor(private readonly viva: VivaAdminService) {}

  @Post('challenge')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  challenge(@Headers('x-correlation-id') id: string, @Body() body: unknown) {
    const { key } = credentials();
    const { binding, expires } = validateRequest(body, id, key);
    const now = Date.now();
    for (const [nonce, ticket] of this.tickets) {
      if (ticket.expires <= now) this.tickets.delete(nonce);
    }
    while (this.issued.length && this.issued[0] <= now - 60000) this.issued.shift();
    if (this.openUntil > now) {
      this.logger.warn({ event: 'player-card-read', requestId: id, outcome: 'CIRCUIT_OPEN' });
      throw new ServiceUnavailableException();
    }
    if (this.issued.length >= 60 || this.tickets.size >= 32)
      throw new HttpException('PLAYER_LOOKUP_LIMIT', 429);
    this.issued.push(now);
    const nonce = randomBytes(32).toString('hex');
    this.tickets.set(nonce, { id, binding, expires });
    return { nonce, proof: signature(key, 'ticket', id, binding, expires, nonce) };
  }

  @Post('resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async resolve(@Headers('x-correlation-id') id: string, @Body() body: unknown) {
    const { key, account, organization } = credentials();
    if (
      !exactObject(body, ['nonce', 'phone', 'proof']) ||
      typeof body.nonce !== 'string' ||
      !digest.test(body.nonce) ||
      typeof body.phone !== 'string' ||
      !phonePattern.test(body.phone)
    ) {
      throw new UnauthorizedException();
    }
    const ticket = this.tickets.get(body.nonce);
    if (
      !ticket ||
      ticket.id !== id ||
      ticket.expires <= Date.now() ||
      !authentic(
        body.proof,
        signature(key, 'resolve', id, ticket.binding, ticket.expires, body.nonce, body.phone)
      )
    ) {
      throw new UnauthorizedException();
    }
    this.tickets.delete(body.nonce); // Claim synchronously before any await.
    const start = Date.now();
    if (this.openUntil > start || this.pending >= 4) throw new ServiceUnavailableException();
    this.pending++;
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(6000, ticket.expires - start)));
      const result = await this.viva.lookupVerifiedPlayer(body.phone, account, organization, signal);
      if (signal.aborted || Date.now() >= ticket.expires) throw Error('EXPIRED');
      const clientId = result.kind === 'MATCHED' ? result.providerClientId : '';
      this.failures = 0;
      this.logger.log({
        event: 'player-card-read',
        requestId: id,
        outcome: result.kind,
        ms: Date.now() - start
      });
      return {
        kind: result.kind,
        ...(clientId ? { providerClientId: clientId } : {}),
        proof: signature(
          key,
          'result',
          id,
          ticket.binding,
          ticket.expires,
          body.nonce,
          result.kind,
          clientId
        )
      };
    } catch {
      if (++this.failures >= 3) this.openUntil = Date.now() + 60000;
      this.logger.warn({
        event: 'player-card-read',
        requestId: id,
        outcome: 'UNAVAILABLE',
        ms: Date.now() - start
      });
      throw new ServiceUnavailableException();
    } finally {
      this.pending--;
    }
  }
}
