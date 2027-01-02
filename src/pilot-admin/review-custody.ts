import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { uuid } from '../pilot-desk/shift';
import { ensureReport } from '../pilot-reports/report';
import type { ReviewRegisterLocation } from './review-register';
import { connect, identity, pathFor, type Database } from './review-storage';

export type FilePin = Readonly<{ directory: string; identity: string }>;
export type Destination = Readonly<FilePin & { journal: FilePin }>;
export type Reserve = Readonly<{
  source: ReviewRegisterLocation; ownerId: string; leaseId: string; generation: number;
  journalDigest: string; trustedDigest: string; backup: Destination; custody: FilePin;
}>;
export type IsolationProof = Readonly<{
  environment: 'test'; purpose: 'review.isolation'; isolated: true; ownerId: string;
  journalId: string; leaseId: string; generation: number; latestDigest: string;
  proofId: string; observedAt: number; validUntil: number;
}>;

// One private, independent custodian file per prepared recovery. Its identity
// must be retained outside the archive. Never initialize on a read failure.
export function prepareTestReviewCustody(directory: string): FilePin {
  const file = pathFor(directory, 'cup-review-custody.sqlite');
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const db = connect(file);
  try {
    db.exec(`CREATE TABLE reserve (
      slot INTEGER PRIMARY KEY CHECK(slot=1), binding TEXT NOT NULL, armedAt INTEGER NOT NULL,
      destination TEXT, proofId TEXT, CHECK((destination IS NULL) = (proofId IS NULL))
    ) STRICT;
    PRAGMA user_version=1;`);
  } finally { db.close(); }
  return Object.freeze({ directory, identity: identity(file) });
}

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const pins = (pair: Destination) => [pair.journal.directory, pair.journal.identity, pair.directory, pair.identity];
type Entry = { binding: string; armedAt: number; destination: string | null; proofId: string | null };

// Called only inside the same BEGIN IMMEDIATE that protects the two pairs.
// Device/inode pins reject a substituted custodian file. The independent
// owner must separately prevent rollback of the contents in the same file.
export function reserveEntry(db: Database, grant: Reserve) {
  const { source, backup, custody, ownerId, leaseId, generation, journalDigest, trustedDigest } = grant;
  const binding = digest(['review.reserve.v1', ownerId, leaseId, generation, source.journal.journalId,
    pins(source), pins(backup), custody.directory, custody.identity, journalDigest, trustedDigest]);
  const check = db.prepare('PRAGMA custody.integrity_check').all<{ integrity_check: string }>();
  ensureReport(db.prepare('PRAGMA custody.user_version').get<{ user_version: number }>()?.user_version === 1 &&
    check.length === 1 && check[0].integrity_check === 'ok' &&
    !db.prepare("SELECT 1 FROM custody.sqlite_schema WHERE type <> 'table' OR name <> 'reserve' LIMIT 1").get(),
    'REPORT_UNAVAILABLE');
  function read() {
    const row = db.prepare('SELECT * FROM custody.reserve WHERE slot=1').get<Entry>();
    ensureReport(!row || (row.binding === binding && Number.isSafeInteger(row.armedAt)), 'REPORT_RECHECK');
    return row;
  }
  return {
    existing: read(),
    arm(now: number) {
      db.prepare('INSERT INTO custody.reserve (slot,binding,armedAt) VALUES (1,?,?)').run(binding, String(now));
      ensureReport(read()?.armedAt === now, 'REPORT_RECHECK');
    },
    claim(destination: Destination, proof: IsolationProof, now: number) {
      const row = read();
      ensureReport(row && proof.environment === 'test' && proof.purpose === 'review.isolation' &&
        proof.isolated === true && proof.ownerId === ownerId && proof.journalId === source.journal.journalId &&
        proof.leaseId === leaseId && proof.generation === generation && proof.latestDigest === trustedDigest &&
        uuid(proof.proofId) && Number.isSafeInteger(proof.observedAt) && Number.isSafeInteger(proof.validUntil) &&
        row.armedAt <= proof.observedAt && proof.observedAt <= now && now < proof.validUntil, 'REPORT_FORBIDDEN');
      const target = digest([binding, pins(destination)]);
      if (row.destination === null) {
        db.prepare('UPDATE custody.reserve SET destination=?, proofId=? WHERE slot=1 AND destination IS NULL')
          .run(target, proof.proofId);
      }
      const saved = read();
      ensureReport(saved?.destination === target && uuid(saved.proofId), 'REPORT_RECHECK');
    }
  };
}
