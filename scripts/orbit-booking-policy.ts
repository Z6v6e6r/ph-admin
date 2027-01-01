// Read-only preparation for the existing administrator create-type and create-version commands.
// The operator supplies the effective instant. No provider, database or API writes.
import 'reflect-metadata';
import { ORBIT_TYPE, buildOrbitPolicyCandidate } from '../src/subscriptions/orbit-booking-policy';
import { defaultSubscriptionCapabilities } from '../src/subscriptions/subscriptions.service';
const at = process.argv[2];
if (!at || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at || process.argv.length !== 3) {
  throw new Error('Expected exactly one UTC effectiveAt argument in ISO format with milliseconds');
}
console.log(JSON.stringify({ type: ORBIT_TYPE, policy: buildOrbitPolicyCandidate(at, defaultSubscriptionCapabilities()) }, null, 2));
