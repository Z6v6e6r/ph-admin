import type { ScheduleFailure } from '../integrations/viva/zavidovo-schedule';

export type RecheckReason = `${'VIVA'|'CLOSURES'|'PANORAMIC'|'SINGLE'}_${ScheduleFailure}` |
  'STALE' | 'CUP_READ' | 'DESK' | 'REGISTRY';

export function safeReason(value: unknown): RecheckReason | undefined {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  return /^(?:(?:VIVA|CLOSURES|PANORAMIC|SINGLE)_(?:TIMEOUT|BACKOFF|BUSY|NETWORK|INVALID|LIMIT|ACCESS|SERVER|FAILED)|STALE|CUP_READ|DESK|REGISTRY)$/.test(value)
    ? value as RecheckReason : undefined;
}

// Nest logging is disabled in the standalone launcher. Emit only operational codes,
// never an Error, provider payload, booking, operator, customer or credential.
export function reportRecheck(monitor: 'hold'|'simulation', reason: RecheckReason, started: number) {
  const elapsedMs = Math.max(0,Date.now()-started);
  const event = {event:'SCHEDULE_RECHECK_FAILURE',monitor,reason:safeReason(reason) ?? 'VIVA_FAILED',elapsedMs};
  process.stderr.write(JSON.stringify(event)+'\n');
}
