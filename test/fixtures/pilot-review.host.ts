import { openTestReviewJournal, type TestReviewAuthority } from '../../src/pilot-admin/review-journal';
import { bindReviewWorkplace } from '../../src/pilot-admin/review-workplace';
import { ensureReport } from '../../src/pilot-reports/report';

type Bind = Parameters<typeof bindReviewWorkplace>;
type Section = 'profiles' | 'sales';
const denied = { status: 'forbidden' } as const;

// Explicit local test composition. Keep the host, location, scope and owner in Node.
// Only the five api functions are passed to an isolated, offline test document.
export function openReviewTestHost(options: {
  enableDecisions: true;
  location: Parameters<typeof openTestReviewJournal>[0];
  authority: TestReviewAuthority;
  workplace: Bind[0];
  scope: Bind[1];
  pilot: Bind[2];
  clock?: () => number;
}) {
  const { location, authority, workplace, scope, pilot, clock = Date.now } = options;
  ensureReport(options.enableDecisions === true && workplace.environment === 'test' &&
    pilot.environment === 'test', 'REPORT_FORBIDDEN');
  const journal = openTestReviewJournal(location, authority, clock);
  let live = true;
  const close = () => {
    if (!live) return;
    live = false;
    journal.close();
  };
  try {
    const bound = bindReviewWorkplace(workplace, scope, pilot, journal, clock);
    function operation(method: 'handoff' | 'receipt' | 'inspectDecision' | 'confirmDecision') {
      return async (...args: [Section, string, string]) => {
        if (!live || args.length !== 3 || (args[0] !== 'profiles' && args[0] !== 'sales')) return denied;
        const result = await bound[method](...args);
        return live ? result : denied;
      };
    }
    const api = Object.freeze({
      async read(...args: [Section]) {
        const [section] = args;
        if (args.length !== 1 || (section !== 'profiles' && section !== 'sales')) return denied;
        const view = live && await bound.read(section);
        return live && view ? view : { ...denied, section, items: [] };
      },
      handoff: operation('handoff'),
      receipt: operation('receipt'),
      decision: operation('inspectDecision'),
      requestReview: operation('confirmDecision')
    });
    return Object.freeze({ api, close });
  } catch (error) {
    close();
    throw error;
  }
}
