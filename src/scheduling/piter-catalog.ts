import { createHash } from 'node:crypto';

// Active UIDs in physical court order, checked against the partner directory on 2026-12-30.
// Never auto-enrol a replacement court or a different ten-court club.
export const piterCatalogDigest = '35912cdff44c2a4e7775783e780183e0370ef60bae64d53375a3558a71da38d2';

export function pinnedPiterCourts(uids:readonly string[]) {
  return uids.length===10 && new Set(uids).size===10 &&
    createHash('sha256').update(JSON.stringify([...uids])).digest('hex')===piterCatalogDigest;
}
