import { openCheckedReviewJournal, type ReviewAnchor, type TestReviewAuthority } from '../../src/pilot-admin/review-journal';
import type { TestReviewerSource } from '../../src/pilot-admin/review-verifier';
import { bindReviewWorkplace } from '../../src/pilot-admin/review-workplace';
import { ensureReport } from '../../src/pilot-reports/report';

type Bind = Parameters<typeof bindReviewWorkplace>;
type Section = 'profiles' | 'sales';
const denied = { status: 'forbidden' } as const;
const revoked = { status: 'session_revoked' } as const;

// Explicit local test composition. Keep the host, location, scope and owner in Node.
// Only the five api functions are passed to an isolated, offline test document.
export function openReviewTestHost(options: {
  enableDecisions: true;
  location: Parameters<typeof openCheckedReviewJournal>[0];
  checkpoint: ReviewAnchor['checkpoint'];
  trustedDigest: string;
  authority: TestReviewAuthority;
  reviewer?: TestReviewerSource;
  workplace: Bind[0];
  scope: Bind[1];
  pilot: Bind[2];
  clock?: () => number;
}) {
  const { location, authority, workplace, scope, pilot, clock = Date.now } = options;
  ensureReport(options.enableDecisions === true && workplace.environment === 'test' &&
    pilot.environment === 'test', 'REPORT_FORBIDDEN');
  const journal = openCheckedReviewJournal(location, authority, options.checkpoint, options.trustedDigest, clock, options.reviewer);
  let pending = 0;
  let live = true;
  const close = () => {
    if (!live) return;
    live = false;
    journal.close();
  };
  try {
    const bound = bindReviewWorkplace(workplace, scope, pilot, journal, clock, 'decision-host');
    const active = () => live && bound.sessionCurrent();
    function operation(method: 'handoff' | 'receipt' | 'inspectDecision' | 'confirmDecision') {
      return async (...args: [Section, string, string]) => {
        if (!active()) return revoked;
        if (args.length !== 3 || (args[0] !== 'profiles' && args[0] !== 'sales')) return denied;
        pending++;
        try {
          const result = await bound[method](...args);
          return active() ? result : revoked;
        } finally { pending--; }
      };
    }
    const api = Object.freeze({
      async read(...args: [Section]) {
        const [section] = args;
        if (args.length !== 1 || (section !== 'profiles' && section !== 'sales')) return denied;
        const view = active() && await bound.read(section);
        return active() && view ? view : { ...revoked, section, items: [] };
      },
      handoff: operation('handoff'),
      receipt: operation('receipt'),
      decision: operation('inspectDecision'),
      requestReview: operation('confirmDecision')
    });
    // Node-only. The operator must stop other writers and preserve the digest
    // separately from the checkpoint and backup. Never replace a failed baseline.
    function exportCheckpoint() {
      ensureReport(live && pending === 0, 'REPORT_UNAVAILABLE');
      return journal.exportCheckpoint();
    }
    return Object.freeze({ api, close, exportCheckpoint });
  } catch (error) {
    close();
    throw error;
  }
}
