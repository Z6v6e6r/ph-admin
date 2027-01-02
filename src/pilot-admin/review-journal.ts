import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { connect, identity, pathFor, requireActiveReviewFile, type Database } from './review-storage';
import { bindTestReviewer, type TestReviewerSource } from './review-verifier';
import { uuid } from '../pilot-desk/shift';
import { ensureReport, validDay } from '../pilot-reports/report';
import { handoffKey, validReviewDecision, type ReviewDecision, type ReviewHandoff,
  type ReviewJournal, type ReviewReceipt } from './review-workplace';

type Location = Readonly<{
  directory: string; journalId: string; environment: 'test'; generation?: number; identity?: string;
}>;
export type ReviewCheckpoint = Readonly<{
  journalId: string; version: number; handoffs: number; decisions: number; rowsSha256: string;
}>;
export type ReviewAnchor = Readonly<{ checkpoint: ReviewCheckpoint; trustedDigest: string }>;
type VerifiedJournal = ReviewJournal & { close(): void; exportCheckpoint(): ReviewAnchor };

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function checkpointDigest(value: ReviewCheckpoint) {
  return digest(['review.checkpoint.v1', value.journalId, value.version, value.handoffs,
    value.decisions, value.rowsSha256]);
}

// Single read snapshot. The independently held latest digest must never be
// obtained from a backup being admitted, even if its identity and counts match.
function snapshot(db: Database, journalId: string): ReviewAnchor {
  db.exec('BEGIN');
  try {
    const state = reviewJournalState(db, journalId, 'main');
    db.exec('COMMIT');
    return state;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The pair recovery owner already holds a transaction over both files.
export function reviewJournalState(db: Database, journalId: string, alias: 'main' | 'restored'): ReviewAnchor {
  ensureReport(alias === 'main' || alias === 'restored', 'REPORT_FORBIDDEN');
  const version = db.prepare(`PRAGMA ${alias}.user_version`).get<{ user_version: number }>()?.user_version;
  const ids = db.prepare(`SELECT id FROM ${alias}.journal`).all<{ id: string }>();
  const check = db.prepare(`PRAGMA ${alias}.integrity_check`).all<{ integrity_check: string }>();
  ensureReport(version === 1 && ids.length === 1 && ids[0].id === journalId &&
    check.length === 1 && check[0].integrity_check === 'ok' &&
    db.prepare(`PRAGMA ${alias}.foreign_key_check`).all().length === 0, 'REPORT_UNAVAILABLE');
  const schema = db.prepare(`SELECT type, name, tbl_name, sql FROM ${alias}.sqlite_schema ORDER BY type, name`).all();
  const handoffs = db.prepare(`SELECT * FROM ${alias}.handoffs ORDER BY commandKey`).all();
  const decisions = db.prepare(`SELECT * FROM ${alias}.decisions ORDER BY commandKey`).all();
  const checkpoint = Object.freeze({ journalId, version, handoffs: handoffs.length, decisions: decisions.length,
    rowsSha256: digest([schema, ids, handoffs, decisions]) });
  return Object.freeze({ checkpoint, trustedDigest: checkpointDigest(checkpoint) });
}

export interface TestReviewAuthority {
  environment: 'test';
  authorized: ReviewJournal['authorized'];
  // Separate authorization for importing and reading independent decisions.
  decisionsAllowed(command: ReviewHandoff, confirm: boolean): boolean;
}

// The operator retains the returned identity outside the journal. Never prepare on
// startup or on read failure. A missing database must not look like an empty one.
export function prepareTestReviewJournal(directory: string): Location & { initial: ReviewAnchor } {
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
    return Object.freeze({ directory, journalId, environment: 'test' as const, initial: snapshot(db, journalId) });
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

// Only the trusted test dispatcher and the isolated register use this exact-key
// receipt check. No listing capability is passed to the operator or reviewer.
export function readAcceptedTestReceipt(location: Location & Readonly<{ identity: string }>, key: string, clock: () => number): ReviewReceipt {
  ensureReport(location.environment === 'test' && uuid(location.journalId) && typeof key === 'string' &&
    /^[a-f0-9]{64}$/.test(key), 'REPORT_FORBIDDEN');
  const file = pathFor(location.directory);
  ensureReport(identity(file) === location.identity, 'REPORT_UNAVAILABLE');
  const db = connect(file, true);
  try {
    requireActiveReviewFile(db, location.generation);
    ensureReport(db.prepare('PRAGMA user_version').get<{ user_version: number }>()?.user_version === 1 &&
      db.prepare('SELECT id FROM journal').get<{ id: string }>()?.id === location.journalId, 'REPORT_UNAVAILABLE');
    const row = db.prepare('SELECT payload, receiptId, acceptedAt FROM handoffs WHERE commandKey=?')
      .get<{ payload: string; receiptId: string; acceptedAt: string }>(key);
    ensureReport(row && uuid(row.receiptId) && Date.parse(row.acceptedAt) <= clock() &&
      new Date(row.acceptedAt).toISOString() === row.acceptedAt, 'REPORT_RECHECK');
    const command: ReviewHandoff = JSON.parse(row.payload);
    ensureReport(command.key === key && payload(command) === row.payload &&
      pathFor(location.directory) === file && identity(file) === location.identity, 'REPORT_UNAVAILABLE');
    return Object.freeze({ ...command, receiptId: row.receiptId, acceptedAt: row.acceptedAt, state: 'accepted' });
  } finally { db.close(); }
}

export function openTestReviewJournal(location: Location, owner: TestReviewAuthority, clock = Date.now,
  reviewer?: TestReviewerSource):
    ReviewJournal & { close(): void } {
  const journal = connectJournal(location, owner, clock, reviewer);
  const { exportCheckpoint: _export, ...port } = journal;
  return Object.freeze(port);
}

// Only a previously admitted source can export the next checkpoint for this test host.
export function openCheckedReviewJournal(location: Location, owner: TestReviewAuthority,
  expected: ReviewCheckpoint, trustedDigest: string, clock = Date.now, reviewer?: TestReviewerSource): VerifiedJournal {
  ensureReport(expected && expected.journalId === location.journalId && expected.version === 1 &&
    typeof trustedDigest === 'string' && /^[a-f0-9]{64}$/.test(trustedDigest) &&
    checkpointDigest(expected) === trustedDigest, 'REPORT_UNAVAILABLE');
  const journal = connectJournal(location, owner, clock, reviewer);
  try {
    ensureReport(journal.exportCheckpoint().trustedDigest === trustedDigest, 'REPORT_UNAVAILABLE');
    return journal;
  } catch (error) { journal.close(); throw error; }
}

function connectJournal(location: Location, owner: TestReviewAuthority, clock: () => number,
  reviewer?: TestReviewerSource): VerifiedJournal {
  const { directory, journalId, generation = 0, identity: binding } = location;
  const { authorized, decisionsAllowed } = owner;
  // No fallback to an author-provided readVerified or a client-supplied verdict.
  const independent = bindTestReviewer(reviewer === (owner as unknown) ? undefined : reviewer, clock);
  ensureReport(location.environment === 'test' && owner.environment === 'test' && uuid(journalId), 'REPORT_FORBIDDEN');
  const file = pathFor(directory);
  const original = identity(file);
  const db = connect(file);
  function attached() {
    requireActiveReviewFile(db, generation);
    ensureReport(((generation === 0 && binding === undefined) || binding === original) &&
      pathFor(directory) === file && identity(file) === original &&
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
      owner.decisionsAllowed(command, false) === true &&
      (!confirm || (independent.configured() && owner.decisionsAllowed(command, true) === true));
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
      let reviewerCheck: (() => void) | undefined;
      function current() {
        guard();
        check(command);
        ensureReport(decisionAllowed(command, confirm), 'REPORT_FORBIDDEN');
        reviewerCheck?.();
      }
      current();
      const prior = receipt(command);
      ensureReport(prior, 'REPORT_RECHECK');
      const recorded = outcome(prior);
      if (recorded || !confirm) return recorded;
      const lookup = independent.verify(prior);
      reviewerCheck = lookup.check;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let response: ReviewDecision | null;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('REVIEW_TIMEOUT')), 4000);
        });
        response = await Promise.race([lookup.read(), deadline]);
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
    exportCheckpoint() {
      attached();
      const state = snapshot(db, journalId);
      attached();
      return state;
    },
    close() { db.close(); }
  } satisfies VerifiedJournal);
}
