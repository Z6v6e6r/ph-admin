import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { uuid } from '../pilot-desk/shift';
import { ensureReport, validDay } from '../pilot-reports/report';
import { handoffKey, validReviewDecision, type ReviewDecision, type ReviewHandoff,
  type ReviewJournal, type ReviewReceipt } from './review-workplace';

// Node 22.13+ test host only, lazy-loaded like the isolated scheduling desk.
// No connection to the application database, network listener or startup hook.
type Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    get<T>(...args: string[]): T | undefined;
    run(...args: string[]): unknown;
  };
  close(): void;
};
type Location = Readonly<{ directory: string; journalId: string; environment: 'test' }>;
export interface TestReviewAuthority {
  environment: 'test';
  authorized: ReviewJournal['authorized'];
  // Separate authorization for importing and reading independent decisions.
  decisionsAllowed(command: ReviewHandoff, confirm: boolean): boolean;
  // Trusted reader, scoped and time-bounded by the host. Null is confirmed pending.
  readVerified(receipt: ReviewReceipt): Promise<ReviewDecision | null>;
}

function pathFor(directory: string) {
  const stat = lstatSync(directory);
  ensureReport(isAbsolute(directory) && realpathSync(directory) === directory &&
    stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), 'REPORT_FORBIDDEN');
  return join(directory, 'cup-review.sqlite');
}

function identity(file: string) {
  const stat = lstatSync(file, { bigint: true });
  ensureReport(stat.isFile() && stat.nlink === 1n && Number(stat.uid) === process.getuid?.() &&
    (stat.mode & 0o077n) === 0n, 'REPORT_FORBIDDEN');
  return `${stat.dev}/${stat.ino}`;
}

function connect(file: string): Database {
  const db: Database = new (require('node:sqlite').DatabaseSync)(file);
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
    return db;
  } catch (error) { db.close(); throw error; }
}

// The operator retains the returned identity outside the journal. Never prepare on
// startup or on read failure. A missing database must not look like an empty one.
export function prepareTestReviewJournal(directory: string): Location {
  const file = pathFor(directory);
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const db = connect(file);
  const journalId = randomUUID();
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE journal (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE handoffs (
        commandKey TEXT PRIMARY KEY, payload TEXT NOT NULL,
        receiptId TEXT UNIQUE NOT NULL, acceptedAt TEXT NOT NULL,
        UNIQUE (commandKey, receiptId)
      ) STRICT;
      CREATE TABLE decisions (
        commandKey TEXT PRIMARY KEY, receiptId TEXT NOT NULL,
        reviewerId TEXT NOT NULL, decisionId TEXT UNIQUE NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('resolved','rejected')),
        decidedAt TEXT NOT NULL, recordedAt TEXT NOT NULL,
        FOREIGN KEY(commandKey, receiptId) REFERENCES handoffs(commandKey, receiptId)
      ) STRICT;
      PRAGMA user_version=1;`);
    db.prepare('INSERT INTO journal VALUES (?)').run(journalId);
    db.exec('COMMIT');
    return Object.freeze({ directory, journalId, environment: 'test' as const });
  } finally { db.close(); }
}

function payload(command: ReviewHandoff) {
  const { tenantId, stationId, sellerId, day, actorId, section, ref, proof, key, environment } = command;
  ensureReport(environment === 'test' && [tenantId, stationId, sellerId, actorId].every(uuid) &&
    validDay(day) && (section === 'profiles' || section === 'sales') &&
    typeof ref === 'string' && /^[0-9a-f]{12}$/.test(ref) && typeof proof === 'string' &&
    /^[0-9a-f]{64}$/.test(proof) && handoffKey(command, section, ref, proof) === key, 'REPORT_INVALID');
  return JSON.stringify({ tenantId, stationId, sellerId, day, actorId, section, ref, proof, key, environment });
}

export function openTestReviewJournal(location: Location, owner: TestReviewAuthority, clock = Date.now):
    ReviewJournal & { close(): void } {
  const { directory, journalId } = location;
  const { authorized, decisionsAllowed, readVerified } = owner;
  ensureReport(location.environment === 'test' && owner.environment === 'test' && uuid(journalId), 'REPORT_FORBIDDEN');
  const file = pathFor(directory);
  const original = identity(file);
  const db = connect(file);
  function attached() {
    ensureReport(pathFor(directory) === file && identity(file) === original &&
      db.prepare('PRAGMA user_version').get<{ user_version: number }>()?.user_version === 1 &&
      db.prepare('SELECT id FROM journal').get<{ id: string }>()?.id === journalId, 'REPORT_UNAVAILABLE');
  }
  try { attached(); } catch (error) { db.close(); throw error; }

  const allowed: ReviewJournal['authorized'] = (target, section) =>
    owner.environment === 'test' && owner.authorized === authorized && owner.authorized(target, section) === true;

  function check(command: ReviewHandoff) {
    attached();
    ensureReport(Object.isFrozen(command) && allowed(command, command.section), 'REPORT_FORBIDDEN');
    return payload(command);
  }

  function receipt(command: ReviewHandoff): ReviewReceipt | null {
    const expected = check(command);
    const row = db.prepare('SELECT * FROM handoffs WHERE commandKey=?')
      .get<{ receiptId: string; acceptedAt: string; payload: string }>(command.key);
    if (!row) return null;
    const { receiptId, acceptedAt } = row;
    ensureReport(row.payload === expected && uuid(receiptId) && Date.parse(acceptedAt) <= clock() &&
      new Date(acceptedAt).toISOString() === acceptedAt, 'REPORT_UNAVAILABLE');
    return Object.freeze({ ...command, receiptId, acceptedAt, state: 'accepted' as const });
  }

  // Never hold the write lock across async owner reads. Recheck the live grant
  // inside the transaction, including after any wait for another process.
  function write(guard: () => void, insert: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      guard();
      insert();
      guard();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function outcome(row: ReviewReceipt): ReviewDecision | null {
    const result = db.prepare(`SELECT commandKey AS key, receiptId, decisionId, reviewerId, outcome, decidedAt
      FROM decisions WHERE commandKey=?`).get<ReviewDecision>(row.key);
    if (!result) return null;
    ensureReport(validReviewDecision(result, row, clock()), 'REPORT_UNAVAILABLE');
    return Object.freeze({ ...result });
  }

  function decisionAllowed(command: ReviewHandoff, confirm: boolean) {
    return owner.environment === 'test' && owner.decisionsAllowed === decisionsAllowed &&
      owner.readVerified === readVerified && owner.decisionsAllowed(command, false) === true &&
      (!confirm || owner.decisionsAllowed(command, true) === true);
  }

  return Object.freeze({
    environment: 'test',
    authorized: allowed,
    decisionAllowed,
    async lookup(command) { return receipt(command); },
    async acceptOnce(command, verify, guard) {
      ensureReport(typeof guard === 'function', 'REPORT_FORBIDDEN');
      const body = check(command);
      await verify();
      write(() => { guard(); check(command); }, () => {
        db.prepare(`INSERT INTO handoffs VALUES (?,?,?,?) ON CONFLICT(commandKey) DO NOTHING`)
          .run(command.key, body, randomUUID(), new Date(clock()).toISOString());
        ensureReport(receipt(command), 'REPORT_UNAVAILABLE');
      });
    },
    async decision(command, confirm, guard, verify) {
      function current() {
        guard();
        check(command);
        ensureReport(decisionAllowed(command, confirm), 'REPORT_FORBIDDEN');
      }
      current();
      const prior = receipt(command);
      ensureReport(prior, 'REPORT_RECHECK');
      const recorded = outcome(prior);
      if (recorded || !confirm) return recorded;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let response: ReviewDecision | null;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('REVIEW_TIMEOUT')), 4000);
        });
        response = await Promise.race([owner.readVerified(prior), deadline]);
      } finally {
        clearTimeout(timeout);
        current();
      }
      if (verify) {
        await verify();
        current();
      }
      if (response === null) return outcome(prior);
      const decision = { ...response };
      ensureReport(validReviewDecision(decision, prior, clock()), 'REPORT_UNAVAILABLE');
      write(current, () => {
        const accepted = receipt(command);
        ensureReport(accepted?.receiptId === prior.receiptId, 'REPORT_RECHECK');
        db.prepare(`INSERT INTO decisions VALUES (?,?,?,?,?,?,?) ON CONFLICT(commandKey) DO NOTHING`)
          .run(command.key, prior.receiptId, decision.reviewerId, decision.decisionId,
            decision.outcome, decision.decidedAt, new Date(clock()).toISOString());
        const saved = outcome(accepted);
        ensureReport(saved && saved.decisionId === decision.decisionId && saved.reviewerId === decision.reviewerId &&
          saved.outcome === decision.outcome && saved.decidedAt === decision.decidedAt, 'REPORT_RECHECK');
      });
      current();
      const saved = outcome(prior);
      ensureReport(saved, 'REPORT_UNAVAILABLE');
      return saved;
    },
    close() { db.close(); }
  } satisfies ReviewJournal & { close(): void });
}
