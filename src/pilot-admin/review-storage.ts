import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { ensureReport } from '../pilot-reports/report';

// Node 22.13+ test host only, lazy-loaded like the isolated scheduling desk.
// No connection to the application database, network listener or startup hook.
export type Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    get<T>(...args: string[]): T | undefined;
    all<T>(): T[];
    run(...args: string[]): unknown;
  };
  close(): void;
};

export function pathFor(directory: string, name: 'cup-review.sqlite' | 'cup-review-register.sqlite' | 'cup-review-custody.sqlite' = 'cup-review.sqlite') {
  const stat = lstatSync(directory);
  ensureReport(isAbsolute(directory) && realpathSync(directory) === directory &&
    stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), 'REPORT_FORBIDDEN');
  return join(directory, name);
}

export function identity(file: string) {
  const stat = lstatSync(file, { bigint: true });
  ensureReport(stat.isFile() && stat.nlink === 1n && Number(stat.uid) === process.getuid?.() &&
    (stat.mode & 0o077n) === 0n, 'REPORT_FORBIDDEN');
  return `${stat.dev}/${stat.ino}`;
}

export function connect(file: string, readOnly = false): Database {
  const db: Database = new (require('node:sqlite').DatabaseSync)(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
    return db;
  } catch (error) { db.close(); throw error; }
}

// The application_id header is unused (zero) in original test files. Never
// change user_version or tables. A closed source and its copies deny normal use.
export function reviewFileState(generation: number, phase: 'active' | 'sealed' | 'retired' | 'isolated' | 'standby') {
  ensureReport(Number.isInteger(generation) && generation >= 0 && generation <= 0xffffff,
    'REPORT_UNAVAILABLE');
  if (generation === 0 && phase === 'active') return 0;
  return { active: 0x41000000, sealed: 0x42000000, retired: 0x43000000,
    isolated: 0x44000000, standby: 0x45000000 }[phase] + generation;
}

export function requireActiveReviewFile(db: Database, generation = 0) {
  ensureReport(db.prepare('PRAGMA main.application_id').get<{ application_id: number }>()?.application_id ===
    reviewFileState(generation, 'active'), 'REPORT_UNAVAILABLE');
}
