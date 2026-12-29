import { CheckoutRecovery } from './checkout-recovery';
import { isDeepStrictEqual } from 'node:util';
import { residencyDigest } from './residency-provider-observation';
import { continuousResidencyScanKey, freeResidencyScope, residencyPaidRecoveryFingerprint, residencyPaymentRechecks } from './residency-admission-control';
import { Injectable, Logger, ServiceUnavailableException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { ResidencyProviderSyncService } from './residency-provider-sync.service';

const SCAN_BUDGET_MS = 180_000;
const ACTIVE_SLICE_MS = 90_000;
// Leave 10s of the active slice for scope and at least one candidate start.
// A slow page plus its single retry can consume 32.3s of the refresh.
const REFRESH_BUDGET_MS = ACTIVE_SLICE_MS - 10_000;
const MAX_ADDITIONS_PER_SCAN = 16;
// Bound the next start independently of the prefix. The 8-minute heartbeat
// still requires a completed full scan, even if it takes multiple slices.
const FULL_INTERVAL_MS = 150_000;
const RECENT_BUDGET_MS = 60_000;
const OVERLAP_MS = 60_000;
type Checkpoint = { since: number; completed: number; policy: string; scope: string };
type ScanStage = 'discovery' | 'refresh' | 'scope' | 'candidate' | 'binding' | 'free' | 'expired';
type ScanSettings = { studios: number; studioId: string; graceMinutes: number; activate: boolean };
class ScanInterrupted extends Error {}

const emptyMetrics = () => ({ state: 'CLEAR', confirmedPayments: 0, settledPayments: 0, activeRights: 0, activated: 0,
  freeEnabled: false, freeCandidates: 0, freeVerified: 0, freeBound: 0, freeExcluded: 0, freeUnverified: 0,
  paidWithoutRights: 0, withinGrace: 0, noIssuedInstance: 0, unverified: 0, competingClients: 0, remainingPayments: 0 });

type ScanResult = ReturnType<typeof emptyMetrics> & {
  sliceFailed: boolean;
  expiredCandidates?: number;
  expiredSet?: string;
  paymentRecheckDigest?: string;
  stage?: ScanStage;
  reason?: string;
};

type BindingHint = { clientId: string; clientSubscriptionId: string; until: number };
type PaymentScan = {
  references: Awaited<ReturnType<VivaAdminService['scanResidencyTransactions']>>;
  next: number;
  additions: number;
  refreshRetryUsed?: boolean;
  scopeDigest?: string;
  verified: Set<string>;
  bindings: Map<string, BindingHint>;
  expired: string[];
  metrics: ReturnType<typeof emptyMetrics>;
  windows: Map<string, { paidAt: number; until: number }[]>;
};

@Injectable()
export class ResidencyPublicPaymentWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ResidencyPublicPaymentWorker.name);
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private running = false;
  private stalled = false;
  private stage: ScanStage = 'discovery';
  private reading?: AbortController;
  private outstandingReads = 0;
  private pendingScan?: PaymentScan;
  private previousTransactions = new Set<string>();
  private previousBindings = new Map<string, BindingHint>();
  private checkpoint?: Checkpoint;
  private nextPollAfter = 0;

  constructor(private readonly viva: VivaAdminService, private readonly owner: ResidencyProviderSyncService,
    private readonly checkout?: CheckoutRecovery) {}

  private reportFailure(stage: ScanStage, error: unknown) {
    // Whitelist internal categories only. Provider exceptions can contain personal data.
    const code = error instanceof ServiceUnavailableException ? (error.getResponse() as { code?: string }).code : '';
    const reason = error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT'
      : typeof code === 'string' && /^RESIDENCY_SYNC_(SCAN_TRANSIENT|PROVIDER_UNAVAILABLE|PAGINATION(_DUPLICATE|_LIMIT)?|STUDIO_SCOPE|TRANSACTION_LIST_DRIFT|DEADLINE|PAYMENT_AMOUNTS|ADMISSION_STOPPED|BINDING_CHANGED|PUBLIC_ACTIVATION_UNVERIFIED|PROVIDER_IDENTITY|PROVIDER_TIMESTAMP|PROVIDER_STATE|OBSERVATION_EXPIRED)$/.test(code)
        ? code : 'UNVERIFIED';
    this.logger.warn(JSON.stringify({ type: 'residency_scan_failure', stage, reason }));
  }

  onModuleInit() {
    if (this.timer || this.stopped) return;
    const mode = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
    if (!mode || mode === 'off') return;
    const studios = Number(process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS);
    const graceMinutes = Number(process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_ALERT_GRACE_MINUTES);
    const studioId = process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID ?? '';
    if (!['monitor', 'activate'].includes(mode) || !Number.isSafeInteger(studios) || studios < 1 || studios > 100
      || !Number.isSafeInteger(graceMinutes) || graceMinutes < 1 || graceMinutes > 1_440
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(studioId)) {
      this.logger.error(JSON.stringify({ type: 'residency_public_viva', state: 'CONFIG_INVALID' }));
      return;
    }
    const scan = async () => {
      let delay = mode === 'activate' ? 30_000 : 120_000;
      // One bounded, read-only poll between full sweeps. Never advance the
      // checkpoint from a prefix or publish it as a full worker heartbeat.
      const checkpoint = this.checkpoint;
      this.checkpoint = undefined;
      try {
        if (checkpoint && mode === 'activate' && !this.pendingScan && !this.outstandingReads) {
          const remaining = await this.pollRecent(checkpoint, studios, studioId);
          if (this.stopped) return;
          if (remaining > 0) { delay = remaining; return; }
        }
        const publishBefore = Date.now() + SCAN_BUDGET_MS;
        const result = await this.runCycle({ studios, studioId, graceMinutes, activate: mode === 'activate' });
        if (this.stopped) return;
        const metrics = Date.now() >= publishBefore ? this.interruptScan(true) : result;
        if (metrics.sliceFailed || metrics.state === 'INCOMPLETE_SCAN') this.checkpoint = undefined;
        const log = JSON.stringify({ type: 'residency_public_viva', mode, ...metrics });
        if (metrics.state === 'CLEAR') this.logger.log(log);
        else this.logger.warn(log);
        if (mode === 'activate' && metrics.state === 'IN_PROGRESS' && !metrics.sliceFailed) delay = 5_000;
      } catch {
        this.logger.error(JSON.stringify({ type: 'residency_public_viva', mode, state: 'INCOMPLETE_SCAN',
          stage: this.stage, unverified: 1, reason: 'UNEXPECTED_FAILURE' }));
      } finally {
        if (!this.stopped) {
          this.timer = setTimeout(() => void scan(), delay);
          this.timer.unref();
        }
      }
    };
    this.timer = setTimeout(() => void scan(), 0);
    this.timer.unref();
  }

  private async pollRecent(checkpoint: Checkpoint, studios: number, studioId: string): Promise<number> {
    const checkout = this.checkout;
    const start = Date.now();
    const due = checkpoint.completed + FULL_INTERVAL_MS;
    const deadline = Math.min(due, start + RECENT_BUDGET_MS);
    if (this.running || this.stopped || start < checkpoint.completed || start + RECENT_BUDGET_MS > due
      || !checkout?.residencyWatchReady()) return 0;
    this.running = true;
    let rows = 0, outcome = 'RECHECK', stage = 'scope';
    try {
      const tenant = process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID ?? '';
      const readScope = async () => {
        const scope = { free: await freeResidencyScope(tenant), purchases: await residencyPaymentRechecks(tenant) };
        if (residencyDigest(scope) !== checkpoint.scope || !scope.purchases
          || await continuousResidencyScanKey(tenant) !== checkpoint.policy) throw new ScanInterrupted();
        return new Set(scope.purchases);
      };
      const rechecks = await this.readOnly('scope', Math.min(start + 5000, deadline), readScope);
      stage = 'discovery';
      const { payments } = await this.readOnly('discovery', deadline, signal =>
        this.viva.recentResidencyPayments(studios, studioId, checkpoint.since, deadline, signal));
      rows = payments.length;
      stage = 'binding';
      const until = Math.min(deadline, Date.now() + 6000);
      const covered = await this.readOnly('binding', until, async () => {
        // The invoice watcher may already have issued a new payment. Uncovered,
        // disputed or ambiguous purchases go straight to the normal authority.
        if (rows) {
          if (payments.some(row => !row.listed)) return false;
          const receipts = await this.owner.settledPublicPayments(payments, until, rechecks);
          if (!payments.every(row => receipts.has(row.transactionId))) return false;
          await readScope();
          return (await checkout.residencyDisputes([...receipts.keys()], until)).size === 0;
        }
        await readScope();
        return true;
      });
      const now = Date.now();
      if (!covered || now < start || now >= due || !checkout.residencyWatchReady()) return 0;
      outcome = 'COVERED';
      return due - now;
    } catch {
      // A prefix cannot establish absence, especially for refunds, older changes
      // or a provider timeout. Resume full discovery, without replaying a write.
      outcome = 'INCOMPLETE';
      this.nextPollAfter = Date.now() + 300_000;
      return 0;
    } finally {
      this.running = false;
      this.logger.log(JSON.stringify({ type: 'residency_recent_payments', outcome, stage, rows, elapsedMs: Date.now() - start }));
    }
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.reading?.abort();
  }

  // Promise continuations can run before an overdue timer callback.
  private requireTime(until: number) {
    if (this.stalled || this.stopped || Date.now() >= until) throw new ScanInterrupted();
  }

  private interruptScan(stalled: boolean): ScanResult {
    this.pendingScan = undefined;
    return { ...emptyMetrics(), state: 'INCOMPLETE_SCAN', unverified: 1, sliceFailed: true,
      stage: this.stage, reason: stalled ? 'SCAN_STALLED' : 'READ_INTERRUPTED' };
  }

  // Only side-effect-free reads may lose this race. Detached results never enter the scan.
  private async readOnly<T>(stage: Exclude<ScanStage, 'free'>,
    deadline: number, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.stage = stage;
    // Bound even a broken transport that ignores abort. Permit one replacement read.
    this.requireTime(deadline);
    if (this.outstandingReads >= 2) throw new ScanInterrupted();
    const controller = new AbortController();
    this.reading = controller;
    const timeout = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new ScanInterrupted()), { once: true });
    });
    this.outstandingReads++;
    try {
      const task = Promise.resolve().then(() => {
        this.requireTime(deadline);
        return read(controller.signal);
      }).finally(() => this.outstandingReads--);
      const result = await Promise.race([task, cancelled]);
      this.requireTime(deadline);
      return result;
    } catch (error) {
      this.requireTime(deadline);
      throw error;
    } finally {
      clearTimeout(timeout);
      this.reading = undefined;
    }
  }

  async runCycle(settings: ScanSettings): Promise<ScanResult> {
    if (this.running || this.stopped) throw new ScanInterrupted();
    this.running = true;
    this.checkpoint = undefined;
    this.stalled = false;
    const started = Date.now();
    const watchdog = setTimeout(() => {
      this.stalled = true;
      this.reading?.abort();
      // Never release the writer slot on a timeout. An in-flight commit may still succeed.
      this.logger.error(JSON.stringify({ type: 'residency_public_viva', mode: settings.activate ? 'activate' : 'monitor',
        state: 'INCOMPLETE_SCAN', unverified: 1, stage: this.stage, reason: 'SCAN_STALLED',
        elapsedMs: Date.now() - started, position: this.pendingScan?.next ?? 0 }));
    }, SCAN_BUDGET_MS);
    try {
      const metrics = await this.scanSlice(settings, started);
      this.requireTime(started + SCAN_BUDGET_MS);
      return metrics;
    } catch (error) {
      const stalled = this.stalled || Date.now() >= started + SCAN_BUDGET_MS;
      if (stalled || error instanceof ScanInterrupted) return this.interruptScan(stalled);
      this.pendingScan = undefined;
      throw error;
    } finally {
      clearTimeout(watchdog);
      this.running = false;
    }
  }

  private async settled(references: PaymentScan['references'], deadline: number, rechecks: ReadonlySet<string>,
    finalScopeMatches?: () => Promise<boolean>) {
    const listed = references.filter(r => r.listed && r.listed.until > Date.now());
    const checkout = this.checkout;
    if (!listed.length || !checkout) return new Map<string, string>();
    const until = Math.min(deadline, Date.now() + 6000);
    try {
      return await this.readOnly('binding', until, async () => {
        const receipts = await this.owner.settledPublicPayments(listed, until, rechecks);
        this.requireTime(until);
        if (finalScopeMatches && !await finalScopeMatches()) throw new ScanInterrupted();
        this.requireTime(until);
        // Read the dispute veto last. A reopened review during the local checks must win.
        if (receipts.size) {
          const disputes = await checkout.residencyDisputes([...receipts.keys()], until);
          for (const id of disputes) receipts.delete(id);
        }
        return receipts;
      });
    } catch (error) {
      this.reportFailure('binding', error);
      throw new ScanInterrupted();
    }
  }

  private async scanSlice(settings: ScanSettings, started: number): Promise<ScanResult> {
    const deadline = started + SCAN_BUDGET_MS;
    let scan = this.pendingScan;
    const firstSlice = !scan;
    const previousErrors = scan?.metrics.unverified ?? 0;
    if (!scan) {
      const metrics = emptyMetrics();
      try {
        const references = await this.readOnly('discovery', deadline, signal =>
          this.viva.scanResidencyTransactions(settings.studios, settings.studioId, deadline, signal, settings.activate));
        // Prioritize new payments. The local batch below moves already settled payments behind all unresolved ones.
        if (settings.activate) {
          references.sort((a, b) => Number(this.previousTransactions.has(a.transactionId))
            - Number(this.previousTransactions.has(b.transactionId)));
        }
        scan = { references, next: 0, additions: 0, verified: new Set(), bindings: new Map(), expired: [], metrics, windows: new Map() };
        this.pendingScan = scan;
      } catch (error) {
        if (error instanceof ScanInterrupted) throw error;
        this.reportFailure('discovery', error);
        return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: 1, sliceFailed: true };
      }
    } else if (settings.activate && !this.stopped) {
      // Pick up purchases made during a long scan without restarting it or running a second writer.
      const pending = scan;
      const refreshDeadline = started + REFRESH_BUDGET_MS;
      try {
        const fresh = await this.readOnly('refresh', refreshDeadline, signal =>
          this.viva.scanResidencyTransactions(settings.studios, settings.studioId, refreshDeadline, signal, true));
        const known = new Map(pending.references.map(r => [r.transactionId, r]));
        if (fresh.some(r => known.has(r.transactionId) && !isDeepStrictEqual(known.get(r.transactionId), r))) {
          this.pendingScan = undefined;
          return { ...emptyMetrics(), state: 'INCOMPLETE_SCAN', unverified: 1, sliceFailed: true };
        }
        const incoming = fresh.filter(r => !known.has(r.transactionId));
        const additions = incoming.slice(0, MAX_ADDITIONS_PER_SCAN - pending.additions);
        // A missing reference must never be processed from a stale list.
        // On recovery, require enough room to include every new purchase as well.
        const overflow = incoming.length > additions.length;
        if (fresh.length - incoming.length !== known.size || (pending.refreshRetryUsed && overflow)) {
          this.pendingScan = undefined;
          return { ...emptyMetrics(), state: 'INCOMPLETE_SCAN', stage: 'refresh', unverified: 1, sliceFailed: true };
        }
        if (overflow) pending.metrics.unverified += 1;
        pending.references.splice(pending.next, 0, ...additions);
        pending.additions += additions.length;
      } catch (error) {
        // Retry only a read-only refresh. A stopped worker, exhausted writer budget
        // or saturated read slots must still invalidate the whole scan.
        this.requireTime(deadline);
        const timedOut = error instanceof ScanInterrupted && Date.now() >= refreshDeadline;
        const transient = error instanceof ServiceUnavailableException
          && (error.getResponse() as { code?: string }).code === 'RESIDENCY_SYNC_SCAN_TRANSIENT';
        this.reportFailure('refresh', error);
        if (!timedOut && !transient) {
          if (error instanceof ScanInterrupted) throw error;
          this.pendingScan = undefined;
          return { ...emptyMetrics(), state: 'INCOMPLETE_SCAN', stage: 'refresh', unverified: 1, sliceFailed: true };
        }
        // Keep no partial pages. Retry the whole list once per scan, before any more
        // writes. An incomplete list must never advance the cursor or certify coverage.
        if (pending.refreshRetryUsed || this.outstandingReads >= 2) throw new ScanInterrupted();
        pending.refreshRetryUsed = true;
        return { ...pending.metrics, state: 'IN_PROGRESS', stage: 'refresh',
          reason: timedOut ? 'REFRESH_DEADLINE' : 'REFRESH_TRANSIENT',
          remainingPayments: pending.references.length - pending.next,
          unverified: pending.metrics.unverified + 1, sliceFailed: true };
      }
    }
    const { references, metrics, windows } = scan;
    const tenantId = process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID ?? '';
    const readScope = async () => ({
      free: await freeResidencyScope(tenantId), purchases: await residencyPaymentRechecks(tenantId)
    });
    const scope = settings.activate
      ? await this.readOnly('scope', Math.min(deadline, Date.now() + 5000), readScope) : null;
    const includeFree = scope?.free?.writable === true;
    const rechecks = scope?.purchases ? new Set(scope.purchases) : null;
    const scopeDigest = residencyDigest(scope);
    if (scan.scopeDigest && scan.scopeDigest !== scopeDigest) {
      this.pendingScan = undefined;
      return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: metrics.unverified + 1, sliceFailed: true };
    }
    scan.scopeDigest = scopeDigest;
    metrics.freeEnabled = includeFree;
    const recordPayment = (clientId: string, payment: { paidAt: number; until: number }) => {
      const own = windows.get(clientId) ?? [];
      own.push({ paidAt: payment.paidAt, until: payment.until });
      windows.set(clientId, own);
    };
    // Keep settled receipts at the tail until every outstanding detail has been processed.
    // On a slice refresh reclassify the tail from scratch, including any newly opened disputes.
    const settled = rechecks ? await this.settled(references.slice(scan.next), deadline, rechecks) : new Map<string, string>();
    const deferred = references.slice(scan.next).filter(r => settled.has(r.transactionId));
    if (deferred.length) {
      const urgent = references.slice(scan.next).filter(r => !settled.has(r.transactionId));
      scan.references = references.slice(0, scan.next).concat(urgent, deferred);
    }
    while (scan.next < references.length - deferred.length) {
      if (this.stopped || Date.now() + 32_000 > deadline
        || (settings.activate && Date.now() >= started + ACTIVE_SLICE_MS)) {
        return { ...metrics, state: 'IN_PROGRESS', remainingPayments: references.length - scan.next,
          unverified: metrics.unverified,
          sliceFailed: metrics.unverified > previousErrors };
      }
      const reference = scan.references[scan.next++];
      let stage: 'candidate' | 'binding' | 'expired' = 'candidate';
      try {
        const readUntil = Math.min(deadline, Date.now() + 30_000);
        // Skip redundant discovery reads only when a fresh check proves the same active right.
        // Never replay a previous result or use this shortcut to grant a missing right.
        const hint = rechecks && this.previousBindings.get(reference.transactionId);
        if (hint && hint.clientId === reference.clientId && hint.until > Date.now()
          && !rechecks.has(residencyPaidRecoveryFingerprint({ tenantId, providerClientId: reference.clientId,
            providerTransactionId: reference.transactionId, clientSubscriptionId: hint.clientSubscriptionId }))) {
          stage = 'binding';
          let payment;
          try {
            payment = await this.readOnly('binding', readUntil, () => this.owner.recheckPublicPayment({
              providerClientId: reference.clientId, providerTransactionId: reference.transactionId,
              clientSubscriptionId: hint.clientSubscriptionId
            }));
          } catch (error) {
            if (error instanceof ScanInterrupted) throw error;
            this.requireTime(readUntil);
            // Re-discover a removed or replaced instance, but do not certify a failed read.
            this.reportFailure('binding', error);
            metrics.unverified += 1;
          }
          this.requireTime(readUntil);
          if (payment) {
            metrics.confirmedPayments += 1;
            metrics.activeRights += 1;
            recordPayment(reference.clientId, payment);
            scan.verified.add(reference.transactionId);
            scan.bindings.set(reference.transactionId, { ...hint, until: payment.until });
            continue;
          }
          this.previousBindings.delete(reference.transactionId);
          stage = 'candidate';
        }
        const candidate = await this.readOnly('candidate', readUntil, signal =>
          this.viva.readResidencyPaymentCandidate(reference, readUntil, includeFree, signal));
        this.requireTime(readUntil);
        // Gifts are not sales. Errors still invalidate the completed coverage check.
        if (candidate?.freeIssue) {
          if (includeFree && !this.stopped) {
            metrics.freeCandidates += 1;
            try {
              if (!candidate.clientSubscriptionId) throw Error('FREE_INSTANCE_MISSING');
              this.stage = 'free';
              this.requireTime(readUntil);
              const state = await this.owner.reconcileFreeIssue({ providerClientId: reference.clientId,
                providerTransactionId: reference.transactionId, clientSubscriptionId: candidate.clientSubscriptionId });
              this.requireTime(deadline);
              if (state === 'OUT_OF_SCOPE' || state === 'INELIGIBLE') metrics.freeExcluded += 1;
              else {
                metrics.freeVerified += 1;
                if (state === 'BOUND') metrics.freeBound += 1;
              }
            } catch (error) {
              if (error instanceof ScanInterrupted) throw error;
              this.requireTime(deadline);
              this.reportFailure('free', error);
              metrics.freeUnverified += 1;
              metrics.unverified += 1;
              this.logger.warn(JSON.stringify({ type: 'residency_free_issue', state: 'UNVERIFIED' }));
            }
          }
          continue;
        }
        if (!candidate || candidate.reversed) continue;
        metrics.confirmedPayments += 1;
        recordPayment(reference.clientId, candidate);
        if (!candidate.clientSubscriptionId) metrics.noIssuedInstance += 1;
        let active = false;
        if (candidate.eligible && candidate.clientSubscriptionId) {
          stage = 'binding';
          this.stage = stage;
          const binding = {
            providerClientId: reference.clientId, providerTransactionId: reference.transactionId,
            clientSubscriptionId: candidate.clientSubscriptionId
          };
          this.requireTime(readUntil);
          // Only monitor is read-only. Never race an activation against a timeout.
          const result = settings.activate
            ? await this.owner.reconcilePublicPayment(binding, true)
            : await this.readOnly('binding', Math.min(deadline, Date.now() + 32_000),
              () => this.owner.reconcilePublicPayment(binding, false));
          this.requireTime(deadline);
          active = result.active;
          if (result.activated && active) metrics.activated += 1;
        }
        if (active) {
          metrics.activeRights += 1;
          scan.verified.add(reference.transactionId);
          if (settings.activate && candidate.clientSubscriptionId && 'standardCard' in candidate && candidate.standardCard) {
            scan.bindings.set(reference.transactionId, { clientId: reference.clientId,
              clientSubscriptionId: candidate.clientSubscriptionId, until: candidate.until });
          }
        }
        else if (Date.now() - candidate.paidAt >= settings.graceMinutes * 60_000) {
          metrics.paidWithoutRights += 1;
          // Record the real gap even when a separate operator decision may explain it.
          if (!candidate.eligible && candidate.clientSubscriptionId && 'expiredDigest' in candidate && candidate.expiredDigest) {
            stage = 'expired';
            const row = await this.readOnly('expired', deadline, () => this.owner.expiredPaymentEvidence({ providerClientId: reference.clientId,
              providerTransactionId: reference.transactionId, clientSubscriptionId: candidate.clientSubscriptionId },
              candidate, deadline));
            scan.expired.push(row.purchase + '/' + row.proof + '/' + row.until);
          }
        }
        else metrics.withinGrace += 1;
      } catch (error) {
        if (error instanceof ScanInterrupted) throw error;
        this.requireTime(deadline);
        this.reportFailure(stage, error);
        metrics.unverified += 1;
      }
    }
    // On the fast path seal the operator inputs inside the bounded read, before the final dispute veto.
    const scopeMatches = async () => residencyDigest(await readScope()) === scopeDigest;
    if (deferred.length && (!rechecks || !isDeepStrictEqual(settled,
      await this.settled(deferred, deadline, rechecks, scopeMatches)))) {
      this.pendingScan = undefined;
      return { ...metrics, state: 'INCOMPLETE_SCAN', stage: 'binding', unverified: metrics.unverified + 1, sliceFailed: true };
    }
    if (settings.activate && !deferred.length
      && !await this.readOnly('scope', Math.min(deadline, Date.now() + 5000), scopeMatches)) {
      this.pendingScan = undefined;
      return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: metrics.unverified + 1, sliceFailed: true };
    }
    for (const reference of deferred) {
      if (!reference.listed || reference.listed.until <= Date.now()) throw new ScanInterrupted();
      metrics.settledPayments++;
      metrics.confirmedPayments++;
      metrics.activeRights++;
      recordPayment(reference.clientId, reference.listed);
      scan.verified.add(reference.transactionId);
    }
    metrics.competingClients = [...windows.values()].filter(own => {
      own.sort((a, b) => a.paidAt - b.paidAt);
      return own.some((window, index) => index > 0 && own[index - 1].until > window.paidAt);
    }).length;
    if (metrics.unverified) metrics.state = 'INCOMPLETE';
    else if (metrics.paidWithoutRights || metrics.competingClients) metrics.state = 'ALERT';
    const expiredSet = residencyDigest(scan.expired.sort());
    this.requireTime(deadline);
    this.previousTransactions = scan.verified;
    this.previousBindings = metrics.unverified ? new Map() : scan.bindings;
    this.pendingScan = undefined;
    // Only a successful single-slice full pass can delay the next one. Use the
    // START, not the end: a payment can arrive while a different studio is read.
    if (settings.activate && firstSlice && this.timer && started >= this.nextPollAfter
      && this.checkout?.residencyWatchReady() && scope?.purchases
      && metrics.settledPayments > 0 && !metrics.unverified && !metrics.remainingPayments
      && !metrics.noIssuedInstance && !metrics.withinGrace && !metrics.freeUnverified
      && metrics.paidWithoutRights === scan.expired.length
      && scan.expired.every(key => rechecks?.has(key.split('/')[0]))
      && !this.outstandingReads) {
      const policy = await this.readOnly('scope', Math.min(deadline, Date.now() + 1500),
        () => continuousResidencyScanKey(tenantId)).catch(() => null);
      if (policy) this.checkpoint = { since: started - OVERLAP_MS, completed: Date.now(), policy, scope: scopeDigest };
    }
    return { ...metrics, expiredCandidates: scan.expired.length,
      ...(metrics.settledPayments ? { paymentRecheckDigest: residencyDigest(scope?.purchases) } : {}),
      expiredSet, sliceFailed: metrics.unverified > previousErrors };
  }
}
