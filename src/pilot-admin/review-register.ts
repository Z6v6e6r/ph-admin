import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { uuid } from '../pilot-desk/shift';
import { ensureReport } from '../pilot-reports/report';
import type { ReportScope } from '../pilot-reports/report-service';
import { readAcceptedTestReceipt } from './review-journal';
import { connect, identity, pathFor, requireActiveReviewFile, type Database } from './review-storage';
import { validateReviewerAssignment, type ReviewQuery, type TestReviewerSource } from './review-verifier';
import { validReviewDecision, type ReviewDecision, type ReviewReceipt } from './review-workplace';

export type ReviewRegisterLocation = Readonly<{
  environment: 'test'; directory: string; identity: string;
  journal: Parameters<typeof readAcceptedTestReceipt>[0];
}>;
type Row = ReviewQuery & Readonly<{
  journalId: string; reviewerId: string; validFrom: string; expiresAt: string; revokedAt: string | null;
  decisionId: string | null; outcome: ReviewDecision['outcome'] | null; decidedAt: string | null;
}>;
type Reference = Omit<ReviewQuery, 'grantId'>;
export interface ReviewDirectory {
  environment: 'test';
  // Server-bound staff records and a live, synchronous check of the exact source
  // revision. Neither value can be supplied by the employee's request.
  staff(reviewerId: string): ReportScope | null;
  currentTask(receipt: ReviewReceipt): boolean;
}

const fileFor = (directory: string) => pathFor(directory, 'cup-review-register.sqlite');

// One private, disposable register per test. It never shares a schema or tables
// with the operator journal. No creation on startup or fallback on read failure.
export function prepareTestReviewRegister(directory: string, origin: Omit<ReviewRegisterLocation['journal'], 'identity'>): ReviewRegisterLocation {
  const { journalId, directory: source, environment } = origin;
  ensureReport(environment === 'test' && uuid(journalId) && directory !== source, 'REPORT_FORBIDDEN');
  const sourceIdentity = identity(pathFor(source));
  const original = connect(pathFor(source), true);
  try { requireActiveReviewFile(original); } finally { original.close(); }
  const file = fileFor(directory);
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const db = connect(file);
  try {
    db.exec(`CREATE TABLE assignments (
      key TEXT PRIMARY KEY, receiptId TEXT UNIQUE NOT NULL, section TEXT NOT NULL,
      journalId TEXT NOT NULL, grantId TEXT UNIQUE NOT NULL, reviewerId TEXT NOT NULL,
      validFrom TEXT NOT NULL, expiresAt TEXT NOT NULL, revokedAt TEXT,
      decisionId TEXT UNIQUE, outcome TEXT CHECK(outcome IN ('resolved','rejected')), decidedAt TEXT,
      CHECK((decisionId IS NULL) = (outcome IS NULL) AND (outcome IS NULL) = (decidedAt IS NULL))
    ) STRICT;
    PRAGMA user_version=1;`);
  } finally { db.close(); }
  return Object.freeze({ environment, directory, identity: identity(file),
    journal: Object.freeze({ directory: source, journalId, environment, identity: sourceIdentity }) });
}

function register<T>(location: ReviewRegisterLocation, writable: boolean, action: (db: Database) => T): T {
  const file = fileFor(location.directory);
  const check = () => ensureReport(location.environment === 'test' && location.journal.environment === 'test' &&
    fileFor(location.directory) === file && identity(file) === location.identity &&
    identity(pathFor(location.journal.directory)) === location.journal.identity, 'REPORT_UNAVAILABLE');
  check();
  const db = connect(file, !writable);
  try {
    db.exec(writable ? 'BEGIN IMMEDIATE' : 'BEGIN');
    check();
    requireActiveReviewFile(db, location.journal.generation);
    ensureReport(db.prepare('PRAGMA user_version').get<{ user_version: number }>()?.user_version === 1,
      'REPORT_UNAVAILABLE');
    const result = action(db);
    check();
    db.exec('COMMIT');
    return result;
  } finally { db.close(); } // an unfinished transaction rolls back
}

function fetchRow(db: Database, query: Reference, journalId: string) {
  const row = db.prepare('SELECT * FROM assignments WHERE key=?').get<Row>(query.key);
  ensureReport(row && row.journalId === journalId && row.receiptId === query.receiptId &&
    row.section === query.section && row.key === query.key &&
    (!('grantId' in query) || row.grantId === query.grantId), 'REPORT_FORBIDDEN');
  return row;
}

function authorized(location: ReviewRegisterLocation, directory: ReviewDirectory, row: Row, clock: () => number,
  session?: () => ReportScope | null) {
  const receipt = readAcceptedTestReceipt(location.journal, row.key, clock);
  ensureReport(directory.environment === 'test' && row.revokedAt === null &&
    receipt.receiptId === row.receiptId && receipt.section === row.section &&
    Date.parse(row.validFrom) >= Date.parse(receipt.acceptedAt) &&
    directory.currentTask(receipt) === true, 'REPORT_RECHECK');
  const { key, receiptId, section, grantId, validFrom, expiresAt } = row;
  const scope = directory.staff(row.reviewerId);
  ensureReport(scope && scope.user.id === row.reviewerId, 'REPORT_FORBIDDEN');
  const grant = { key, receiptId, section, grantId, validFrom, expiresAt, scope,
    environment: 'test' as const, purpose: 'review.decision' as const };
  validateReviewerAssignment(grant, receipt, clock());
  if (session) {
    const employee = session();
    ensureReport(employee && employee.user.id === row.reviewerId, 'REPORT_FORBIDDEN');
    validateReviewerAssignment({ ...grant, scope: employee }, receipt, clock());
  }
  const decision = row.outcome === null ? null : Object.freeze({ key, receiptId, reviewerId: row.reviewerId,
    outcome: row.outcome, decisionId: row.decisionId!, decidedAt: row.decidedAt! });
  ensureReport(!decision || (validReviewDecision(decision, receipt, clock()) &&
    Date.parse(decision.decidedAt) >= Date.parse(validFrom)), 'REPORT_UNAVAILABLE');
  return { grant, receipt, decision };
}

// Keep these functions in the dispatcher's private process. Neither test page
// gets assignment, revocation or arbitrary employee selection capabilities.
export function testReviewDispatcher(location: ReviewRegisterLocation, directory: ReviewDirectory,
  mayDispatch: (receipt: ReviewReceipt, reviewerId: string, action: 'assign' | 'revoke') => boolean,
  clock = Date.now) {
  function assign(key: string, reviewerId: string, expiresAt: string): ReviewQuery {
    return register(location, true, db => {
      const receipt = readAcceptedTestReceipt(location.journal, key, clock);
      const { receiptId, section } = receipt;
      const allow = () => ensureReport(uuid(reviewerId) && mayDispatch(receipt, reviewerId, 'assign') === true,
        'REPORT_FORBIDDEN');
      allow();
      db.prepare(`INSERT INTO assignments (key,receiptId,section,journalId,grantId,reviewerId,validFrom,expiresAt)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING`)
        .run(key, receiptId, section, location.journal.journalId, randomUUID(), reviewerId,
          new Date(clock()).toISOString(), expiresAt);
      const row = fetchRow(db, { key, receiptId, section }, location.journal.journalId);
      ensureReport(row.reviewerId === reviewerId && row.expiresAt === expiresAt, 'REPORT_RECHECK');
      authorized(location, directory, row, clock);
      allow();
      return Object.freeze({ key, receiptId, section, grantId: row.grantId });
    });
  }
  function revoke(query: ReviewQuery) {
    register(location, true, db => {
      const row = fetchRow(db, query, location.journal.journalId);
      const receipt = readAcceptedTestReceipt(location.journal, row.key, clock);
      const allow = () => ensureReport(directory.environment === 'test' && receipt.receiptId === row.receiptId &&
        row.grantId === query.grantId && mayDispatch(receipt, row.reviewerId, 'revoke') === true, 'REPORT_FORBIDDEN');
      allow();
      db.prepare('UPDATE assignments SET revokedAt=? WHERE grantId=? AND revokedAt IS NULL')
        .run(new Date(clock()).toISOString(), row.grantId);
      allow();
    });
  }
  return Object.freeze({ assign, revoke });
}

// Bind one immutable assignment and one server-side reviewer session. BEGIN
// IMMEDIATE serializes rival outcomes. Lost replies are recovered via read().
export function testReviewDesk(location: ReviewRegisterLocation, directory: ReviewDirectory, query: ReviewQuery,
  session: () => ReportScope | null, clock = Date.now) {
  const target = Object.freeze({ ...query });
  ensureReport(uuid(target.grantId) && typeof session === 'function', 'REPORT_FORBIDDEN');
  function run(outcome?: ReviewDecision['outcome']) {
    return register(location, outcome !== undefined, db => {
      function current() {
        const row = fetchRow(db, target, location.journal.journalId);
        return authorized(location, directory, row, clock, session);
      }
      const initial = current();
      if (outcome !== undefined && !initial.decision) {
        db.prepare(`UPDATE assignments SET decisionId=?, outcome=?, decidedAt=?
          WHERE grantId=? AND revokedAt IS NULL AND decisionId IS NULL`)
          .run(randomUUID(), outcome, new Date(clock()).toISOString(), target.grantId);
      }
      const { decision, receipt } = current();
      ensureReport(outcome === undefined || decision?.outcome === outcome, 'REPORT_RECHECK');
      return Object.freeze({ ref: receipt.ref, section: receipt.section,
        status: decision?.outcome ?? 'pending' as const });
    });
  }
  return Object.freeze({
    read: () => run(),
    decide(...args: [ReviewDecision['outcome']]) {
      ensureReport(args.length === 1 && (args[0] === 'resolved' || args[0] === 'rejected'), 'REPORT_INVALID');
      return run(args[0]);
    }
  });
}

// The operator gets this read-only port, never the dispatcher's or reviewer's methods.
export function testReviewSource(location: ReviewRegisterLocation, directory: ReviewDirectory, clock = Date.now): TestReviewerSource {
  function read(reference: Reference) {
    return register(location, false, db => authorized(location, directory,
      fetchRow(db, reference, location.journal.journalId), clock));
  }
  return Object.freeze({
    environment: 'test',
    current(reference) {
      try { return read(reference).grant; } catch { return null; }
    },
    async lookup(query) {
      const { grant, decision } = read(query);
      ensureReport(query.grantId === grant.grantId, 'REPORT_FORBIDDEN');
      return { key: grant.key, section: grant.section, receiptId: grant.receiptId, grantId: grant.grantId,
        complete: true, decisions: decision ? [decision] : [] };
    }
  } satisfies TestReviewerSource);
}
