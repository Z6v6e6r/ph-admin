import type { ZavidovoSchedule } from '../../integrations/viva/zavidovo-schedule';
import type { SchedulingStore } from '../scheduling.store';
import { LundaClub } from '../lunda';
import { allowsLundaRead } from './observation-gate';
import { SimulationMonitor } from './monitor';
import { prepareSimulation, SimulationRegistry } from './registry';

const courtId = 'court-1';
const days = 14;
type Settings = { apiKey: string; courtUid: string; otherCourts?: readonly [string, string, string]; file: string };
type Sources = {
  viva: Pick<ZavidovoSchedule, 'simulationDay'>;
  store: Required<Pick<SchedulingStore, 'listByDay' | 'governLunda'>>;
  transport: typeof fetch;
};
const first = (s: { courtId: string }) => s.courtId === courtId;

// One isolated process, distinct from the desk. No commands, credentials or provider
// identifiers in the returned interface. The full station still requires six courts.
export function prepareCourtOneReview(settings: Settings) {
  const offline = async (): Promise<never> => { throw Error('OFFLINE'); };
  const club = LundaClub.courtOneReader(settings.apiKey, settings.courtUid, offline, offline, settings.otherCourts);
  prepareSimulation(settings.file, club.observationBinding);
}

export function openCourtOneReview(settings: Settings, sources: Sources) {
  const { store, viva, transport } = sources;
  let closed = false;
  const club = LundaClub.courtOneReader(settings.apiKey, settings.courtUid,
    store.governLunda.bind(store), async (url, init) => {
      if (closed || !init || !allowsLundaRead(url, init)) throw Error('LUNDA_READ_ONLY');
      return transport(url, init);
    }, settings.otherCourts);
  const registry = new SimulationRegistry(settings.file, club.observationBinding, days);
  const monitor = new SimulationMonitor(registry, {
    async simulationDay(date) {
      const { observations, snapshot } = await viva.simulationDay(date);
      if (!snapshot.closures || snapshot.unverifiedCourts.includes(courtId) || snapshot.rentalFailures?.panoramic)
        throw Error('COURT_UNVERIFIED');
      return {
        observations: observations.filter(o => !o.slot || first(o.slot)),
        snapshot: {
          checkedAt: snapshot.checkedAt, unverifiedCourts: [],
          slots: snapshot.slots.filter(first), offers: snapshot.offers.filter(first),
          closures: snapshot.closures.filter(first)
        }
      };
    }
  }, async date => (await store.listByDay('Zavidovo', date)).filter(first), club);

  return Object.freeze({
    start: () => monitor.start(),
    poll: () => monitor.poll(),
    report: () => registry.courtOneReport(),
    async close() {
      if (!closed) { closed = true; await monitor.close(); }
    }
  });
}
