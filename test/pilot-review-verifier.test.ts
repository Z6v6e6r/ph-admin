import * as assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestReviewJournal, prepareTestReviewJournal } from '../src/pilot-admin/review-journal';
import type { ReviewQuery, TestReviewerSource } from '../src/pilot-admin/review-verifier';
import { handoffKey, type ReviewReceipt } from '../src/pilot-admin/review-workplace';
import { openReviewTestHost } from './fixtures/pilot-review.host';
import { reviewerFixture } from './fixtures/pilot-review.reviewer';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const target = { tenantId: id(1), stationId: id(2), sellerId: id(3), day: '2030-01-15', actorId: id(4) };
const clock = () => Date.parse('2030-01-15T10:00:00Z');

if (process.argv[2] === '--independent-reader') {
  // A separate read-only process. Its input is an existing decision, never a request to create one.
  const page = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  process.once('message', query => {
    const { decisions, complete, ...reference } = page;
    assert.deepEqual(query, reference);
    assert.ok(complete && decisions.length === 1);
    if (process.argv[4] === 'lose-reply') process.exit(71);
    process.send!(page, () => process.exit(0));
  });
} else {
  test('a restarted independent reader returns the original decision after UNKNOWN with a single import', async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'cup-register-'));
    const external = mkdtempSync(join(realpathSync(tmpdir()), 'cup-independent-'));
    t.after(() => {
      rmSync(directory, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    });
    const location = prepareTestReviewJournal(directory);
    const file = join(external, 'decision.json');
    const { scope } = reviewerFixture(target, target.actorId, async () => null, clock());
    const { reviewer } = reviewerFixture(target, id(10), async () => null, clock());
    const lookups: ReviewQuery[] = [];
    const exits: (number | null)[] = [];
    const processes = new Set<number>();
    reviewer.lookup = async query => {
      lookups.push(query);
      const child = fork(__filename, ['--independent-reader', file, lookups.length === 1 ? 'lose-reply' : 'read'], {
        execArgv: ['-r', 'ts-node/register/transpile-only'], timeout: 3500
      });
      processes.add(child.pid!);
      let result: Awaited<ReturnType<TestReviewerSource['lookup']>> | undefined;
      child.once('message', value => { result = value as typeof result; });
      const exit = once(child, 'exit');
      child.send(query);
      const [code] = await exit;
      exits.push(code);
      if (code !== 0 || !result) throw Error('REVIEWER_OFFLINE');
      return result;
    };
    const authority = { environment: 'test' as const, authorized: () => true, decisionsAllowed: () => true };
    const workplace = { contractVersion: 1 as const, environment: 'test' as const, current: () => true,
      sellerId: target.sellerId, reports: { current: () => true, read: async () => assert.fail() } };
    const pilot = { ...target, environment: 'test' as const, listProfiles: async () => ({ ...target, complete: true,
      items: [{ taskId: id(8), reason: 'ambiguous_profile', state: 'open' }] }) };
    const options = { enableDecisions: true as const, location, ...location.initial, authority,
      scope, workplace, pilot, clock, reviewer };
    const host = openReviewTestHost(options);
    t.after(host.close);
    const view = await host.api.read('profiles');
    assert.ok('items' in view && view.items.length === 1);
    const { ref, proof } = view.items[0];
    assert.ok(ref && proof);
    const args = ['profiles', ref, proof] as const;
    const handoff = await host.api.handoff(...args);
    assert.equal(handoff.status, 'accepted');
    const key = handoffKey(target, ...args);
    const inspect = openTestReviewJournal(location, authority, clock);
    t.after(() => inspect.close());
    const prior = await inspect.lookup(Object.freeze({ ...target, environment: 'test', key,
      section: 'profiles', ref, proof })) as ReviewReceipt;
    const query = { key, receiptId: prior.receiptId, section: 'profiles' as const };
    const assigned = reviewer.current(query)!;
    const verdict = { key, receiptId: prior.receiptId, outcome: 'resolved', reviewerId: id(10),
      decisionId: id(12), decidedAt: prior.acceptedAt };
    const original = JSON.stringify({ ...query, grantId: assigned.grantId, complete: true, decisions: [verdict] });
    writeFileSync(file, original, { flag: 'wx', mode: 0o400 });
    assert.deepEqual(await host.api.requestReview(...args), { status: 'unknown' });
    assert.equal((await host.api.decision(...args)).status, 'pending');
    assert.equal(host.exportCheckpoint().checkpoint.decisions, 0);
    const accepted = await host.api.requestReview(...args);
    assert.equal(accepted.status, 'resolved');
    assert.deepEqual(await host.api.requestReview(...args), accepted);
    assert.deepEqual(await host.api.receipt(...args), handoff);
    const latest = host.exportCheckpoint();
    assert.equal(latest.checkpoint.handoffs, 1);
    assert.equal(latest.checkpoint.decisions, 1);
    host.close();
    const restarted = openReviewTestHost({ ...options, ...latest, reviewer: undefined });
    t.after(restarted.close);
    assert.deepEqual(await restarted.api.decision(...args), accepted);
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.deepEqual(exits, [71, 0]);
    assert.equal(processes.size, 2);
    assert.deepEqual(lookups, Array(2).fill({ ...query, grantId: assigned.grantId }));
    t.diagnostic('Distinct readers 2, exits 71/0, identical receipt queries 2, imports 1, offline readback passed');
  });
}
