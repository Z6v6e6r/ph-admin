import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SupportConnectorRoute, SupportDialog, SupportDialogScope } from './support.types';

export function authorizeStationViewer(token?: string, viewer?: string): string {
  const expected = process.env.SUPPORT_STATIONS_TOKEN?.trim();
  if (!expected || expected.length < 32 || [process.env.SUPPORT_INTEGRATION_TOKEN,
    process.env.SUPPORT_MAX_OUTBOX_INTEGRATION_TOKEN, process.env.SUPPORT_MEDIA_INTEGRATION_TOKEN,
    process.env.SUPPORT_MAX_STATION_CONTACT_TOKEN].some(other => expected === other?.trim())) {
    throw new ServiceUnavailableException({ code: 'STATION_BRIDGE_UNCONFIGURED' });
  }
  const supplied = Buffer.from(token ?? '');
  const credential = Buffer.from(expected);
  if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) {
    throw new ForbiddenException();
  }
  if (!viewer || !/^[a-f0-9]{64}$/.test(viewer)) throw new BadRequestException();
  return viewer;
}

// Prefix lookup uses the existing unique id index. A viewer is a digest of tenant + LK2 user.
// Never key a private thread on the shared CUP client, phone, or current station.
export function stationPrefix(viewer: string): string {
  return 'lk2-' + createHash('sha256').update(viewer).digest('hex').slice(0, 32) + '-';
}

export function stationDialogId(viewer: string, stationId: string): string {
  return stationPrefix(viewer) + createHash('sha256').update(stationId).digest('hex').slice(0, 32);
}

export function ownsStationDialog(viewer: string, dialog: SupportDialog): boolean {
  return dialog.dialogScope === SupportDialogScope.STATION &&
    dialog.connectors.length === 1 && dialog.connectors[0] === SupportConnectorRoute.LK_WEB_MESSENGER &&
    (dialog as SupportDialog & { archived?: boolean }).archived !== true &&
    dialog.id === stationDialogId(viewer, dialog.stationId);
}
