import * as assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openTestReviewJournal, prepareTestReviewJournal, type TestReviewAuthority } from '../src/pilot-admin/review-journal';
import { reviewerFixture } from './fixtures/pilot-review.reviewer';
import { handoffKey, type ReviewHandoff, type ReviewReceipt } from '../src/pilot-admin/review-workplace';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const target = { tenantId: id(1), stationId: id(2), sellerId: id(3), day: '2030-01-15', actorId: id(4) };
const ref = 'a'.repeat(12), proof = 'b'.repeat(64);
const command: ReviewHandoff = Object.freeze({ ...target, environment: 'test', section: 'profiles',
  ref, proof, key: handoffKey(target, 'profiles', ref, proof) });
const owner: TestReviewAuthority = {
  environment: 'test',
  authorized: (scope, section) => section === 'profiles' && scope.tenantId === target.tenantId &&
    scope.stationId === target.stationId && scope.actorId === target.actorId && scope.day === target.day &&
    scope.sellerId === target.sellerId,
  decisionsAllowed: () => true
};
const { reviewer } = reviewerFixture(target, id(13), async receipt => ({ key: receipt.key, receiptId: receipt.receiptId,
  outcome: 'resolved', reviewerId: id(13), decisionId: id(14), decidedAt: new Date().toISOString() }), Date.now());
type Location = ReturnType<typeof prepareTestReviewJournal>;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'cup-pilot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return prepareTestReviewJournal(directory);
}

async function race(location: Location, ...modes: string[]) {
  const clients = modes.map(() => fork(__filename, ['--journal-worker'], {
    execArgv: ['-r', 'ts-node/register/transpile-only'], timeout: 15000
  }));
  const codes = clients.map(child => once(child, 'exit'));
  try {
    await Promise.all(clients.map(child => once(child, 'message')));
    clients.forEach((child, i) => child.send({ location, mode: modes[i] }));
    return (await Promise.all(codes)).map(([code]) => code);
  } finally {
    for (const child of clients) if (child.exitCode === null) child.kill();
  }
}

if (process.argv[2] === '--journal-worker') {
  process.once('message', async ({ location, mode }: { location: Location; mode: string }) => {
    const journal = openTestReviewJournal(location, owner, Date.now, reviewer);
    let count = 0;
    await journal.acceptOnce(command, async () => {}, () => {
      // Second check executes inside the write transaction, after the insert.
      if (mode === 'before' && ++count === 2) process.exit(71);
    });
    if (mode === 'resolve') await journal.decision!(command, true, () => {});
    process.exit(72); // Lost ACK, no close, no explicit rollback.
  });
  process.send!('ready');
} else {
  test('SQLite rolls back a crashed writer, persists a racing receipt and a later independent decision', async t => {
    const location = setup(t);
    const read = async () => {
      const journal = openTestReviewJournal(location, owner);
      try {
        const receipt = await journal.lookup(command);
        const decision = receipt ? await journal.decision!(command, false, () => {}) : null;
        return { receipt, decision };
      } finally { journal.close(); }
    };
    assert.deepEqual(await race(location, 'before'), [71]);
    assert.deepEqual(await read(), { receipt: null, decision: null });
    assert.deepEqual(await race(location, 'after', 'after'), [72, 72]);
    const accepted = await read();
    assert.ok(accepted.receipt);
    assert.equal(accepted.decision, null);
    assert.deepEqual(await race(location, 'resolve'), [72]);
    const confirmed = await read();
    assert.deepEqual(confirmed.receipt, accepted.receipt);
    const before = accepted.receipt as ReviewReceipt;
    assert.ok(confirmed.decision && Date.parse(confirmed.decision.decidedAt) >= Date.parse(before.acceptedAt));
    assert.deepEqual(confirmed.decision, { key: command.key, receiptId: before.receiptId, outcome: 'resolved',
      reviewerId: id(13), decisionId: id(14), decidedAt: confirmed.decision.decidedAt });
  });

  test('revocation immediately before commit rolls back the insert and invalid commands are refused', async t => {
    const location = setup(t);
    const journal = openTestReviewJournal(location, owner);
    try {
      let checks = 0;
      await assert.rejects(journal.acceptOnce(command, async () => {}, () => {
        if (++checks === 2) throw Error('revoked');
      }), /revoked/);
      assert.equal(await journal.lookup(command), null);
      for (const diff of [{ tenantId: id(6) }, { actorId: id(7) }, { section: 'sales' as const },
        { sellerId: id(8) }, { stationId: id(9) }, { day: '2030-01-16' },
        { ref: '1'.repeat(12) }, { proof: 'a'.repeat(64) }, { key: 'f'.repeat(64) }]) {
        const foreign = Object.freeze({ ...command, ...diff });
        await assert.rejects(journal.acceptOnce(foreign, async () => {}, () => {}));
        await assert.rejects(journal.lookup(foreign));
      }
      assert.equal(await journal.lookup(command), null);
    } finally { journal.close(); }
  });

  test('missing, replaced and linked files never silently initialize a new empty journal', async t => {
    const location = setup(t);
    const journal = openTestReviewJournal(location, owner);
    const file = join(location.directory, 'cup-review.sqlite');
    try {
      assert.throws(() => prepareTestReviewJournal(location.directory));
      assert.throws(() => openTestReviewJournal({ ...location, journalId: id(123) }, owner));
      assert.throws(() => openTestReviewJournal(location, { ...owner, environment: 'production' } as unknown as TestReviewAuthority));
      renameSync(file, file + '.old');
      await assert.rejects(journal.lookup(command));
      assert.throws(() => openTestReviewJournal(location, owner));
      assert.equal(existsSync(file), false);
      symlinkSync(file + '.old', file);
      assert.throws(() => openTestReviewJournal(location, owner));
      await assert.rejects(journal.lookup(command));
    } finally { journal.close(); }
  });
}
