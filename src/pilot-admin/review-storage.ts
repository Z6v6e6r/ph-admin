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

export function pathFor(directory: string, name: 'cup-review.sqlite' | 'cup-review-register.sqlite' = 'cup-review.sqlite') {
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
