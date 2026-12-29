import { createHash } from 'node:crypto';

// SHA-256 of JSON.stringify(active UIDs in physical court order), verified
// against the Lyubertsy partner catalogue on 2026-12-29. No secret or raw IDs.
// A reissued court mapping requires a new review, not automatic adoption.
export const lyubertsyCatalogDigest = '1cf3cf74648ceb33a228256dfc85c1158752fa958411ee0845f7a8371c468534';

export function pinnedLyubertsyCourts(uids:readonly string[]) {
  return uids.length===7 && new Set(uids).size===7 &&
    createHash('sha256').update(JSON.stringify([...uids])).digest('hex')===lyubertsyCatalogDigest;
}

export function lyubertsyCourtName(number:number) {
  return number===7 ? 'Корт №7 сингл' : 'Корт №'+number;
}
