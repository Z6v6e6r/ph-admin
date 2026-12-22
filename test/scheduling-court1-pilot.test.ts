import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSimulation, SimulationRegistry } from '../src/scheduling/simulation/registry';
import { operationalDay } from '../src/scheduling/simulation/observed';
import type { ScheduleOccurrence } from '../src/scheduling/scheduling.types';

// Exercise the real registry with synthetic identities, without starting either provider.
const root = mkdtempSync(join(tmpdir(), 'cup-court1-'));
const binding = 'a'.repeat(64);
const courtId = 'court-1';
const clock = Date.now, transport = global.fetch;
let now = Date.parse('2030-12-21T09:00:00+03:00');
const days = Array.from({ length: 14 }, (_, i) => operationalDay(now, i));
const interval = (startMinute: number) => ({ courtId, startMinute, durationMinutes: 90 });
type Source = 'VIVA' | 'LUNDA' | 'CUP';
type Position = number | 'missing' | 'cancelled';

function fixture(date: string, source: Source, position: Position, key: string) {
  const present = position !== 'missing', cancelled = position === 'cancelled';
  const time = interval(typeof position === 'number' ? position : 720);
  const slot = { ...time, kind: 'rental' as const };
  const observations = source === 'VIVA' && present ? [{ key, slot: cancelled ? null : slot }] : [];
  const bookings = source === 'LUNDA' && present ? [{
    key, cancelled, slots: cancelled ? [] : [{ ...time, date, technical: false }]
  }] : [];
  const local: ScheduleOccurrence[] = source === 'CUP' && present ? [{
    ...time, date, id: key, source, stationId: 'Zavidovo', type: 'COURT_RENTAL',
    status: cancelled ? 'CANCELLED' : 'CONFIRMED', paymentStatus: 'FREE',
    participants: 0, capacity: null, title: 'Test', notes: null, cancellationReason: null, meta: null,
    version: 1, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    createdBy: 'fixture', updatedBy: 'fixture'
  }] : [];
  return { observations, local, bookings };
}

function cycle(source: Source) {
  const file = join(root, source + '.sqlite');
  prepareSimulation(file, binding);
  let registry = new SimulationRegistry(file, binding);
  const targets = source === 'CUP' ? ['LUNDA', 'VIVA'] : [source === 'VIVA' ? 'LUNDA' : 'VIVA'];
  try {
    for (const [index, date] of days.entries()) {
      const key = (index + 1).toString(16).padStart(64, '0');
      const view = () => registry.view(date, 'tester');
      function ingest(position: Position) {
        const { observations, local, bookings } = fixture(date, source, position, key);
        const snapshot = {
          checkedAt: new Date(++now).toISOString(), closures: [], unverifiedCourts: [],
          slots: observations.flatMap(o => o.slot ? [o.slot] : []),
          offers: [interval(720), interval(840)]
        };
        assert(registry.ingest(date, { observations, snapshot }, local, bookings));
        const result = view();
        assert.equal(result.connection.dispatch, 'DISABLED');
        assert.equal(result.connection.complete, false);
        assert.equal(result.total, 1);
        assert.equal(result.entries[0].source, source);
        return result;
      }
      function verify(position: Position, action: string) {
        const state = ingest(position);
        assert.deepEqual(state.connection.plans.map(p => p.target).sort(), targets);
        assert(state.connection.plans.every(p => p.action === action));
        const entry = state.entries[0];
        assert.equal(entry.status, action === 'REMOVE' ? 'CANCELLED' : 'SIMULATED');
        assert.deepEqual(entry.copies.map(c => c.target).sort(), action === 'REMOVE' ? [] : targets);
        for (const copy of entry.copies) {
          assert(copy.current && copy.date === date && copy.courtId === courtId);
          assert.equal(copy.startMinute, position);
          assert.equal(copy.durationMinutes, 90);
        }
        return entry.id;
      }
      const id = verify(720, 'BLOCK');
      const original = view();
      assert.equal(verify(720, 'BLOCK'), id);
      assert.deepEqual(view().journal, original.journal);
      assert.deepEqual(view().connection.plans, original.connection.plans);
      assert.equal(verify(840, 'MOVE'), id);
      const moved = view();
      registry.close();
      registry = new SimulationRegistry(file, binding);
      assert.deepEqual(view(), moved);
      const missing = ingest('missing');
      assert.equal(missing.entries[0].status, 'MISSING');
      assert.deepEqual(missing.entries[0].copies, moved.entries[0].copies);
      assert.deepEqual(missing.connection.plans, []);
      assert.equal(verify('cancelled', 'REMOVE'), id);
    }
  } finally { registry.close(); }
}

// A technical block must never return as a new sale in the opposite direction.
function exclusions() {
  const file = join(root, 'exclusions.sqlite');
  prepareSimulation(file, binding);
  const registry = new SimulationRegistry(file, binding);
  try {
    for (const [i, date] of days.entries()) {
      const key = (100 + i).toString(16).padStart(64, '0');
      const viva = fixture(date, 'VIVA', 720, key);
      const lunda = fixture(date, 'LUNDA', i % 2 ? 750 : 720, key);
      const snapshot = () => ({
        checkedAt: new Date(++now).toISOString(), closures: [], unverifiedCourts: [],
        slots: viva.observations.flatMap(o => o.slot ? [o.slot] : []),
        offers: [interval(720), interval(750)]
      });
      const view = () => registry.view(date, 'tester');
      const { observations } = viva;
      const { bookings } = lunda;
      const stale = { ...snapshot(), checkedAt: new Date(now - 61000).toISOString() };
      assert.throws(() => registry.ingest(date, { observations, snapshot: stale }, [], bookings));
      assert.equal(view().ready, false);
      assert.equal(view().total, 0);
      if (i < 10) {
        const firstViva = i % 4 < 2;
        const first = firstViva ? snapshot() : { ...snapshot(), slots: [] };
        registry.ingest(date, { observations: firstViva ? observations : [], snapshot: first },
          [], firstViva ? [] : bookings);
        const before = view();
        assert.equal(before.connection.plans.length, 1);
        registry.ingest(date, { observations, snapshot: snapshot() }, [], bookings);
        const conflict = view();
        assert.equal(conflict.total, 2);
        assert(conflict.entries.every(e => e.status === 'CONFLICT'));
        assert.equal(conflict.entries.flatMap(e => e.copies).length, 1);
        assert.equal(conflict.journal.filter(e => e.action === 'BLOCK').length, 1);
      } else {
        const frame = {
          ...snapshot(), slots: [],
          closures: i === 10 ? [{ ...interval(720), kind: 'closure' as const }] : [],
          unverifiedCourts: i === 11 ? [courtId] : []
        };
        bookings[0].slots[0].technical = i >= 12;
        registry.ingest(date, { observations: [], snapshot: frame }, [], bookings);
        const row = view().entries[0];
        assert.equal(row.status, i === 10 ? 'CONFLICT' : 'REVIEW');
        assert.equal(row.copies.length, 0);
      }
      assert.equal(view().connection.dispatch, 'DISABLED');
      assert.deepEqual(view().connection.plans, []);
    }
  } finally { registry.close(); }
}

try {
  Date.now = () => now;
  global.fetch = async () => { throw Error('Network disabled for court pilot'); };
  assert.equal(days[13], '2031-01-03');
  for (const source of ['VIVA', 'LUNDA', 'CUP'] as const) cycle(source);
  exclusions();
  console.log('Court 1: 14 Moscow days x 3 sources, dispatch disabled, OK');
} finally {
  Date.now = clock;
  global.fetch = transport;
  rmSync(root, { recursive: true, force: true });
}
