import { residencyDigest, withinResidencyDeadline } from './residency-provider-observation';
import { freeResidencyScope } from './residency-admission-control';
import { Injectable, Logger, ServiceUnavailableException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { ResidencyProviderSyncService } from './residency-provider-sync.service';

const SCAN_BUDGET_MS = 180_000;
const ACTIVE_SLICE_MS = 90_000;
const MAX_ADDITIONS_PER_SCAN = 16;

const emptyMetrics = () => ({ state: 'CLEAR', confirmedPayments: 0, activeRights: 0, activated: 0,
  freeEnabled: false, freeCandidates: 0, freeVerified: 0, freeBound: 0, freeExcluded: 0, freeUnverified: 0,
  paidWithoutRights: 0, withinGrace: 0, noIssuedInstance: 0, unverified: 0, competingClients: 0, remainingPayments: 0 });

type PaymentScan = {
  references: Awaited<ReturnType<VivaAdminService['scanResidencyTransactions']>>;
  next: number;
  additions: number;
  refreshPending?: boolean;
  freeScopeDigest?: string;
  verified: Set<string>;
  expired: string[];
  metrics: ReturnType<typeof emptyMetrics>;
  windows: Map<string, { paidAt: number; until: number }[]>;
};

@Injectable()
export class ResidencyPublicPaymentWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ResidencyPublicPaymentWorker.name);
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private stage = 'idle';
  private pendingScan?: PaymentScan;
  private previousTransactions = new Set<string>();

  constructor(private readonly viva: VivaAdminService, private readonly owner: ResidencyProviderSyncService) {}

  private reportFailure(stage: 'discovery' | 'refresh' | 'candidate' | 'binding' | 'free' | 'expired', error: unknown) {
    // Whitelist internal categories only. Provider exceptions can contain personal data.
    const code = error instanceof ServiceUnavailableException ? (error.getResponse() as { code?: string }).code : '';
    const reason = error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT'
      : typeof code === 'string' && /^RESIDENCY_SYNC_(SCAN_TRANSIENT|PROVIDER_UNAVAILABLE|PAGINATION(_DUPLICATE|_LIMIT)?|STUDIO_SCOPE|TRANSACTION_LIST_DRIFT|DEADLINE|PAYMENT_AMOUNTS|ADMISSION_STOPPED|BINDING_CHANGED|PUBLIC_ACTIVATION_UNVERIFIED|PROVIDER_IDENTITY|PROVIDER_TIMESTAMP|PROVIDER_STATE|OBSERVATION_EXPIRED)$/.test(code)
        ? code : 'UNVERIFIED';
    this.logger.warn(JSON.stringify({ type: 'residency_scan_failure', stage, reason }));
  }

  onModuleInit() {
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
      if (this.stopped) return;
      let delay = mode === 'activate' ? 30_000 : 120_000;
      const started = Date.now();
      // Never abandon a potential commit or start a competing writer on timeout.
      const incomplete = () => this.logger.error(JSON.stringify({
        type: 'residency_public_viva', mode, ...emptyMetrics(), state: 'INCOMPLETE_SCAN',
        unverified: 1, sliceFailed: true
      }));
      const watchdog = setTimeout(() => {
        this.logger.error(JSON.stringify({
          type: 'residency_scan_stalled', stage: this.stage, elapsedMs: Date.now() - started
        }));
        incomplete();
      }, SCAN_BUDGET_MS + 5000);
      watchdog.unref();
      try {
        const metrics = await this.runCycle({ studios, studioId, graceMinutes, activate: mode === 'activate' });
        const log = JSON.stringify({ type: 'residency_public_viva', mode, ...metrics });
        if (metrics.state === 'CLEAR') this.logger.log(log);
        else this.logger.warn(log);
        if (mode === 'activate' && metrics.state === 'IN_PROGRESS' && !metrics.sliceFailed) delay = 5000;
      } catch {
        this.pendingScan = undefined;
        this.logger.error(JSON.stringify({ type: 'residency_scan_failure', stage: this.stage, reason: 'UNEXPECTED' }));
        incomplete();
      } finally {
        clearTimeout(watchdog);
        this.stage = 'idle';
        if (!this.stopped) {
          this.timer = setTimeout(() => void scan(), delay);
          this.timer.unref();
        }
      }
    };
    this.timer = setTimeout(() => void scan(), 0);
    this.timer.unref();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  async runCycle(settings: { studios: number; studioId: string; graceMinutes: number; activate: boolean }) {
    const started = Date.now();
    const deadline = started + SCAN_BUDGET_MS;
    let scan = this.pendingScan;
    const previousErrors = scan?.metrics.unverified ?? 0;
    if (!scan) {
      const metrics = emptyMetrics();
      try {
        this.stage = 'discovery';
        const references = await withinResidencyDeadline(() =>
          this.viva.scanResidencyTransactions(settings.studios, settings.studioId, deadline), deadline);
        // A previous sighting changes order only. Every transaction still gets fresh provider evidence.
        if (settings.activate) {
          references.sort((a, b) => Number(this.previousTransactions.has(a.transactionId))
            - Number(this.previousTransactions.has(b.transactionId)));
        }
        scan = { references, next: 0, additions: 0, verified: new Set(), expired: [], metrics, windows: new Map() };
        this.pendingScan = scan;
      } catch (error) {
        this.reportFailure('discovery', error);
        return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: 1, sliceFailed: true };
      }
    } else if (settings.activate && !this.stopped) {
      // Pick up purchases made during a long scan without restarting it or running a second writer.
      const pending = scan;
      try {
        this.stage = 'refresh';
        const refreshDeadline = started + 60_000;
        const fresh = await withinResidencyDeadline(() =>
          this.viva.scanResidencyTransactions(settings.studios, settings.studioId, refreshDeadline), refreshDeadline);
        const known = new Map(pending.references.map(r => [r.transactionId, r.clientId]));
        if (fresh.some(r => known.has(r.transactionId) && known.get(r.transactionId) !== r.clientId)) {
          this.pendingScan = undefined;
          return { ...emptyMetrics(), state: 'INCOMPLETE_SCAN', unverified: 1, sliceFailed: true };
        }
        const incoming = fresh.filter(r => !known.has(r.transactionId));
        const additions = incoming.slice(0, MAX_ADDITIONS_PER_SCAN - pending.additions);
        // A changed cohort or deferred overflow must never certify a complete reconciliation.
        if (fresh.length - incoming.length !== known.size || incoming.length > additions.length) {
          pending.metrics.unverified += 1;
        }
        pending.references.splice(pending.next, 0, ...additions);
        pending.additions += additions.length;
        // Only a new complete discovery can clear a transport failure. Candidate,
        // identity, coverage and overflow errors remain in the cumulative count.
        pending.refreshPending = false;
      } catch (error) {
        this.reportFailure('refresh', error);
        if (error instanceof ServiceUnavailableException
          && (error.getResponse() as { code?: string }).code === 'RESIDENCY_SYNC_SCAN_TRANSIENT') {
          pending.refreshPending = true;
        } else {
          pending.metrics.unverified += 1;
        }
      }
    }
    const { references, metrics, windows } = scan;
    const readScope = () => {
      this.stage = 'scope';
      return withinResidencyDeadline(() => freeResidencyScope(process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID ?? ''),
        Date.now() + 3000);
    };
    const scope = settings.activate ? await readScope() : null;
    const includeFree = scope?.writable === true;
    const scopeDigest = residencyDigest(scope);
    if (scan.freeScopeDigest && scan.freeScopeDigest !== scopeDigest) {
      this.pendingScan = undefined;
      return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: metrics.unverified + 1, sliceFailed: true };
    }
    scan.freeScopeDigest = scopeDigest;
    metrics.freeEnabled = includeFree;
    while (scan.next < references.length) {
      if (this.stopped || Date.now() + 32_000 > deadline
        || (settings.activate && Date.now() >= started + ACTIVE_SLICE_MS)) {
        return { ...metrics, state: 'IN_PROGRESS', remainingPayments: references.length - scan.next,
          unverified: metrics.unverified + Number(!!scan.refreshPending),
          sliceFailed: !!scan.refreshPending || metrics.unverified > previousErrors };
      }
      const reference = references[scan.next++];
      let stage: 'candidate' | 'binding' | 'expired' = 'candidate';
      try {
        this.stage = 'candidate';
        const readDeadline = Math.min(deadline, Date.now() + 12_000);
        const candidate = await withinResidencyDeadline(() =>
          this.viva.readResidencyPaymentCandidate(reference, readDeadline, includeFree), readDeadline);
        // Gifts are not sales. Errors still invalidate the completed coverage check.
        if (candidate?.freeIssue) {
          if (includeFree && !this.stopped) {
            metrics.freeCandidates += 1;
            try {
              if (!candidate.clientSubscriptionId) throw Error('FREE_INSTANCE_MISSING');
              this.stage = 'free';
              const state = await this.owner.reconcileFreeIssue({ providerClientId: reference.clientId,
                providerTransactionId: reference.transactionId, clientSubscriptionId: candidate.clientSubscriptionId });
              if (state === 'OUT_OF_SCOPE' || state === 'INELIGIBLE') metrics.freeExcluded += 1;
              else {
                metrics.freeVerified += 1;
                if (state === 'BOUND') metrics.freeBound += 1;
              }
            } catch (error) {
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
        const own = windows.get(reference.clientId) ?? [];
        own.push({ paidAt: candidate.paidAt, until: candidate.until });
        windows.set(reference.clientId, own);
        if (!candidate.clientSubscriptionId) metrics.noIssuedInstance += 1;
        let active = false;
        if (candidate.eligible && candidate.clientSubscriptionId) {
          this.stage = stage = 'binding';
          const result = await this.owner.reconcilePublicPayment({
            providerClientId: reference.clientId, providerTransactionId: reference.transactionId,
            clientSubscriptionId: candidate.clientSubscriptionId
          }, settings.activate && !this.stopped);
          active = result.active;
          if (result.activated && active) metrics.activated += 1;
        }
        if (active) {
          metrics.activeRights += 1;
          scan.verified.add(reference.transactionId);
        }
        else if (Date.now() - candidate.paidAt >= settings.graceMinutes * 60_000) {
          metrics.paidWithoutRights += 1;
          // Record the real gap even when a separate operator decision may explain it.
          if (!candidate.eligible && candidate.clientSubscriptionId && 'expiredDigest' in candidate && candidate.expiredDigest) {
            this.stage = stage = 'expired';
            const row = await withinResidencyDeadline(() => this.owner.expiredPaymentEvidence({ providerClientId: reference.clientId,
              providerTransactionId: reference.transactionId, clientSubscriptionId: candidate.clientSubscriptionId! },
              candidate, deadline), Math.min(deadline, Date.now() + 10_000));
            scan.expired.push(row.purchase + '/' + row.proof + '/' + row.until);
          }
        }
        else metrics.withinGrace += 1;
      } catch (error) {
        this.reportFailure(stage, error);
        metrics.unverified += 1;
      }
    }
    if (settings.activate && residencyDigest(await readScope()) !== scopeDigest) {
      this.pendingScan = undefined;
      return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: metrics.unverified + 1, sliceFailed: true };
    }
    this.previousTransactions = scan.verified;
    this.pendingScan = undefined;
    metrics.competingClients = [...windows.values()].filter(own => {
      own.sort((a, b) => a.paidAt - b.paidAt);
      return own.some((window, index) => index > 0 && own[index - 1].until > window.paidAt);
    }).length;
    if (scan.refreshPending) metrics.unverified += 1;
    if (metrics.unverified) metrics.state = 'INCOMPLETE';
    else if (metrics.paidWithoutRights || metrics.competingClients) metrics.state = 'ALERT';
    return { ...metrics, expiredCandidates: scan.expired.length,
      expiredSet: residencyDigest(scan.expired.sort()), sliceFailed: metrics.unverified > previousErrors };
  }
}
