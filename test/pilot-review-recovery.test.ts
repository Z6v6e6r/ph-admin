import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openCheckedReviewJournal, prepareTestReviewJournal } from '../src/pilot-admin/review-journal';
import { prepareTestReviewCustody, type Destination, type IsolationProof } from '../src/pilot-admin/review-custody';
import { bindTestReviewRecovery, type ReviewRecoveryOwner } from '../src/pilot-admin/review-recovery';
import { prepareTestReviewRegister, testReviewDesk, testReviewDispatcher, testReviewSource,
  type ReviewDirectory, type ReviewRegisterLocation } from '../src/pilot-admin/review-register';
import { connect, identity, pathFor } from '../src/pilot-admin/review-storage';
import { handoffKey } from '../src/pilot-admin/review-workplace';
import { reviewerFixture } from './fixtures/pilot-review.reviewer';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const context = { tenantId: id(1), stationId: id(2), sellerId: id(3), day: '2030-01-15', actorId: id(4) };
const clock = () => Date.parse('2030-01-15T10:00:00Z');
const expires = new Date(clock() + 60000).toISOString();
const employee = () => reviewerFixture(context, id(5), async () => null, clock()).scope;
const commands = [1, 2, 3, 4, 5].map(n => {
  const section = n % 2 ? 'profiles' as const : 'sales' as const;
  const ref = String(n).repeat(12), proof = String(n).repeat(64);
  return Object.freeze({ ...context, environment: 'test' as const, section, ref, proof,
    key: handoffKey(context, section, ref, proof) });
});
const directory: ReviewDirectory = {
  environment: 'test', currentTask: receipt => commands.some(c => c.key === receipt.key),
  staff: reviewer => reviewer === id(5) ? employee() : null
};
const authority = { environment: 'test' as const, authorized: () => true, decisionsAllowed: () => true };
const regFile = (dir: string) => pathFor(dir, 'cup-review-register.sqlite');
type Permit = NonNullable<ReturnType<ReviewRecoveryOwner['current']>>;
const recover = (permit: Permit | null) => bindTestReviewRecovery({ environment: 'test', current: () => permit }, clock);

async function setup(t: TestContext) {
  function temp() {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'cup-recovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  const journal = prepareTestReviewJournal(temp());
  const source = prepareTestReviewRegister(temp(), journal);
  function backup(from: Destination = source) {
    const directory = temp(), other = temp();
    copyFileSync(pathFor(from.journal.directory), pathFor(other));
    copyFileSync(regFile(from.directory), regFile(directory));
    return { directory, identity: identity(regFile(directory)),
      journal: { directory: other, identity: identity(pathFor(other)) } };
  }
  const operator = openCheckedReviewJournal(journal, authority, journal.initial.checkpoint,
    journal.initial.trustedDigest, clock, testReviewSource(source, directory, clock));
  t.after(() => operator.close());
  for (const command of commands) await operator.acceptOnce(command, async () => {}, () => {});
  const dispatch = testReviewDispatcher(source, directory, () => true, clock);
  const qs = commands.slice(0, 4).map(c => dispatch.assign(c.key, id(5), expires));
  const desk = (location: ReviewRegisterLocation, i: number) =>
    testReviewDesk(location, directory, qs[i], employee, clock);
  desk(source, 0).decide('resolved');
  const original = await operator.decision!(commands[0], true, () => {});
  const stale = backup();
  // One imported verdict, one awaiting import, one revoked, one pending,
  // and a queue item without an assignment.
  desk(source, 1).decide('rejected');
  dispatch.revoke(qs[2]);
  const anchor = operator.exportCheckpoint();
  const plan = { action: 'plan', environment: 'test', purpose: 'review.recovery', ownerId: id(9), leaseId: id(10),
    generation: 1, exclusive: true, writersStopped: true, expiresAt: clock() + 60000,
    source, journalDigest: anchor.trustedDigest } as const;
  const grant = { ...plan, action: 'seal' as const, trustedDigest: recover(plan).plan().trustedDigest };
  function seal() {
    const checkpoint = recover(grant).seal();
    assert.deepEqual(recover(grant).seal(), checkpoint);
    const destination = backup();
    return { ...grant, action: 'restore' as const, trustedDigest: checkpoint.trustedDigest,
      destination, checkpoint };
  }
  return { journal, source, operator, desk, qs, original, backup, stale, grant, seal, anchor, temp };
}

test('standby copy has no rights until the independent custodian approves the full pair', async t => {
  const { source, operator, desk, qs, original, seal, anchor } = await setup(t);
  const permit = seal();
  const { checkpoint, destination } = permit;
  assert.deepEqual(checkpoint.anchor, anchor);
  assert.deepEqual([anchor.checkpoint.handoffs, anchor.checkpoint.decisions,
    checkpoint.assignments, checkpoint.decisions, checkpoint.revoked], [5, 1, 4, 2, 1]);
  await assert.rejects(operator.lookup(commands[0]));
  assert.throws(() => desk(source, 3).decide('resolved'));
  const clone = { ...source, ...destination, journal: { ...source.journal, ...destination.journal } };
  assert.throws(() => desk(clone, 3).read());
  assert.throws(() => openCheckedReviewJournal(clone.journal, authority, anchor.checkpoint, anchor.trustedDigest));
  const restored = recover(permit).restore();
  assert.deepEqual(recover(permit).restore(), restored); // lost reply after commit
  const { location } = restored;
  assert.equal(location.journal.generation, 1);
  assert.throws(() => desk(source, 3).read());
  assert.throws(() => desk(location, 2).read());
  assert.equal(desk(location, 3).read().status, 'pending');
  assert.equal(desk(location, 0).decide('resolved').status, 'resolved');
  assert.throws(() => desk(location, 0).decide('rejected'));
  const replacement = openCheckedReviewJournal(location.journal, authority, anchor.checkpoint, anchor.trustedDigest,
    clock, testReviewSource(location, directory, clock));
  try {
    assert.deepEqual(await replacement.decision!(commands[0], true, () => {}), original);
    assert.deepEqual(replacement.exportCheckpoint(), anchor);
    assert.equal((await replacement.decision!(commands[1], true, () => {}))?.outcome, 'rejected');
    assert.equal(desk(location, 3).decide('resolved').status, 'resolved');
    assert.equal((await replacement.decision!(commands[3], true, () => {}))?.outcome, 'resolved');
    const issuer = testReviewDispatcher(location, directory, () => true, clock);
    assert.deepEqual(issuer.assign(commands[0].key, id(5), expires), qs[0]);
    assert.throws(() => issuer.assign(commands[2].key, id(5), expires));
    assert.ok(issuer.assign(commands[4].key, id(5), expires));
    assert.equal(replacement.exportCheckpoint().checkpoint.decisions, 3);
    assert.throws(() => recover(permit).restore()); // do not republish a stale binding
  } finally { replacement.close(); }
});

test('rejects self-approval, absent, expired, changed, non-exclusive and out-of-order grants', async t => {
  const { grant, source, desk } = await setup(t);
  assert.throws(() => recover(null).seal());
  for (const change of [{ ownerId: id(4) }, { ownerId: id(5) }, { expiresAt: clock() },
    { generation: 2 }, { journalDigest: 'a'.repeat(64) }, { exclusive: false }, { writersStopped: false }]) {
    assert.throws(() => recover({ ...grant, ...change } as Permit).seal());
  }
  let reads = 0;
  const owner: ReviewRecoveryOwner = { environment: 'test', current: () => ++reads === 4 ? null : grant };
  assert.throws(() => bindTestReviewRecovery(owner, clock).seal());
  assert.equal(reads, 4);
  assert.equal(desk(source, 3).read().status, 'pending');
});

test('stale, mixed, altered, replaced and unapproved copies never reopen either side', async t => {
  const { seal, stale, backup, source, desk } = await setup(t);
  const current = seal();
  const { destination } = current;
  assert.throws(() => recover({ ...current, trustedDigest: '0'.repeat(64) }).restore());
  assert.throws(() => recover({ ...current, ownerId: id(5) }).restore());
  assert.throws(() => recover({ ...current, destination: source }).restore());
  for (const pair of [stale, { ...destination, journal: stale.journal }, { ...stale, journal: destination.journal }]) {
    assert.throws(() => recover({ ...current, destination: pair }).restore());
  }
  for (const [table, mutation] of [
    ['registry', 'UPDATE assignments SET revokedAt=NULL WHERE revokedAt IS NOT NULL'],
    ['registry', "UPDATE assignments SET outcome='resolved' WHERE outcome='rejected'"],
    ['registry', "UPDATE assignments SET reviewerId='00000000-0000-4000-8000-000000000033' WHERE revokedAt IS NULL"],
    ['journal', "UPDATE handoffs SET acceptedAt='2030-01-15T09:30:00.000Z'"],
    ['journal', "UPDATE decisions SET recordedAt='2030-01-15T09:30:00.000Z'"]
  ]) {
    const pair = backup();
    const db = connect(table === 'registry' ? regFile(pair.directory) : pathFor(pair.journal.directory));
    try { db.exec(mutation); } finally { db.close(); }
    assert.throws(() => recover({ ...current, destination: pair }).restore());
  }
  const file = regFile(destination.directory);
  renameSync(file, file + '.old');
  copyFileSync(file + '.old', file);
  assert.throws(() => recover(current).restore());
  assert.throws(() => desk(source, 3).read());
});

test('writer conflict and permission loss roll back all four files, then permit a clean retry', async t => {
  const { source, seal, desk } = await setup(t);
  const permit = seal();
  for (const file of [pathFor(source.journal.directory), regFile(source.directory),
    pathFor(permit.destination.journal.directory), regFile(permit.destination.directory)]) {
    const writer = connect(file);
    try {
      writer.exec('BEGIN IMMEDIATE');
      assert.throws(() => recover(permit).restore(), /locked/);
    } finally { writer.close(); }
  }
  let reads = 0;
  const owner: ReviewRecoveryOwner = { environment: 'test', current: () => ++reads === 4 ? null : permit };
  assert.throws(() => bindTestReviewRecovery(owner, clock).restore());
  assert.equal(reads, 4);
  assert.throws(() => desk(source, 3).read());
  const { location } = recover(permit).restore();
  assert.equal(desk(location, 3).read().status, 'pending');
});

test('explicit cancellation resumes the original at a higher generation and invalidates its old copies', async t => {
  const { source, seal, desk, grant } = await setup(t);
  const permit = seal();
  const cancel = { ...grant, action: 'cancel' as const, trustedDigest: permit.trustedDigest };
  const { location } = recover(cancel).cancel();
  assert.throws(() => desk(source, 3).read());
  assert.equal(desk(location, 3).read().status, 'pending');
  assert.throws(() => recover(permit).restore());
  assert.throws(() => recover(grant).seal());
  const next = { ...grant, action: 'plan' as const, source: location, generation: 2, leaseId: id(11) };
  const second = { ...next, action: 'seal' as const, trustedDigest: recover(next).plan().trustedDigest };
  const checkpoint = recover(second).seal();
  assert.equal(checkpoint.generation, 2);
  assert.throws(() => recover({ ...second, action: 'restore', destination: permit.destination,
    trustedDigest: checkpoint.trustedDigest }).restore());
});

test('the owner must save the full reference first, even a registry-only edit invalidates it', async t => {
  const { grant, source, desk, operator, anchor } = await setup(t);
  desk(source, 3).decide('resolved');
  assert.deepEqual(operator.exportCheckpoint(), anchor);
  assert.throws(() => recover(grant).seal());
  assert.equal(desk(source, 3).read().status, 'resolved');
  assert.throws(() => recover({ ...grant, ownerId: id(4), action: 'plan' }).plan());
  assert.throws(() => recover({ ...grant, ownerId: id(5), action: 'plan' }).plan());
});

test('a lost reply following COMMIT returns the same binding only after reauthorization', async t => {
  const { seal, source, desk } = await setup(t);
  const grant = seal();
  let reads = 0;
  const owner: ReviewRecoveryOwner = { environment: 'test', current: () => ++reads === 5 ? null : grant };
  assert.throws(() => bindTestReviewRecovery(owner, clock).restore());
  assert.equal(reads, 5);
  assert.throws(() => desk(source, 3).read());
  assert.throws(() => recover({ ...grant, action: 'cancel' }).cancel());
  const { location } = recover(grant).restore();
  assert.equal(desk(location, 3).read().status, 'pending');
});

test('valid copies in one destination folder or in the opposite source folder are rejected', async t => {
  const { seal, source, desk } = await setup(t);
  const grant = seal();
  const { destination } = grant;
  const journal = pathFor(destination.journal.directory);
  for (const dir of [destination.directory, source.directory]) {
    const file = pathFor(dir);
    copyFileSync(journal, file);
    const pin = { directory: dir, identity: identity(file) };
    assert.notEqual(pin.identity, destination.journal.identity);
    const denied = { ...grant, destination: { ...destination, journal: pin } };
    assert.throws(() => recover(denied).restore(), { code: 'REPORT_FORBIDDEN' });
  }
  assert.throws(() => desk(source, 3).read());
  assert.equal(desk(recover(grant).restore().location, 3).read().status, 'pending');
});

test('generation zero accepts the legacy descriptor but enforces an explicit identity', async t => {
  const { journal, source, anchor, backup } = await setup(t);
  const copied = backup().journal;
  const open = (descriptor: Parameters<typeof openCheckedReviewJournal>[0]) =>
    openCheckedReviewJournal(descriptor, authority, anchor.checkpoint, anchor.trustedDigest);
  open(journal).close();
  open({ ...source.journal, generation: 0 }).close();
  assert.throws(() => open({ ...source.journal, directory: copied.directory }));
  assert.throws(() => open({ ...source.journal, generation: 0, directory: copied.directory }));
});

async function prepared(t: TestContext) {
  const ctx = await setup(t);
  const { grant, source, desk, seal, backup, temp } = ctx;
  const { destination: standby, checkpoint } = seal();
  const arm = { ...grant, action: 'arm' as const, backup: standby, custody: prepareTestReviewCustody(temp()) };
  assert.deepEqual(recover(arm).arm(), checkpoint);
  assert.deepEqual(recover(arm).arm(), checkpoint);
  assert.throws(() => recover({ ...grant, action: 'cancel' }).cancel());
  assert.throws(() => recover({ ...grant, action: 'restore', destination: standby }).restore());
  assert.throws(() => desk(source, 3).decide('resolved'));
  const permit = { ...arm, action: 'failover' as const, destination: backup(standby) };
  const proof: IsolationProof = { environment: 'test', purpose: 'review.isolation', proofId: id(66), isolated: true,
    journalId: source.journal.journalId, ownerId: grant.ownerId, leaseId: grant.leaseId,
    generation: grant.generation, latestDigest: grant.trustedDigest, observedAt: clock(), validUntil: clock() + 1000 };
  for (const dir of [source.journal.directory, source.directory]) {
    const hidden = dir + '.offline';
    renameSync(dir, hidden);
    t.after(() => rmSync(hidden, { recursive: true, force: true }));
  }
  return { ...ctx, arm, permit, proof, standby };
}

const promote = (permit: Permit, proof: IsolationProof | null) => bindTestReviewRecovery({
  environment: 'test', current: () => permit, isolation: () => proof
}, clock).failover();

test('preparation verifies a sealed reserve and rolls back isolation on loss of authority', async t => {
  const { seal, grant, stale, temp, desk } = await setup(t);
  const { destination } = seal();
  const arm = { ...grant, action: 'arm' as const, backup: destination, custody: prepareTestReviewCustody(temp()) };
  assert.throws(() => recover({ ...arm, backup: stale }).arm());
  let reads = 0;
  const owner: ReviewRecoveryOwner = { environment: 'test', current: () => ++reads === 4 ? null : arm };
  assert.throws(() => bindTestReviewRecovery(owner, clock).arm());
  assert.equal(reads, 4);
  const resumed = recover({ ...grant, action: 'cancel' }).cancel();
  assert.equal(desk(resumed.location, 3).read().status, 'pending');
  assert.throws(() => recover(arm).arm());
});

test('missing originals require external isolation and a current independently retained checkpoint', async t => {
  const { permit, proof, standby, temp, backup } = await prepared(t);
  assert.throws(() => recover(permit).failover());
  assert.throws(() => promote(permit, null));
  for (const patch of [{ isolated: false }, { validUntil: clock() }, { observedAt: clock() + 1 },
    { observedAt: clock() - 1 }, { journalId: id(27) }, { generation: 2 }, { ownerId: id(4) },
    { leaseId: id(33) }, { latestDigest: 'a'.repeat(64) }]) {
    assert.throws(() => promote(permit, { ...proof, ...patch } as IsolationProof));
  }
  assert.throws(() => promote({ ...permit, generation: 2 }, proof));
  assert.throws(() => promote({ ...permit, custody: prepareTestReviewCustody(temp()) }, proof));
  assert.throws(() => promote({ ...permit, backup: backup(standby) }, proof));
  const other = temp(), name = 'cup-review-custody.sqlite';
  const file = pathFor(other, name);
  copyFileSync(pathFor(permit.custody.directory, name), file);
  assert.throws(() => promote({ ...permit, custody: { directory: other, identity: identity(file) } }, proof));
  const corrupt = backup(standby);
  const db = connect(regFile(corrupt.directory));
  try { db.exec('UPDATE assignments SET revokedAt=NULL'); } finally { db.close(); }
  assert.throws(() => promote({ ...permit, destination: corrupt }, proof));
  let reads = 0;
  const owner: ReviewRecoveryOwner = { environment: 'test', current: () => permit,
    isolation: () => ++reads === 4 ? null : proof };
  assert.throws(() => bindTestReviewRecovery(owner, clock).failover());
  assert.equal(reads, 4);
  // A pre-COMMIT failure cannot consume the release slot.
  assert.equal(promote({ ...permit, destination: backup(standby) }, proof).location.journal.generation, 1);
});

test('one target after loss of the reply, no old generation reissue or resurrection on source return', async t => {
  const { permit, proof, backup, standby, desk, qs, source, anchor, original, grant } = await prepared(t);
  let reads = 0;
  const owner: ReviewRecoveryOwner = { environment: 'test', current: () => ++reads === 5 ? null : permit,
    isolation: () => proof };
  assert.throws(() => bindTestReviewRecovery(owner, clock).failover());
  assert.equal(reads, 5);
  const { location } = promote(permit, proof);
  const alternate = { ...permit, destination: backup(standby) };
  assert.throws(() => promote(alternate, { ...proof, proofId: id(81) }));
  assert.throws(() => promote({ ...permit, destination: backup(location) }, proof));
  assert.throws(() => desk(location, 2).read());
  assert.equal(desk(location, 3).read().status, 'pending');
  const op = openCheckedReviewJournal(location.journal, authority, anchor.checkpoint, anchor.trustedDigest,
    clock, testReviewSource(location, directory, clock));
  try {
    assert.deepEqual(await op.decision!(commands[0], true, () => {}), original);
    assert.deepEqual(op.exportCheckpoint(), anchor);
    assert.equal((await op.decision!(commands[1], true, () => {}))?.outcome, 'rejected');
    assert.equal(desk(location, 3).decide('resolved').status, 'resolved');
    assert.deepEqual(testReviewDispatcher(location, directory, () => true, clock)
      .assign(commands[0].key, id(5), expires), qs[0]);
    assert.throws(() => promote(permit, proof));
  } finally { op.close(); }
  for (const dir of [source.journal.directory, source.directory]) renameSync(dir + '.offline', dir);
  assert.throws(() => desk(source, 3).read());
  assert.throws(() => recover({ ...grant, action: 'cancel' }).cancel());
  assert.throws(() => recover({ ...grant, action: 'restore', destination: standby }).restore());
});

test('custody writer conflict leaves the destination unclaimed and allows one winner on retry', async t => {
  const { permit, proof, backup, standby, desk } = await prepared(t);
  const alternate = { ...permit, destination: backup(standby) };
  const writer = connect(pathFor(permit.custody.directory, 'cup-review-custody.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.throws(() => promote(permit, proof), /locked/);
    assert.throws(() => promote(alternate, proof), /locked/);
    assert.equal(writer.prepare('SELECT destination FROM reserve WHERE slot=1')
      .get<{ destination: string | null }>()?.destination, null);
  } finally { writer.close(); }
  const winner = promote(permit, proof);
  assert.throws(() => promote(alternate, proof));
  assert.deepEqual(promote(permit, proof), winner);
  assert.equal(desk(winner.location, 3).read().status, 'pending');
});

test('generation two retains decisions made on the promoted queue and fences both previous generations', async t => {
  const { source, stale, permit, proof, anchor, desk, qs, original, backup, temp } = await prepared(t);
  const first = promote(permit, proof).location;
  assert.equal(first.journal.generation, 1);
  const beforeReview = backup(first);
  const open = (pin: ReviewRegisterLocation, expected: typeof anchor) =>
    openCheckedReviewJournal(pin.journal, authority, expected.checkpoint, expected.trustedDigest,
      clock, testReviewSource(pin, directory, clock));
  const shift = open(first, anchor);
  const current = await (async () => {
    try {
      assert.equal(desk(first, 3).decide('resolved').status, 'resolved');
      const decisions = [];
      for (const index of [0, 1, 3]) decisions.push(await shift.decision!(commands[index], true, () => {}));
      assert.deepEqual(decisions[0], original);
      assert.deepEqual(decisions.map(row => row?.outcome), ['resolved', 'rejected', 'resolved']);
      const receipts = await Promise.all(commands.map(command => shift.lookup(command)));
      return { receipts, decisions, state: shift.exportCheckpoint() };
    } finally { shift.close(); }
  })();
  assert.throws(() => promote(permit, proof));
  const plan = { ...permit, source: first, action: 'plan' as const, generation: 2, leaseId: id(90),
    journalDigest: current.state.trustedDigest };
  assert.throws(() => recover({ ...plan, journalDigest: anchor.trustedDigest }).plan());
  const checkpoint = recover(plan).plan();
  assert.deepEqual(checkpoint.anchor, current.state);
  assert.deepEqual([checkpoint.anchor.checkpoint.handoffs, checkpoint.anchor.checkpoint.decisions,
    checkpoint.assignments, checkpoint.decisions, checkpoint.revoked], [5, 3, 4, 3, 1]);
  const seal = { ...plan, action: 'seal' as const, trustedDigest: checkpoint.trustedDigest };
  assert.deepEqual(recover(seal).seal(), checkpoint);

  // The host and all writers have stopped. Use SQLite backup for both passes.
  async function snapshot(from: Destination) {
    const directory = temp(), other = temp();
    for (const [file, to] of [[regFile(from.directory), regFile(directory)],
      [pathFor(from.journal.directory), pathFor(other)]]) {
      const db = connect(file, true);
      try { await require('node:sqlite').backup(db, to); } finally { db.close(); }
      chmodSync(to, 0o600);
    }
    return { directory, identity: identity(regFile(directory)),
      journal: { directory: other, identity: identity(pathFor(other)) } };
  }
  const arm = { ...seal, action: 'arm' as const, backup: await snapshot(first), custody: prepareTestReviewCustody(temp()) };
  assert.throws(() => recover({ ...arm, custody: permit.custody }).arm());
  for (const old of [stale, beforeReview, permit.backup]) assert.throws(() => recover({ ...arm, backup: old }).arm());
  assert.deepEqual(recover(arm).arm(), checkpoint);
  const next = { ...arm, action: 'failover' as const, destination: await snapshot(arm.backup) };
  const isolation = { ...proof, leaseId: next.leaseId, generation: 2, latestDigest: next.trustedDigest, proofId: id(91) };
  const removed = [first.directory, first.journal.directory];
  for (const dir of removed) renameSync(dir, dir + '.offline');
  const second = (() => {
    try {
      assert.throws(() => promote(next, null));
      assert.throws(() => promote(next, proof));
      const result = promote(next, isolation);
      assert.deepEqual(promote(next, isolation), result);
      assert.equal(result.location.journal.generation, 2);
      return result.location;
    } finally { for (const dir of removed) renameSync(dir + '.offline', dir); }
  })();
  for (const dir of [source.journal.directory, source.directory]) renameSync(dir + '.offline', dir);
  for (const old of [source, first]) {
    assert.throws(() => desk(old, 3).decide('resolved'));
    assert.throws(() => open(old, old === first ? current.state : anchor));
  }
  assert.throws(() => promote(permit, proof));
  assert.throws(() => promote({ ...permit, destination: backup(permit.backup) }, proof));
  assert.throws(() => promote({ ...next, destination: backup(next.backup) }, isolation));
  assert.throws(() => open(second, anchor));
  assert.throws(() => desk(second, 2).read());
  const dispatcher = testReviewDispatcher(second, directory, () => true, clock);
  assert.throws(() => dispatcher.assign(commands[2].key, id(5), expires));
  assert.deepEqual(dispatcher.assign(commands[3].key, id(5), expires), qs[3]);
  const resumed = open(second, current.state);
  try {
    assert.deepEqual(await Promise.all(commands.map(command => resumed.lookup(command))), current.receipts);
    const saved = await Promise.all([0, 1, 3].map(i => resumed.decision!(commands[i], true, () => {})));
    assert.deepEqual(saved, current.decisions);
    assert.deepEqual(resumed.exportCheckpoint(), current.state);
    const pending = dispatcher.assign(commands[4].key, id(5), expires);
    const review = testReviewDesk(second, directory, pending, employee, clock);
    assert.equal(review.decide('rejected').status, 'rejected');
    assert.equal((await resumed.decision!(commands[4], true, () => {}))?.outcome, 'rejected');
    assert.equal(resumed.exportCheckpoint().checkpoint.decisions, 4);
  } finally { resumed.close(); }
});

const unpreparedLoss = 'an unprepared outage blocks a new shift until the exact source and its history return';
type ShiftProbe = Pick<Awaited<ReturnType<typeof setup>>, 'source' | 'anchor' | 'grant' | 'qs' | 'original'> & {
  receipts: unknown[]; raw: Destination; candidate: Destination; custody: ReturnType<typeof prepareTestReviewCustody>;
};

// Re-use the same fixture contracts in a fresh Node process, without any open
// SQLite handles or a chance to rely on the previous operator's in-memory state.
async function probeShift(phase: string, input: ShiftProbe) {
  const { source, anchor, grant, qs, original, receipts, raw, candidate, custody } = input;
  const reviewer = testReviewSource(source, directory, clock);
  const open = () => openCheckedReviewJournal(source.journal, authority, anchor.checkpoint,
    anchor.trustedDigest, clock, reviewer);
  const desk = (index: number) => testReviewDesk(source, directory, qs[index], employee, clock);
  const dispatch = testReviewDispatcher(source, directory, () => true, clock);
  if (phase !== 'returned') {
    const code = phase === 'missing' ? 'ENOENT' : 'REPORT_UNAVAILABLE';
    assert.throws(open, { code });
    assert.equal(reviewer.current(qs[3]), null);
    assert.throws(() => desk(3).decide('resolved'), { code });
    assert.throws(() => dispatch.assign(commands[4].key, id(5), expires), { code });
    assert.throws(() => recover(grant).seal(), { code });
    const permit = { ...grant, action: 'failover' as const, backup: raw, destination: candidate, custody };
    assert.throws(() => promote(permit, null), { code: 'REPORT_FORBIDDEN' });
    // Even an isolation assertion cannot turn a raw copy into an armed reserve.
    const proof: IsolationProof = { environment: 'test', purpose: 'review.isolation', proofId: id(97),
      isolated: true, journalId: source.journal.journalId, ownerId: grant.ownerId, leaseId: grant.leaseId,
      generation: 1, latestDigest: grant.trustedDigest, observedAt: clock(), validUntil: clock() + 1000 };
    assert.throws(() => promote(permit, proof), { code: 'REPORT_RECHECK' });
    return;
  }
  const state = recover({ ...grant, action: 'plan' }).plan();
  assert.equal(state.trustedDigest, grant.trustedDigest);
  assert.deepEqual([state.assignments, state.decisions, state.revoked], [4, 2, 1]);
  const op = open();
  try {
    assert.deepEqual(await Promise.all(commands.map(command => op.lookup(command))), receipts);
    assert.deepEqual(await op.decision!(commands[0], false, () => {}), original);
    assert.equal(await op.decision!(commands[1], false, () => {}), null);
    assert.equal(desk(1).read().status, 'rejected');
    assert.throws(() => dispatch.assign(commands[2].key, id(5), expires));
    assert.equal(desk(3).read().status, 'pending');
    assert.deepEqual(op.exportCheckpoint(), anchor);
    // Only after reconciling the two histories may the shift resume explicitly.
    const saved = await op.decision!(commands[1], true, () => {});
    assert.equal(saved?.outcome, 'rejected');
    assert.deepEqual(await op.decision!(commands[1], true, () => {}), saved);
    assert.equal(desk(3).decide('resolved').status, 'resolved');
    assert.equal((await op.decision!(commands[3], true, () => {}))?.outcome, 'resolved');
    const { handoffs, decisions } = op.exportCheckpoint().checkpoint;
    assert.deepEqual([handoffs, decisions], [5, 3]);
  } finally { op.close(); }
}

test(unpreparedLoss, async t => {
  if (process.argv[2] === '--shift-probe') {
    await probeShift(process.argv[3], JSON.parse(readFileSync(0, 'utf8')));
    return;
  }
  const { source, anchor, grant, qs, original, operator, backup, temp } = await setup(t);
  const receipts = await Promise.all(commands.map(command => operator.lookup(command)));
  const raw = backup(); // neither seal() nor arm() has run
  const custody = prepareTestReviewCustody(temp());
  const input: ShiftProbe = { source, anchor, grant, qs, original, receipts, raw, candidate: backup(raw), custody };
  function run(phase: string) {
    const report = execFileSync(process.execPath, ['--test-name-pattern=^' + unpreparedLoss + '$',
      '--test-reporter=tap', '-r', 'ts-node/register/transpile-only', __filename, '--shift-probe', phase], {
      cwd: join(__dirname, '..'), input: JSON.stringify(input), encoding: 'utf8', timeout: 15000,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    assert.match(report, /^# pass 1$/m);
  }
  const files = [pathFor(source.journal.directory), regFile(source.directory)];
  for (const file of files) renameSync(file, file + '.offline');
  try {
    await assert.rejects(operator.lookup(commands[0]), { code: 'ENOENT' });
    await assert.rejects(operator.acceptOnce(commands[4], async () => {}, () => {}), { code: 'ENOENT' });
    run('missing');
    for (const file of files) assert.equal(existsSync(file), false);
    copyFileSync(pathFor(raw.journal.directory), files[0]);
    copyFileSync(regFile(raw.directory), files[1]);
    run('substituted');
    for (const file of [pathFor(input.candidate.journal.directory), regFile(input.candidate.directory)]) {
      const db = connect(file, true);
      try { assert.equal(db.prepare('PRAGMA application_id').get<{ application_id: number }>()?.application_id, 0); }
      finally { db.close(); }
    }
    const witness = connect(pathFor(custody.directory, 'cup-review-custody.sqlite'), true);
    try { assert.equal(witness.prepare('SELECT * FROM reserve').get(), undefined); }
    finally { witness.close(); }
  } finally { for (const file of files) renameSync(file + '.offline', file); }
  run('returned');
});
