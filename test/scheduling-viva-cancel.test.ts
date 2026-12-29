import * as assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VivaAdminService, ZAVIDOVO_STUDIO_ID as studioId } from '../src/integrations/viva/viva-admin.service';
import { VivaRequestGovernorService } from '../src/integrations/viva/viva-request-governor.service';
import { mirrorRoom, ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import { mirrorDays, openZavidovoMirror, prepareZavidovoMirror } from '../src/scheduling/zavidovo-mirror';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'viva-cancel-'));
const RealDate = Date, timer = global.setTimeout;
const start = Date.parse('2030-12-29T10:00:00+03:00');
const days = mirrorDays(start), date = days[1], last = days[13];
const courts = Array.from({length: 6}, (_, i) => 'fixture-' + (i + 1));
let now = start;

async function scenario(court: number, mode: string) {
  now = start;
  const settings = { mode: 'ZAVIDOVO_MIRROR' as const, file: join(root, mode + court),
    apiKey: 'fixture', courts };
  const writes: string[] = [], requests: string[] = [], reads: string[] = [];
  const roomId = mirrorRoom('court-' + court);
  let cancelled = false, sourceReads = 0, latest = 0, locked = false;
  let sent = 0, vivaBefore = 0, lundaBefore = 0;
  let hold: Record<string, unknown> | undefined;
  const hit = (op: string, d: string) => {
    assert.ok(now - latest >= 500, 'shared Viva pacing');
    latest = now;
    reads.push(op + '/' + d);
    now += 100;
  };
  const row = (d: string, id = 'exercise') => ({ id, studioId, roomId, date: d,
    timeFrom: '14:00', timeTo: '15:00', status: 'ACTIVE' });
  const reader = Object.assign(Object.create(VivaAdminService.prototype), {
    async scheduleExercisesReader(signal: AbortSignal, pub: boolean) {
      return async (d: string, page: number) => {
        signal.throwIfAborted();
        hit(pub ? 'public' : 'admin', d);
        if (d === date) {
          if (!pub) sourceReads++;
          if (!cancelled || (mode === 'restored' && sourceReads > 1)) return [row(d)];
          if (mode === 'missing') return [];
          const stopped = {id: 'exercise', studioId, date: d, canceled: true};
          if (mode === 'source-conflict' && sourceReads === 2) {
            const active = {...row(d, pub ? 'exercise' : 'different'), timeFrom: '16:00', timeTo: '17:00'};
            return pub ? [active] : [stopped, active];
          }
          if (pub) return [];
          if (mode === 'flags') return [{...stopped, isCanceled: false}];
          if (mode === 'status') return [{...stopped, canceled: undefined, status: ['CANCELLED']}];
          return [stopped];
        }
        if (d === last && cancelled) {
          if (mode === 'duplicate') return [{...row(d), roomId: mirrorRoom('court-6')}];
          if (mode === 'also-cancelled') return [{id: 'exercise', studioId, date: d, canceled: true}];
          if (mode === 'public-id') return [row(d, pub ? 'exercise' : 'other')];
          if (mode === 'public-extra' && pub) return [row(d, 'other')];
          if (mode === 'malformed') return {content: [], totalPages: 1, totalElements: 1};
          if (mode === 'offline') throw new Error('offline');
          if (mode === 'late' && !pub) now += 90000;
          if (mode === 'page-two' && !pub) return {number: page, totalPages: 2, totalElements: 2,
            content: [row(d, page ? 'exercise' : 'other')]};
        }
        return [];
      };
    },
    async scheduleBreaks(_: string, d: string) { hit('breaks', d); return []; },
    async scheduleRentalTimes(d: string, format: string) {
      hit(format, d);
      return {byTrainer: {NO_TRAINER: {slots: []}}};
    }
  });
  const schedule = new ZavidovoSchedule(reader, new VivaRequestGovernorService());
  const viva = mode === 'legacy' ? {simulationDay: schedule.simulationDay.bind(schedule)} : schedule;
  const store = Object.assign(new MongoSchedulingStore(), {
    async withDayLocks<T>(keys: string[], fn: () => Promise<T>) {
      assert.deepEqual(keys, ['Zavidovo:' + date]);
      locked = true;
      try { return await fn(); } finally { locked = false; }
    },
    async governLunda() { now += 400; },
    async listByDay() {
      return locked && cancelled && mode === 'race' ? [{stationId: 'Zavidovo', date,
        courtId: 'court-' + court, startMinute: 840, durationMinutes: 60, status: 'CONFIRMED'}] : [];
    }
  });
  const transport: typeof fetch = async (target, options) => {
    const url = new URL(String(target)), op = url.pathname.split('/').pop()!;
    const response = (result: unknown) => Response.json({result});
    requests.push(op);
    if (options?.method === 'POST') {
      assert.ok(locked);
      const {parameters} = JSON.parse(String(options.body));
      writes.push(op);
      if (op === 'create') {
        hold = {...parameters, uid: 'owned', updatedAt: new Date().toISOString(), status: 'NOT_PAID',
          totalPrice: 0, payedSum: 0, forSplitGame: false, customer: {name: 'fixture', phone: 'synthetic'}};
        return response(hold);
      }
      assert.equal(op, 'cancel');
      assert.equal(parameters.uid, 'owned');
      sent = now; vivaBefore = reads.length; lundaBefore = requests.length;
      const prior = hold; hold = undefined;
      return response(prior);
    }
    if (op === 'courts') return response(courts.map((uid, i) => ({uid, number: i + 1, active: true,
      name: i === 5 ? 'Сингл корт №1' : 'Корт №' + (i + 1)})));
    if (op === 'bookings') return response({items: hold ? [hold] : [], hasNext: false});
    assert.equal(op, 'load');
    if (hold && (url.searchParams.get('uid') === hold.uid ||
        url.searchParams.get('externalId') === hold.externalId)) return response(hold);
    return new Response(null, {status: 404});
  };
  prepareZavidovoMirror(settings);
  const proto = require('node:sqlite').DatabaseSync.prototype;
  const exec = proto.exec;
  const begins = Date.parse(date + 'T14:00:00+03:00');
  let committing = false, rejectCommit = mode === 'storage';
  const worker = openZavidovoMirror(settings, {store, viva, rollingDateMoves: true, transport,
    admin: VivaAdminService.zavidovoBreakWorker('ZAVIDOVO_MIRROR'), authorize: op => {
      if (op.action === 'REMOVE') {
        if (mode === 'authorization') now = begins;
        if (mode === 'commit' || rejectCommit) committing = true;
      }
      return true;
    }});
  try {
    assert.equal(await worker.syncNext(date), 'SYNCED');
    cancelled = true; sourceReads = 0; reads.length = requests.length = 0;
    if (mode === 'authorization' || mode === 'commit') now = begins - 23000;
    if (mode === 'commit' || rejectCommit) proto.exec = function(sql: string) {
      if (committing && rejectCommit && sql === 'COMMIT') {
        committing = rejectCommit = false;
        throw new Error('injected journal failure before commit');
      }
      const result = exec.call(this, sql);
      if (committing && sql === 'COMMIT') { committing = false; now = begins; }
      return result;
    };
    const began = now;
    const state = await worker.syncNext(date);
    assert.equal(worker.pendingDate(), mode === 'commit' ? date : undefined);
    if (mode === 'fast' || mode === 'legacy') {
      assert.equal(state, 'SYNCED');
      assert.deepEqual(writes, ['create', 'cancel']);
      if (mode === 'fast') {
        assert.equal(sourceReads, 3, 'source read, revalidation and independent readback');
        const discovery = reads.slice(7, vivaBefore - 7);
        assert.deepEqual(discovery, days.filter(d => d !== date).flatMap(d => ['admin/' + d, 'public/' + d]));
        assert.equal(vivaBefore, 40);
        assert.ok(sent - began < 25000);
      } else {
        assert.equal(sourceReads, 4, 'legacy discovery reads the source again as the preceding day');
        assert.equal(vivaBefore, 105);
      }
    } else {
      assert.deepEqual(writes, ['create'], mode);
      assert.ok(hold);
      if (mode === 'storage') {
        assert.equal(state, 'UNAVAILABLE');
        assert.equal(rejectCommit, false);
        const beforeRetry = reads.length;
        assert.equal(await worker.syncNext(date), 'SYNCED');
        assert.equal(vivaBefore - beforeRetry, 40, 'recheck everything after a failed journal transaction');
        assert.deepEqual(writes, ['create', 'cancel']);
        assert.equal(worker.pendingDate(), undefined);
      } else if (mode === 'commit') {
        assert.equal(state, 'UNKNOWN');
        assert.equal(await worker.syncNext(date, true), 'UNKNOWN');
        assert.deepEqual(writes, ['create']);
      } else {
        const invalid = ['offline', 'late', 'malformed', 'public-extra', 'source-conflict',
          'flags', 'status', 'authorization'].includes(mode);
        assert.equal(state, invalid ? 'UNAVAILABLE' : mode === 'race' ? 'CONFLICT' :
          mode === 'restored' ? 'CURRENT' : 'REVIEW', mode);
      }
      if (mode === 'commit' || mode === 'authorization') assert.equal(now, begins);
      if (mode === 'source-conflict') assert.equal(sourceReads, 2);
      if (mode === 'missing') assert.ok(reads.includes('breaks/' + last), 'full move search retained');
    }
    return {duration: sent - began, lundaBefore, all: requests};
  } finally { proto.exec = exec; worker.close(); }
}

async function run() {
  global.Date = new Proxy(RealDate, {
    construct(target, args) { return Reflect.construct(target, args.length ? args : [now]); },
    get(target, prop) { return prop === 'now' ? () => now : Reflect.get(target, prop); }
  });
  global.setTimeout = ((fn: () => void, ms: number) => {
    if (ms > 500) return timer(fn, ms);
    now += ms;
    return timer(fn, 0);
  }) as typeof setTimeout;
  try {
    const old = await scenario(1, 'legacy');
    for (let court = 1; court <= 6; court++) {
      const current = await scenario(court, 'fast');
      assert.equal(old.duration - current.duration, 32500);
      assert.equal(current.lundaBefore, old.lundaBefore);
      assert.deepEqual(current.all, old.all);
    }
    for (const fault of ['duplicate', 'also-cancelled', 'page-two', 'public-id', 'public-extra', 'malformed',
      'offline', 'late', 'missing', 'restored', 'race', 'flags', 'status', 'source-conflict',
      'authorization', 'storage', 'commit']) await scenario(1, fault);
    console.log('Viva cancellation: 6 courts, 13 alternate dates, 65 fewer reads, unchanged Lunda requests OK');
  } finally {
    global.Date = RealDate; global.setTimeout = timer;
    rmSync(root, {recursive: true, force: true});
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
