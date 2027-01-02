import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { uuid } from '../pilot-desk/shift';
import { ensureReport } from '../pilot-reports/report';
import { reserveEntry, type Destination, type IsolationProof, type Reserve } from './review-custody';
import { reviewJournalState } from './review-journal';
import type { ReviewRegisterLocation } from './review-register';
import { connect, identity, pathFor, reviewFileState, type Database } from './review-storage';

type Permit = Readonly<{
  environment: 'test'; purpose: 'review.recovery'; ownerId: string; leaseId: string;
  exclusive: true; writersStopped: true; expiresAt: number; generation: number;
  source: ReviewRegisterLocation; journalDigest: string;
} & (
  { action: 'plan' } |
  { action: 'seal'; trustedDigest: string } |
  { action: 'restore'; destination: Destination; trustedDigest: string } |
  { action: 'cancel'; trustedDigest: string } |
  (Reserve & ({ action: 'arm' } | { action: 'failover'; destination: Destination }))
)>;

// Private Node-only composition. The independent custodian authenticates its
// owner, fences writers, keeps the latest generation/digest outside both pairs
// and pins the destination. No field comes from a page or a candidate database.
export interface ReviewRecoveryOwner {
  environment: 'test';
  current(): Permit | null;
  // Obtained independently of the files and permit for every offline promotion.
  isolation?(): IsolationProof | null;
}

type Alias = 'main' | 'registry' | 'restored' | 'candidate' | 'custody';
type Attachment = { alias: Alias; file: string; expected: string };
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function attachments(pin: Destination, original: boolean): Attachment[] {
  return [
    { alias: original ? 'main' : 'restored', file: pathFor(pin.journal.directory), expected: pin.journal.identity },
    { alias: original ? 'registry' : 'candidate', file: pathFor(pin.directory, 'cup-review-register.sqlite'),
      expected: pin.identity }
  ];
}

function state(db: Database, aliases: Attachment[], marker: number) {
  return aliases.every(({ alias }) =>
    db.prepare(`PRAGMA ${alias}.application_id`).get<{ application_id: number }>()?.application_id === marker);
}

function mark(db: Database, aliases: Attachment[], marker: number) {
  for (const { alias } of aliases) db.exec(`PRAGMA ${alias}.application_id=${marker}`);
  ensureReport(state(db, aliases, marker), 'REPORT_UNAVAILABLE');
}

function inspect(db: Database, grant: Permit, original: boolean) {
  const { source, ownerId, generation, leaseId } = grant;
  const journal = original ? 'main' : 'restored';
  const register = original ? 'registry' : 'candidate';
  const anchor = reviewJournalState(db, source.journal.journalId, journal);
  ensureReport(anchor.trustedDigest === grant.journalDigest, 'REPORT_RECHECK');
  const version = db.prepare(`PRAGMA ${register}.user_version`).get<{ user_version: number }>()?.user_version;
  const check = db.prepare(`PRAGMA ${register}.integrity_check`).all<{ integrity_check: string }>();
  const schema = db.prepare(`SELECT type, name, tbl_name, sql FROM ${register}.sqlite_schema ORDER BY type, name`).all();
  ensureReport(version === 1 && check.length === 1 && check[0].integrity_check === 'ok' &&
    db.prepare(`PRAGMA ${register}.foreign_key_check`).all().length === 0 &&
    !db.prepare(`SELECT 1 FROM ${register}.sqlite_schema
      WHERE type NOT IN ('table','index') OR tbl_name <> 'assignments' LIMIT 1`).get() &&
    !db.prepare(`SELECT 1 FROM ${journal}.sqlite_schema
      WHERE type NOT IN ('table','index') OR tbl_name NOT IN ('handoffs','journal','decisions') LIMIT 1`).get(),
    'REPORT_UNAVAILABLE');

  // Retain historical operator-only decisions, unassigned handoffs, pending
  // assignments and decisions awaiting import. Where both sides exist they agree.
  const rows = db.prepare(`SELECT * FROM ${register}.assignments ORDER BY key`)
    .all<{ revokedAt: string | null; decisionId: string | null }>();
  const invalid = db.prepare(`SELECT 1 FROM ${register}.assignments a
    LEFT JOIN ${journal}.handoffs h ON h.commandKey=a.key AND h.receiptId=a.receiptId
    LEFT JOIN ${journal}.decisions d ON d.commandKey=a.key
    WHERE a.journalId <> ? OR h.commandKey IS NULL OR json_extract(h.payload,'$.section') IS NOT a.section
       OR json_extract(h.payload,'$.actorId') = a.reviewerId OR a.reviewerId = ?
       OR (d.commandKey IS NOT NULL AND (d.decisionId IS NOT a.decisionId OR d.reviewerId IS NOT a.reviewerId
         OR d.outcome IS NOT a.outcome OR d.decidedAt IS NOT a.decidedAt)) LIMIT 1`)
    .get(source.journal.journalId, ownerId);
  ensureReport(!invalid && !db.prepare(`SELECT 1 FROM ${journal}.handoffs
    WHERE json_extract(payload,'$.actorId') = ? LIMIT 1`).get(ownerId) &&
    !db.prepare(`SELECT 1 FROM ${journal}.decisions WHERE reviewerId = ? LIMIT 1`).get(ownerId),
    'REPORT_FORBIDDEN');
  const trustedDigest = digest(['review.pair.v1', ownerId, leaseId, generation,
    source.journal.identity, source.identity, anchor.trustedDigest, version, schema, rows]);
  return Object.freeze({ generation, trustedDigest, anchor, assignments: rows.length,
    revoked: rows.filter(row => row.revokedAt !== null).length,
    decisions: rows.filter(row => row.decisionId !== null).length });
}

export function bindTestReviewRecovery(owner: ReviewRecoveryOwner, clock = Date.now) {
  const { current, isolation } = owner;
  function permission(action: Permit['action']) {
    ensureReport(owner.environment === 'test' && typeof current === 'function' && owner.current === current,
      'REPORT_FORBIDDEN');
    const permit = structuredClone(owner.current());
    const now = clock();
    ensureReport(permit && permit.action === action && permit.environment === 'test' &&
      permit.purpose === 'review.recovery' && uuid(permit.ownerId) && uuid(permit.leaseId) &&
      permit.exclusive === true && permit.writersStopped === true &&
      Number.isSafeInteger(now) && Number.isSafeInteger(permit.expiresAt) && now < permit.expiresAt &&
      permit.source.environment === 'test' && permit.source.journal.environment === 'test' &&
      uuid(permit.source.journal.journalId) && permit.generation === (permit.source.journal.generation ?? 0) + 1,
      'REPORT_FORBIDDEN');
    return permit;
  }

  function run(action: Permit['action']) {
    const permit = permission(action);
    const { source, generation } = permit;
    const offline = permit.action === 'failover';
    const reserve = offline || permit.action === 'arm' ? permit : null;
    // In failover, the sealed standby is main. Never open or recreate the missing source.
    const original = attachments(offline ? permit.backup : source, true);
    const copy = permit.action === 'arm' ? attachments(permit.backup, false) :
      permit.action === 'restore' || offline ? attachments(permit.destination, false) : [];
    const files = [...original, ...copy];
    if (reserve) files.push({ alias: 'custody', expected: reserve.custody.identity,
      file: pathFor(reserve.custody.directory, 'cup-review-custody.sqlite') });
    const proof = offline && isolation ? structuredClone(owner.isolation?.()) : null;
    const verify = () => {
      ensureReport(digest(permission(action)) === digest(permit), 'REPORT_FORBIDDEN');
      if (offline) {
        const now = clock();
        ensureReport(proof && owner.isolation === isolation && digest(owner.isolation?.()) === digest(proof) &&
          proof.isolated === true && Number.isSafeInteger(now) && proof.observedAt <= now && now < proof.validUntil,
          'REPORT_FORBIDDEN');
      }
      // pathFor validates each private canonical directory. Two valid files
      // with different names must never share a source or destination folder.
      const parents = files.map(({ file }) => dirname(file));
      if (offline) parents.push(source.journal.directory, source.directory);
      ensureReport(new Set(parents).size === parents.length, 'REPORT_FORBIDDEN');
      const actual = files.map(({ file, expected, alias }) => {
        const name = alias === 'custody' ? 'cup-review-custody.sqlite' :
          alias === 'main' || alias === 'restored' ? 'cup-review.sqlite' : 'cup-review-register.sqlite';
        ensureReport(pathFor(dirname(file), name) === file && identity(file) === expected, 'REPORT_UNAVAILABLE');
        return expected;
      });
      if (offline) actual.push(source.journal.identity, source.identity);
      ensureReport(new Set(actual).size === actual.length &&
        new Set(actual.map(value => value.split('/')[0])).size === 1, 'REPORT_FORBIDDEN');
    };
    verify();
    const db = connect(original[0].file);
    try {
      // One local rollback-journal transaction. Never rely on WAL or a remote
      // writer stopping on demand. A concurrent writer makes admission fail.
      db.exec('PRAGMA busy_timeout=0');
      for (const { alias, file } of files) {
        if (alias !== 'main') db.prepare(`ATTACH DATABASE ? AS ${alias}`).run(file);
        db.exec(`PRAGMA ${alias}.synchronous=FULL`);
      }
      db.exec('BEGIN IMMEDIATE');
      verify();
      for (const { alias } of files) {
        ensureReport(db.prepare(`PRAGMA ${alias}.journal_mode`).get<{ journal_mode: string }>()?.journal_mode ===
          'delete', 'REPORT_UNAVAILABLE');
      }
      const sealed = reviewFileState(generation, 'sealed');
      const previous = reviewFileState(generation - 1, 'active');
      const active = reviewFileState(generation, 'active');
      const retired = reviewFileState(generation, 'retired');
      const checkpoint = inspect(db, permit, true);
      if (permit.action === 'plan') {
        ensureReport(state(db, original, previous), 'REPORT_RECHECK');
      } else {
        ensureReport(checkpoint.trustedDigest === permit.trustedDigest, 'REPORT_RECHECK');
        if (permit.action === 'seal') {
          if (!state(db, original, sealed)) {
            ensureReport(state(db, original, previous), 'REPORT_RECHECK');
            mark(db, original, sealed);
          }
        } else if (permit.action === 'restore' || permit.action === 'arm' || permit.action === 'failover') {
          ensureReport(inspect(db, permit, false).trustedDigest === permit.trustedDigest, 'REPORT_RECHECK');
          const standby = reviewFileState(generation, 'standby');
          if (permit.action === 'arm') {
            const isolated = reviewFileState(generation, 'isolated');
            const receipt = reserveEntry(db, permit);
            if (!receipt.existing) {
              ensureReport(state(db, original, sealed) && state(db, copy, sealed), 'REPORT_RECHECK');
              receipt.arm(clock());
              mark(db, original, isolated);
              mark(db, copy, standby);
            } else {
              ensureReport(!receipt.existing.destination && state(db, original, isolated) &&
                state(db, copy, standby), 'REPORT_RECHECK');
            }
          } else if (permit.action === 'failover') {
            const receipt = reserveEntry(db, permit);
            ensureReport(receipt.existing && proof && state(db, original, standby), 'REPORT_RECHECK');
            const retry = receipt.existing.destination !== null;
            ensureReport(state(db, copy, retry ? active : standby), 'REPORT_RECHECK');
            receipt.claim(permit.destination, proof, clock());
            if (!retry) mark(db, copy, active);
          } else if (!state(db, original, retired) || !state(db, copy, active)) {
            ensureReport(state(db, original, sealed) && state(db, copy, sealed), 'REPORT_RECHECK');
            mark(db, original, retired);
            mark(db, copy, active);
          }
        } else if (!state(db, original, active)) {
          ensureReport(state(db, original, sealed), 'REPORT_RECHECK');
          mark(db, original, active);
        }
      }
      verify();
      db.exec('COMMIT');
      verify();
      const pins = permit.action === 'restore' || offline ? permit.destination : source;
      const location: ReviewRegisterLocation = Object.freeze({ environment: 'test',
        directory: pins.directory, identity: pins.identity, journal: Object.freeze({ environment: 'test',
          directory: pins.journal.directory, identity: pins.journal.identity, generation,
          journalId: source.journal.journalId }) });
      return { checkpoint, location };
    } finally { db.close(); } // Any failure before COMMIT rolls back all markers.
  }
  return Object.freeze({
    plan: () => run('plan').checkpoint,
    seal: () => run('seal').checkpoint,
    restore: () => run('restore'),
    arm: () => run('arm').checkpoint,
    failover: () => run('failover'),
    cancel: () => run('cancel')
  });
}
