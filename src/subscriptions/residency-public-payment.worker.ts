import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { ResidencyProviderSyncService } from './residency-provider-sync.service';

const SCAN_BUDGET_MS = 180_000;

const emptyMetrics = () => ({ state: 'CLEAR', confirmedPayments: 0, activeRights: 0, activated: 0,
  paidWithoutRights: 0, withinGrace: 0, noIssuedInstance: 0, unverified: 0, competingClients: 0, remainingPayments: 0 });

type PaymentScan = {
  references: Awaited<ReturnType<VivaAdminService['scanResidencyTransactions']>>;
  next: number;
  metrics: ReturnType<typeof emptyMetrics>;
  windows: Map<string, { paidAt: number; until: number }[]>;
};

@Injectable()
export class ResidencyPublicPaymentWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ResidencyPublicPaymentWorker.name);
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private pendingScan?: PaymentScan;

  constructor(private readonly viva: VivaAdminService, private readonly owner: ResidencyProviderSyncService) {}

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
      const metrics = await this.runCycle({ studios, studioId, graceMinutes, activate: mode === 'activate' });
      const log = JSON.stringify({ type: 'residency_public_viva', mode, ...metrics });
      if (metrics.state === 'CLEAR') this.logger.log(log);
      else this.logger.warn(log);
      if (!this.stopped) {
        this.timer = setTimeout(() => void scan(), 120_000);
        this.timer.unref();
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
    const deadline = Date.now() + SCAN_BUDGET_MS;
    if (!this.pendingScan) {
      const metrics = emptyMetrics();
      try {
        const references = await this.viva.scanResidencyTransactions(settings.studios, settings.studioId, deadline);
        this.pendingScan = { references, next: 0, metrics, windows: new Map() };
      } catch {
        return { ...metrics, state: 'INCOMPLETE_SCAN', unverified: 1 };
      }
    }
    const scan = this.pendingScan;
    const { references, metrics, windows } = scan;
    while (scan.next < references.length) {
      if (this.stopped || Date.now() + 32_000 > deadline) {
        return { ...metrics, state: 'IN_PROGRESS', remainingPayments: references.length - scan.next };
      }
      const reference = references[scan.next++];
      try {
        const candidate = await this.viva.readResidencyPaymentCandidate(reference, deadline);
        if (!candidate || candidate.reversed) continue;
        metrics.confirmedPayments += 1;
        const own = windows.get(reference.clientId) ?? [];
        own.push({ paidAt: candidate.paidAt, until: candidate.until });
        windows.set(reference.clientId, own);
        if (!candidate.clientSubscriptionId) metrics.noIssuedInstance += 1;
        let active = false;
        if (candidate.eligible && candidate.clientSubscriptionId) {
          const result = await this.owner.reconcilePublicPayment({
            providerClientId: reference.clientId, providerTransactionId: reference.transactionId,
            clientSubscriptionId: candidate.clientSubscriptionId
          }, settings.activate && !this.stopped);
          active = result.active;
          if (result.activated && active) metrics.activated += 1;
        }
        if (active) metrics.activeRights += 1;
        else if (Date.now() - candidate.paidAt >= settings.graceMinutes * 60_000) metrics.paidWithoutRights += 1;
        else metrics.withinGrace += 1;
      } catch {
        metrics.unverified += 1;
      }
    }
    this.pendingScan = undefined;
    metrics.competingClients = [...windows.values()].filter(own => {
      own.sort((a, b) => a.paidAt - b.paidAt);
      return own.some((window, index) => index > 0 && own[index - 1].until > window.paidAt);
    }).length;
    if (metrics.unverified) metrics.state = 'INCOMPLETE';
    else if (metrics.paidWithoutRights || metrics.competingClients) metrics.state = 'ALERT';
    return metrics;
  }
}
