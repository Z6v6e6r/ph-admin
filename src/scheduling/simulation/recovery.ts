// A failed *simulated* destination is durable together with the successful copy.
// No transport or provider credential is involved.
export type Target = 'VIVA' | 'LUNDA';
export type Failure = 'DOWN' | 'LOST' | 'STOP';
export type Recovery = {
  target: Target;
  failure: Failure;
  attempts: number;
  nextAt: number | null;
};

export function isRecovery(value: Recovery): boolean {
  return !!value && ['VIVA','LUNDA'].includes(value.target) &&
    ['DOWN','LOST','STOP'].includes(value.failure) &&
    Number.isInteger(value.attempts) && value.attempts >= 1 && value.attempts <= 3 &&
    (value.nextAt === null || (value.attempts < 3 && Number.isSafeInteger(value.nextAt)));
}

// LOST means the mock accepted a command but did not acknowledge it. Look up
// the copy by origin/target/revision before deciding whether to apply anything.
export function attempt(r: Recovery, now: number, manual: boolean) {
  if (manual) return 'RECOVERED';
  if (r.nextAt === null || r.nextAt > now) return 'WAIT';
  if (r.attempts > 0 && r.failure !== 'STOP') return 'RECOVERED';
  r.attempts++;
  r.nextAt = r.attempts === 3 ? null : now + (r.attempts === 1 ? 10000 : 30000);
  return r.failure === 'LOST' ? 'UNCERTAIN' : 'FAILED';
}
