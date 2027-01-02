import * as assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openTestReviewJournal, prepareTestReviewJournal } from '../src/pilot-admin/review-journal';
import { prepareTestReviewRegister, testReviewDesk, testReviewDispatcher, testReviewSource,
  type ReviewDirectory } from '../src/pilot-admin/review-register';
import type { ReviewQuery } from '../src/pilot-admin/review-verifier';
import { handoffKey } from '../src/pilot-admin/review-workplace';
import { reviewerFixture } from './fixtures/pilot-review.reviewer';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const context = { tenantId: id(1), stationId: id(2), sellerId: id(3), day: '2030-01-15', actorId: id(4) };
const clock = () => Date.parse('2030-01-15T10:00:00Z');
const expires = new Date(clock() + 60000).toISOString();
const ref = 'a'.repeat(12), proof = 'b'.repeat(64), key = handoffKey(context, 'profiles', ref, proof);
const command = Object.freeze({ ...context, environment: 'test' as const, section: 'profiles' as const, key, ref, proof });
const staff = (n: number) => reviewerFixture(context, id(n), async () => null, clock()).scope;
const office = (): ReviewDirectory => ({
  environment: 'test', currentTask: receipt => receipt.proof === proof && receipt.key === key,
  staff: reviewer => [4, 5, 6].map(staff).find(employee => employee.user.id === reviewer) ?? null
});
type Location = ReturnType<typeof prepareTestReviewRegister>;
type Job = { location: Location; query: ReviewQuery; outcome: 'resolved' | 'rejected'; drop?: boolean };

async function setup(t: TestContext) {
  const temp = () => {
    const path = mkdtempSync(join(realpathSync(tmpdir()), 'cup-register-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return path;
  };
  const journal = prepareTestReviewJournal(temp());
  const location = prepareTestReviewRegister(temp(), journal);
  const directory = office();
  const issuer = testReviewDispatcher(location, directory, () => true, clock);
  const source = testReviewSource(location, directory, clock);
  const operator = openTestReviewJournal(journal, {
    environment: 'test', authorized: () => true, decisionsAllowed: () => true
  }, clock, source);
  t.after(() => operator.close());
  assert.throws(() => issuer.assign(key, id(5), expires));
  await operator.acceptOnce(command, async () => {}, () => {});
  assert.throws(() => issuer.assign(key, id(4), expires));
  const query = issuer.assign(key, id(5), expires);
  assert.deepEqual(issuer.assign(key, id(5), expires), query);
  assert.throws(() => issuer.assign(key, id(6), expires));
  assert.deepEqual((await source.lookup(query)).decisions, []);
  const desk = testReviewDesk(location, directory, query, () => staff(5), clock);
  return { journal, location, directory, issuer, source, operator, query, desk };
}

async function race(...jobs: Job[]) {
  const workers = jobs.map(() => fork(__filename, ['--reviewer'], {
    execArgv: ['-r', 'ts-node/register/transpile-only'], timeout: 10000
  }));
  const ended = workers.map(child => once(child, 'exit'));
  try {
    await Promise.all(workers.map(child => once(child, 'message')));
    workers.forEach((worker, i) => worker.send(jobs[i]));
    return (await Promise.all(ended)).map(([code]) => code);
  } finally { for (const child of workers) if (child.exitCode === null) child.kill(); }
}

if (process.argv[2] === '--reviewer') {
  process.once('message', ({ location, query, outcome, drop }: Job) => {
    const desk = testReviewDesk(location, office(), query, () => staff(5), clock);
    try {
      const row = desk.decide(outcome);
      assert.equal(row.status, outcome);
      process.exit(drop ? 71 : 0); // response lost after COMMIT
    } catch (error) {
      if ((error as { code?: string }).code === 'REPORT_RECHECK') process.exit(72);
      throw error;
    }
  });
  process.send!('ready');
} else {
  test('two independent processes racing opposite outcomes produce one final decision', async t => {
    const { query, location, source, desk, operator } = await setup(t);
    assert.deepEqual(desk.read(), { ref, section: 'profiles', status: 'pending' });
    const codes = await race({ query, location, outcome: 'resolved' }, { query, location, outcome: 'rejected' });
    assert.deepEqual(codes.sort(), [0, 72]);
    const result = await source.lookup(query);
    assert.equal(result.decisions.length, 1);
    const [saved] = result.decisions;
    assert.equal(desk.read().status, saved.outcome);
    assert.equal(desk.decide(saved.outcome).status, saved.outcome);
    assert.throws(() => desk.decide(saved.outcome === 'resolved' ? 'rejected' : 'resolved'));
    assert.deepEqual(await source.lookup(query), result);
    assert.deepEqual(await operator.decision!(command, true, () => {}), saved);
    assert.deepEqual(await operator.decision!(command, false, () => {}), saved);
  });

  test('after lost reply the next process uses the same assignment, decision and receipt', async t => {
    const { location, query, source, operator } = await setup(t);
    const job = { location, query, outcome: 'resolved' as const };
    assert.deepEqual(await race({ ...job, drop: true }), [71]);
    const recorded = await source.lookup(query);
    assert.equal(recorded.decisions.length, 1);
    assert.deepEqual(await race(job), [0]);
    assert.deepEqual(await source.lookup(query), recorded);
    assert.deepEqual(await operator.decision!(command, true, () => {}), recorded.decisions[0]);
    assert.deepEqual(await operator.decision!(command, true, () => {}), recorded.decisions[0]);
  });

  test('assignment revoked after initial read blocks both the reviewer and outstanding operator polls', async t => {
    const { desk, issuer, source, query, operator } = await setup(t);
    assert.equal(desk.read().status, 'pending');
    assert.ok(source.current(query));
    issuer.revoke(query);
    issuer.revoke(query);
    assert.throws(() => desk.read());
    assert.throws(() => desk.decide('resolved'));
    assert.throws(() => issuer.assign(key, id(5), expires));
    assert.equal(source.current(query), null);
    await assert.rejects(source.lookup(query));
    await assert.rejects(operator.decision!(command, true, () => {}));
    assert.equal(await operator.decision!(command, false, () => {}), null);
  });

  test('foreign grant, staff, scope, expired assignment and changed revision never authorize a decision', async t => {
    const { location, directory, query, desk, source } = await setup(t);
    for (const patch of [{ grantId: id(77) }, { receiptId: id(78) }, { key: 'f'.repeat(64) },
      { section: 'sales' as const }]) {
      const other = { ...query, ...patch };
      assert.throws(() => testReviewDesk(location, directory, other, () => staff(5), clock).decide('resolved'));
      await assert.rejects(source.lookup(other));
    }
    for (const employee of [null, staff(4), staff(6), { ...staff(5), tenantId: id(99) },
      { ...staff(5), stationId: id(90) }, { ...staff(5), day: '2030-01-16' },
      { ...staff(5), user: { ...staff(5).user, storedRightsConfirmed: false } }]) {
      assert.throws(() => testReviewDesk(location, directory, query, () => employee, clock).decide('resolved'));
    }
    assert.throws(() => Reflect.apply(desk.decide, null, ['resolved', { reviewerId: id(5) }]));
    assert.throws(() => testReviewDesk(location, directory, query, () => staff(5), () => Date.parse(expires)).read());
    const current = directory.currentTask;
    directory.currentTask = () => false;
    assert.throws(() => desk.decide('resolved'));
    directory.currentTask = current;
    assert.equal(desk.read().status, 'pending');
  });

  test('a byte-for-byte replacement of the journal cannot stand in for the assigned original', async t => {
    const { journal, desk, query, source, issuer } = await setup(t);
    const file = join(journal.directory, 'cup-review.sqlite');
    const original = file + '.original';
    assert.equal(desk.read().status, 'pending');
    renameSync(file, original);
    copyFileSync(original, file); // same journalId, receiptId and payload, different file identity
    try {
      assert.throws(() => desk.decide('resolved'));
      assert.throws(() => desk.read());
      assert.throws(() => issuer.assign(key, id(5), expires));
      assert.throws(() => issuer.revoke(query));
      assert.equal(source.current(query), null);
      await assert.rejects(source.lookup(query));
    } finally { renameSync(original, file); }
    assert.equal(desk.read().status, 'pending');
    assert.deepEqual((await source.lookup(query)).decisions, []);
  });

  test('loss of reviewer rights before COMMIT rolls back the verdict', async t => {
    const { location, directory, query, desk } = await setup(t);
    let count = 0;
    const changing = testReviewDesk(location, directory, query, () => ++count === 1 ? staff(5) : null, clock);
    assert.throws(() => changing.decide('resolved'));
    assert.equal(desk.read().status, 'pending');
  });
}
