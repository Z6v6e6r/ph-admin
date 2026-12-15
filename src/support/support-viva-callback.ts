import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IngestSupportEventDto } from './dto/ingest-support-event.dto';

export interface VivaCallbackBinding {
  receiptId: string;
  wireSha256: string;
  eventSha256: string;
}

export function vivaCallbackBinding(
  dto: IngestSupportEventDto, issuer: string | undefined, originalKey: string | undefined,
  wireSha256: string | undefined, relayToken: string | undefined
): VivaCallbackBinding {
  const expectedIssuer = process.env.SUPPORT_C06_VIVA_ISSUER;
  const expectedRelay = process.env.SUPPORT_C06_VIVA_RELAY_TOKEN?.trim();
  const ingressToken = process.env.SUPPORT_INTEGRATION_TOKEN?.trim();
  if (!expectedIssuer || !ingressToken || !expectedRelay || expectedRelay === ingressToken) {
    throw new ServiceUnavailableException({ code: 'C06_AUTHORITY_UNAVAILABLE' });
  }
  const presented = Buffer.from(typeof relayToken === 'string' ? relayToken : '');
  const expected = Buffer.from(expectedRelay);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    throw new ForbiddenException({ code: 'C06_RELAY_UNAUTHENTICATED' });
  }
  if (issuer !== expectedIssuer || typeof originalKey !== 'string' || !/^[!-~]{1,256}$/.test(originalKey)
    || typeof wireSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(wireSha256)) {
    throw new BadRequestException({ code: 'C06_ORIGINAL_BINDING_REQUIRED' });
  }
  const event = vivaProjection(dto);
  const canonical = JSON.stringify(event, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return {
    receiptId: createHash('sha256').update(JSON.stringify([issuer, 'POST', '/vivatest', originalKey])).digest('hex'),
    wireSha256,
    eventSha256: createHash('sha256').update(canonical).digest('hex')
  };
}

// Only the transformed notification belongs in support. Keep the original
// bytes at the ingress and use one representation for storage and hashing.
export function vivaProjection(dto: IngestSupportEventDto): IngestSupportEventDto {
  const meta = { ...(dto.meta ?? dto.metadata) };
  if ((dto.meta && dto.metadata) || meta.source !== 'viva_crm'
    || Object.entries(meta).some(([k, v]) =>
      !['source', 'notificationType', 'deliveryChannel', 'receivedAt'].includes(k)
      || typeof v !== 'string' || v.length > 128)) {
    throw new BadRequestException({ code: 'C06_PROJECTION_INVALID' });
  }
  delete meta.receivedAt;
  return { ...dto, meta, metadata: undefined };
}
