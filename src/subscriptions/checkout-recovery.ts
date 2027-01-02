import { savedCheck, reconcileSaved } from './saved-checkout';
import { ResidencyProviderSyncService } from './residency-provider-sync.service';
import { exactProviderId, residencyDigest, withinResidencyDeadline } from './residency-provider-observation';
import { VivaRequestGovernorService } from '../integrations/viva/viva-request-governor.service';
import { directIntent, directInvoice, InvoiceJournal, MissingResidencyChecks, unavailable } from './direct-invoice';
import { monthlyCheckout } from './monthly-checkout';
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { MongoClient, Collection, Document } from 'mongodb';
import { createHash, randomUUID } from 'node:crypto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentAdminSession } from '../common/rbac/roles.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { getStationScopeForPermission } from '../common/rbac/permissions';
import { RequestUser } from '../common/rbac/request-user.interface';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { AuthPersistenceService } from '../auth/auth-persistence.service';
import { STOREFRONT_USER_AGENT, VivaAdminService } from '../integrations/viva/viva-admin.service';
import { counter, evaluate, identify, Lookup, phone, products, uuid, validBody } from './checkout-policy';

import { legacyRelease } from './legacy-checkout';

const hash = (id: string) =>
  createHash('sha256')
    .update('checkout-review/v1/' + id)
    .digest('hex')
    .slice(0, 16);
const names = {
  ra: 'РА',
  friendship: 'Дружба 1 час',
  'friendship-two-hours': 'Дружба 2 часа',
  'ra-boost': 'РАбуста',
  residency: 'Резидентство',
  energy5: 'Энергия 5',
};
const reasons: Record<string, string> = {
  hold: 'Ожидается подтверждение снятия резерва',
  review: 'Срок счёта истёк, Viva не подтвердила закрытие',
  'paid-review': 'Оплата без подтверждённой выдачи',
  unknown: 'Не удалось сверить счёт',
  pending: 'Обработка платежа',
  active: 'Ожидание оплаты',
  closed: 'Закрыт без оплаты',
  paid: 'Оплачен, подписка выдана',
};
type Offer = keyof typeof names;
interface Check extends Document {
  _id: string;
  offer: Offer;
  state: string;
  at: Date;
  next: Date;
  closedAt?: Date;
  open: boolean;
  started: Date;
  residencyReviewUntil?: Date;
  residencyWatch?: { owner: string; until: Date; due: Date; attempt: number; lease?: string; alerted?: boolean };
}
const readOptions = { readConcern: { level: 'majority' as const }, maxTimeMS: 3000 };
const enabled = () => process.env.SUBSCRIPTION_CHECKOUT_RECOVERY === 'true';
const interval = 300_000;
const watchOwner = (id: string, buyer: string) => residencyDigest(['residency-watch/v1', id, buyer]);
const watchWrite = { writeConcern: { w: 'majority' as const }, maxTimeMS: 3000, timeoutMS: 4500 };
const recentEnabled = () => enabled() && process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE === 'activate';

@Injectable()
export class CheckoutRecovery implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('CheckoutRecovery');
  private mongo?: MongoClient;
  private running = false;
  private timer?: NodeJS.Timeout;
  private startup?: NodeJS.Timeout;
  private lastScan?: Date;
  private lastSuccess?: Date;
  private discoveryCursor?: number;
  private loadedHistory = false;
  // Local due times are only hints. The durable lease is always checked by primary key.
  private readonly wakeups = new Map<string, number>();
  private nextRecovery = 0;
  private lastWatchRestore?: number;
  private lastReviewPoll?: number;
  private nextReview = 0;
  private unavailableUntil = 0;
  private readonly watchStarts = new Map<string, number>();
  private reviewStarted?: number;
  private restoring?: Promise<void>;
  private reviewing?: Promise<void>;
  private readonly recentChecks = new Set<Promise<void>>();
  private recentTimer?: NodeJS.Timeout;
  private stopping = false;
  private readonly invoiceGovernor = new VivaRequestGovernorService();
  private readonly missingChecks = new MissingResidencyChecks();
  private invoiceInflight = 0;
  private inflight = 0;
  private remaining = 0;
  private second = -1;

  constructor(
    private readonly viva: VivaAdminService,
    private readonly audit: AuthPersistenceService,
    private readonly residency?: ResidencyProviderSyncService
  ) {}
  onModuleInit() {
    if (!enabled()) return;
    if (recentEnabled() && this.residency) this.scheduleRecent(0);
    this.startup = setTimeout(() => void this.sweep(), 30_000);
    this.timer = setInterval(() => void this.sweep(), interval);
    this.startup.unref();
    this.timer.unref();
  }
  async onModuleDestroy() {
    this.stopping = true;
    clearTimeout(this.recentTimer);
    clearTimeout(this.startup);
    clearInterval(this.timer);
    await Promise.allSettled([...this.recentChecks, this.restoring, this.reviewing]);
    await this.mongo?.close();
  }
  private db() {
    const uri = process.env.TOURNAMENTS_MONGODB_URI || process.env.MONGODB_URI;
    if (!uri || (process.env.TOURNAMENTS_MONGODB_DB || 'games') !== 'games')
      throw new ServiceUnavailableException();
    this.mongo ??= new MongoClient(uri, {
      serverSelectionTimeoutMS: 3000,
      socketTimeoutMS: 8000,
      maxPoolSize: 5,
      retryWrites: false,
    });
    return this.mongo.db('games');
  }
  private queue(): Collection<Check> {
    return this.db().collection<Check>('lk_checkout_review_v1');
  }

  // A watch or unsettled receipt vetoes reuse, including a reopened paid-review.
  async residencyDisputes(ids: string[], deadline: number) {
    const rows = await this.queue().find({ _id: { $in: ids },
      $or: [{ offer: { $ne: 'residency' } }, { open: { $ne: false } }, { state: { $ne: 'paid' } },
        { residencyWatch: { $exists: true } }] }, {
      ...readOptions, readPreference: 'primary', projection: { _id: 1 }, timeoutMS: Math.max(1, deadline - Date.now())
    }).toArray();
    return new Set(rows.map(row => row._id));
  }

  private async profile(authorization: string) {
    const url = 'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/profile';
    const response = await fetch(url, {
      headers: { Authorization: authorization, Accept: 'application/json', 'User-Agent': STOREFRONT_USER_AGENT },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    if (response.status !== 200 || response.url !== url) {
      this.logger.warn('STOREFRONT_PROFILE_UNAVAILABLE HTTP ' + response.status);
      throw new UnauthorizedException();
    }
    const p = (await response.json()) as { id?: string; clientId?: string; phone?: string; phoneNumber?: string; mobile?: string };
    const id = p.id ?? p.clientId,
      number = phone(p.phone);
    if (!number || !uuid(id) || (p.clientId != null && p.clientId !== id) ||
        [p.phoneNumber, p.mobile].some(value => value != null && phone(value) !== number)) throw new UnauthorizedException();
    return { id, phone: number };
  }

  async invoice(auth: string, key: string, origin: string, body: unknown) {
    if (!enabled()) throw new ServiceUnavailableException();
    if (typeof auth !== 'string' || !/^Bearer [A-Za-z0-9._~-]{20,8000}$/.test(auth))
      throw new UnauthorizedException();
    const input = savedCheck(body, key, origin) ?? directIntent(body, key, origin);
    if (!input) return { state: 'unavailable', code: 'INVOICE_REQUEST_INVALID' };
    if (input.action === 'create' && process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE !== 'true')
      return { state: 'unavailable', code: 'INVOICE_CREATION_DISABLED', providerAttempted: false,
        offer: input.offer, paymentRef: input.paymentRef };
    if (this.invoiceInflight >= 8) return unavailable;
    this.invoiceInflight++;
    try {
      const actor = await this.profile(auth);
      if (input.action === 'reconcile') {
        const proof = await this.invoiceGovernor.run({
          bucket: 'storefront-history',
          key: createHash('sha256').update(JSON.stringify([actor.id, actor.phone, input])).digest('hex'),
          priority: 'command', timeoutMs: 16000,
          execute: () => reconcileSaved(this.db(), this.viva, actor, input, this.missingChecks),
        });
        this.logger.log('STOREFRONT_SAVED_CHECK ' + proof.state);
        return proof;
      }
      const journal = this.db().collection<InvoiceJournal>('lk_storefront_invoice_v1');
      const result = input.action === 'lookup' && !input.verifyMissing
        ? await directInvoice(journal, this.viva, actor, auth, input)
        : await this.invoiceGovernor.run({
          bucket: input.verifyMissing ? 'storefront-history' : 'storefront-widget',
          key: createHash('sha256').update(JSON.stringify([actor.id, input])).digest('hex'),
          priority: 'command',
          timeoutMs: 45000,
          execute: () => directInvoice(journal, this.viva, actor, auth, input, this.missingChecks),
        });
      if (input.offer === 'residency' && 'transactionId' in result) {
        // A lookup recovers the actor's journaled ID after a lost create response.
        // Never enqueue an ID supplied by the caller without ownership evidence.
        await this.watchResidency(actor.id, result.transactionId, input.action === 'create' ? 'created' : 'lookup');
      }
      if (input.verifyMissing && 'state' in result) this.logger.log('RESIDENCY_INVOICE_CHECK ' + result.state);
      return result;
    } catch {
      this.logger.warn('STOREFRONT_INVOICE_UNAVAILABLE');
      return unavailable;
    } finally {
      this.invoiceInflight--;
    }
  }

  async recheckOwnedPayment(clientId: string, transactionId: string) {
    await this.watchResidency(clientId, transactionId, 'card');
  }

  // One short-lived watch per verified invoice, independent of browser return and process lifetime.
  private async watchResidency(clientId: string, transactionId: string, source: 'created' | 'lookup' | 'card' | 'status' | 'review', expiresAt?: string) {
    if (this.stopping || !this.residency || !recentEnabled() || !uuid(clientId) || !uuid(transactionId)) return;
    const now = Date.now();
    const until = Math.min(now + 20 * 60_000, expiresAt ? Date.parse(expiresAt) + 60_000 : Infinity);
    if (!(until > now)) return;
    try {
      if (source !== 'status' && source !== 'review') {
        await this.enqueue(transactionId, 'residency', false, source === 'card' ? new Date(now) : undefined);
      }
      const due = new Date(now);
      const armed = await this.queue().updateOne(
        { _id: transactionId, offer: 'residency', open: true,
          $and: [{ $or: [{ residencyReviewUntil: { $exists: false } }, { residencyReviewUntil: { $lte: new Date(now) } }] }],
          $or: [
            { residencyWatch: { $exists: false } },
            { 'residencyWatch.until': { $lte: due }, 'residencyWatch.due': { $lte: due } },
          ] },
        { $unset: { residencyReviewUntil: '' }, $set: { residencyWatch: { owner: watchOwner(transactionId, clientId), until: new Date(until),
          due, attempt: 0 } } }, watchWrite);
      if (!armed.modifiedCount && source === 'card') {
        // Only expedite a sleeping job. An in-flight verifier retains its lease.
        await this.queue().updateOne({ _id: transactionId, offer: 'residency', open: true,
          'residencyWatch.owner': watchOwner(transactionId, clientId), 'residencyWatch.lease': { $exists: false } },
          { $min: { 'residencyWatch.due': due } }, watchWrite);
      }
      if (armed.modifiedCount || source === 'card') this.remember(transactionId, +due);
    } catch {
      // Never resubmit creation after an ambiguous acknowledgement. The invoice journal and full scan survive.
      this.logger.warn('RESIDENCY_WATCH_ENQUEUE_INCOMPLETE');
    }
  }

  private remember(id: string, due: number) {
    if (!this.wakeups.has(id) && this.wakeups.size >= 64) {
      const latest = [...this.wakeups].reduce((a, b) => a[1] > b[1] ? a : b);
      if (latest[1] <= due) return;
      this.wakeups.delete(latest[0]);
    }
    this.wakeups.set(id, Math.min(due, this.wakeups.get(id) ?? Infinity));
  }

  private async restoreRecent() {
    // At startup and every 30s, cover interrupted handoffs and other replicas.
    const rows = await this.queue().find({ offer: 'residency', 'residencyWatch.due': { $type: 'date' } },
      { ...readOptions, projection: { _id: 1, 'residencyWatch.due': 1 } })
      .sort({ 'residencyWatch.due': 1 }).limit(64).toArray();
    for (const row of rows) if (row.residencyWatch) this.remember(row._id, +row.residencyWatch.due);
    this.lastWatchRestore = Date.now();
  }

  // Only a scheduling hint. A stale/disabled checkout watcher must not defer a full sweep.
  residencyWatchReady() {
    const now = Date.now();
    const fresh = (at?: number) => at !== undefined && now >= at && now - at < 60_000;
    return !this.stopping && recentEnabled() && !!this.residency && !!this.recentTimer
      && now >= this.unavailableUntil && fresh(this.lastWatchRestore) && fresh(this.lastReviewPoll)
      && (this.reviewStarted === undefined || fresh(this.reviewStarted)) && [...this.watchStarts.values()].every(fresh);
  }

  private noteUnavailable(reason: string) {
    this.unavailableUntil = Date.now() + 60_000;
    this.logger.warn(reason);
  }

  private scheduleRecent(delay: number) {
    this.recentTimer = setTimeout(() => {
      if (this.stopping || !recentEnabled()) return;
      const run = (id: string) => {
        this.watchStarts.set(id, Date.now());
        const work = this.checkRecent(id).catch(() => { this.noteUnavailable('RESIDENCY_RECENT_CHECK_INCOMPLETE'); })
          .finally(() => { this.recentChecks.delete(work); this.watchStarts.delete(id); });
        this.recentChecks.add(work);
      };
      const now = Date.now();
      // Queue maintenance and disputes never occupy the two new-invoice slots.
      if (now >= this.nextRecovery && !this.restoring) {
        this.nextRecovery = now + 30_000;
        this.restoring = this.restoreRecent().catch(() => { this.noteUnavailable('RESIDENCY_WATCH_RESTORE_INCOMPLETE'); })
          .finally(() => { this.restoring = undefined; });
      }
      if (now >= this.nextReview && !this.reviewing) {
        this.nextReview = now + 5_000;
        this.reviewStarted = now;
        this.reviewing = this.reviewDueResidency().catch(() => { this.noteUnavailable('RESIDENCY_REVIEW_INCOMPLETE'); })
          .finally(() => { this.reviewing = undefined; this.reviewStarted = undefined; });
      }
      for (const [id, due] of [...this.wakeups].sort((a, b) => a[1] - b[1])) {
        if (this.recentChecks.size >= 2 || due > now) break;
        if (this.watchStarts.has(id)) continue;
        this.wakeups.delete(id);
        run(id);
      }
      this.scheduleRecent(500);
    }, delay);
    this.recentTimer.unref();
  }

  private async checkRecent(id: string) {
    if (this.stopping || !this.residency || !recentEnabled()) return;
    const lease = randomUUID();
    const now = Date.now();
    const queue = this.queue();
    // Claim atomically across processes. A crashed claimant cannot overwrite its successor's result.
    const row = await queue.findOneAndUpdate(
      { _id: id, offer: 'residency', 'residencyWatch.due': { $lte: new Date(now) } },
      { $set: { 'residencyWatch.lease': lease, 'residencyWatch.due': new Date(now + 60_000) } },
      { ...watchWrite, returnDocument: 'after' });
    const job = row?.residencyWatch;
    if (this.stopping || !recentEnabled()) return;
    if (!row || !job) {
      // A stale local hint must not lose the next attempt after another replica rescheduled it.
      const current = await queue.findOne({ _id: id, offer: 'residency' },
        { ...readOptions, projection: { 'residencyWatch.due': 1 } });
      if (current?.residencyWatch) this.remember(id, +current.residencyWatch.due);
      return;
    }
    const filter = { _id: row._id, offer: 'residency' as const, 'residencyWatch.lease': lease };
    let done = !row.open || !uuid(row._id) || !(job.until instanceof Date && +job.until > now);
    let paidAt: number | undefined;
    let settle = false;
    if (!done) {
      try {
        const until = Math.min(now + 8000, +job.until);
        const matches = (id: string) => uuid(id) && watchOwner(row._id, id) === job.owner;
        // Only the side-effect-free read can lose this race. Never detach a grant.
        const { clientId, candidate, receiptPaid } = await withinResidencyDeadline(
          () => this.viva.readWatchedResidencyPayment(row._id, matches, until), until);
        if (!matches(clientId) || Date.now() >= until) throw Error('WATCH_UNVERIFIED');
        if (candidate && !candidate.freeIssue && !candidate.reversed) {
          paidAt = candidate.paidAt;
          if (candidate.eligible && candidate.clientSubscriptionId
            && !await this.hasClosure(row)
            && await queue.findOne({ ...filter, open: true }, { ...readOptions, projection: { _id: 1 } })
            && !this.stopping && recentEnabled() && Date.now() < +job.until && Date.now() < now + 60_000) {
            const result = await this.residency.reconcilePublicPayment({
              providerClientId: clientId, providerTransactionId: row._id,
              clientSubscriptionId: candidate.clientSubscriptionId
            }, true, true);
            done = result.active;
            settle = done && receiptPaid;
          }
        }
      } catch {
        this.noteUnavailable('RESIDENCY_RECENT_CHECK_INCOMPLETE');
      }
    }
    const age = paidAt === undefined ? undefined : Date.now() - paidAt;
    const alert = !done && !job.alerted && age !== undefined && age >= 60_000;
    const attempt = job.attempt + 1;
    const delay = [2000, 3000, 5000, 8000, 15000][job.attempt] ?? 30000;
    const alarmAt = paidAt !== undefined && age !== undefined && age < 60000 ? paidAt + 60000 : Infinity;
    const due = new Date(Math.min(+job.until, alarmAt, Math.max(Date.now() + 1000, now + delay)));
    const result = await queue.updateOne(settle ? { ...filter, open: true, state: row.state, at: row.at } : filter,
      done ? { $unset: { residencyWatch: '' },
        ...(settle && { $set: { state: 'paid', open: false, at: new Date(), next: new Date(Date.now() + 86400000) } }) }
      : { $set: { residencyWatch: { owner: job.owner, until: job.until, attempt,
        due,
        alerted: Boolean(alert || job.alerted) } } }, watchWrite);
    if (result.modifiedCount && !done) this.remember(row._id, +due);
    if (result.modifiedCount && alert) this.logger.warn('RESIDENCY_PAID_UNBOUND_60S');
    if (result.modifiedCount && done && age !== undefined) {
      this.logger.log(JSON.stringify({ type: 'residency_watch_confirmed', ageMs: age, receiptPaid: settle }));
      if (settle) await this.auditTransition(row, 'paid');
    }
  }

  // The invoice is verified first. The same owner as the background worker then
  // re-reads the exact payment, checks admission and confirms the durable binding.
  private async confirmResidency(clientId: string, transactionId: string,
    rights: Array<Record<string, unknown>>, deadline: number, reserved = false) {
    const activate = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE === 'activate';
    const owner = this.residency;
    try {
      if (!owner || rights.length !== 1) return false;
      const right = rights[0];
      const clientSubscriptionId = exactProviderId([right.subscriptionId, right.clientSubscriptionId, right.id, right.uuid]);
      const confirm = () => owner.reconcilePublicPayment({
        providerClientId: clientId, providerTransactionId: transactionId, clientSubscriptionId
      }, activate, true);
      // The background claimant must retain its slot through the actual outcome.
      const result = reserved ? await confirm() : await withinResidencyDeadline(confirm, deadline);
      if (result.active) return true;
    } catch {
      // A lost response or a deadline cannot certify activation. Recheck via the existing queue.
    }
    if (reserved) this.noteUnavailable('RESIDENCY_CHECKOUT_BINDING_PENDING');
    else this.logger.warn('RESIDENCY_CHECKOUT_BINDING_PENDING');
    return false;
  }

  async status(auth: string, b: Lookup) {
    if (!enabled()) throw new ServiceUnavailableException();
    if (typeof auth !== 'string' || !/^Bearer [A-Za-z0-9._~-]{20,8000}$/.test(auth))
      throw new UnauthorizedException();
    const sec = Math.floor(Date.now() / 1000);
    if (sec !== this.second) {
      this.second = sec;
      this.remaining = 6;
    }
    if (
      !validBody(b) ||
      (b.offer === 'friendship' && !b.paymentRef) ||
      this.inflight >= 8 ||
      this.remaining-- <= 0
    )
      return null;
    this.inflight++;
    try {
      const deadline = Date.now() + 14000;
      const actor = await this.profile(auth);
      const ref = b.paymentRef;
      let sale: Document | undefined;
      if (ref) {
        const matches = await this.db()
          .collection('lk_tournament_subscription_sales')
          .find({ paymentRef: ref }, readOptions)
          .limit(2)
          .toArray();
        if (matches.length !== 1) return null;
        sale = matches[0];
        if (
          sale.counterKey !== counter(b.offer) ||
          sale.productId !== products[b.offer] ||
          phone(sale.clientPhone) !== actor.phone ||
          (sale.clientId != null && sale.clientId !== actor.id) ||
          (b.transactionId && b.transactionId !== sale.transactionId)
        )
          return null;
      }
      const id = b.transactionId ?? sale?.transactionId;
      if (!uuid(id)) return null;
      const evidence = await this.viva.checkoutEvidence(id, deadline, actor.id);
      const result = sale?.monthlyCustody != null
        ? await monthlyCheckout(this.db().collection<Document & {_id:string}>('lk_tournament_subscription_sales'), sale, b, actor, evidence)
        : evaluate({ input: b, actor, sale, ...evidence });
      if (!result || Date.now() > deadline) return null;
      if (result.state === 'closed' && sale && !ref?.startsWith('zero-')) {
        await this.enqueue(id, b.offer, b.offer === 'friendship' && sale.status === 'PAYMENT_PENDING');
        const saved = await legacyRelease(
          this.db().collection('lk_tournament_subscription_sales'),
          this.viva,
          sale,
          b.offer,
          evidence,
          deadline
        );
        if (!saved) return null;
        sale = saved;
      }
      if (
        sale &&
        !(await this.db()
          .collection('lk_tournament_subscription_sales')
          .findOne({ _id: sale._id, $expr: { $eq: ['$$ROOT', { $literal: sale }] } }, readOptions))
      )
        return null;
      const beforeBindingCheck = new Date();
      if (b.offer === 'residency' && result.state === 'paid'
        && !await this.confirmResidency(actor.id, id, evidence.rights, deadline - 1000)) {
        result.state = 'paid-review';
      }
      // Only an authenticated, verified invoice may enter background follow-up.
      if (['review', 'paid-review', 'pending', 'active'].includes(result.state))
        await this.enqueue(id, b.offer, false, result.state === 'paid-review' ? beforeBindingCheck : undefined);
      if (Date.now() > deadline) return null;
      if (b.offer === 'residency') {
        if (result.state === 'active' && result.expiresAt) {
          await this.watchResidency(actor.id, id, 'status', result.expiresAt);
        } else if (result.state === 'paid-review' || result.state === 'pending') {
          await this.watchResidency(actor.id, id, 'review');
        }
      }
      return {
        version: 1,
        offer: b.offer,
        ...(ref ? { paymentRef: ref } : {}),
        ...result,
        checkedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      this.inflight--;
    }
  }

  private async enqueue(id: string, offer: Offer, retryLegacy = false, recheckBefore?: Date) {
    if (!uuid(id)) return;
    const now = new Date();
    await this.queue().updateOne(
      { _id: id },
      { $setOnInsert: { offer, started: now, state: 'pending', open: true, at: now, next: now } },
      { upsert: true, writeConcern: { w: 'majority' }, maxTimeMS: 3000 }
    );
    if (offer === 'residency' && recheckBefore) {
      // Only reopen an older receipt. A concurrent successful verifier wins.
      await this.queue().updateOne(
        { _id: id, offer, open: false, state: 'paid', at: { $lt: recheckBefore } },
        { $set: { state: 'paid-review', open: true, at: now, next: now } },
        { writeConcern: { w: 'majority' }, maxTimeMS: 3000 }
      );
    }
    if (retryLegacy) {
      // A previous scan may have seen only the provider expiry. Preserve the audit history and any paid outcome.
      await this.queue().updateOne(
        { _id: id, offer, open: false, state: 'closed' },
        { $set: { state: 'hold', open: true, at: now, next: now } },
        { writeConcern: { w: 'majority' }, maxTimeMS: 3000 }
      );
    }
  }

  // Use the existing next-check time as a lease. Reserve only open Residency checks without
  // a buyer watch. A crash makes the same ID eligible again after one minute.
  private async reviewDueResidency() {
    const results = await Promise.allSettled([this.reviewResidencyId(), this.reviewResidencyId()]);
    if (results.some(result => result.status === 'rejected')) throw Error('REVIEW_FAILED');
    this.lastReviewPoll = Date.now();
  }

  private async reviewResidencyId() {
    if (this.stopping || !recentEnabled() || !this.residency) return false;
    const now = Date.now();
    const row = await this.queue().findOneAndUpdate({
      offer: 'residency', open: true, residencyWatch: { $exists: false },
      $or: [{ residencyReviewUntil: { $exists: false } }, { residencyReviewUntil: { $lte: new Date(now) } }],
      next: { $lte: new Date(now) }
    }, { $set: { next: new Date(now + 60_000), residencyReviewUntil: new Date(now + 60_000) } },
    { ...watchWrite, sort: { next: 1, _id: 1 }, returnDocument: 'after' });
    if (!row || this.stopping || !recentEnabled() || Date.now() >= +row.next) return false;
    return this.inspect(row, true);
  }

  private async inspect(row: Check, reserved = false) {
    const filter = { _id: row._id, at: row.at, state: row.state,
      ...(reserved && { offer: 'residency' as const, open: true, next: row.next, residencyReviewUntil: row.next, residencyWatch: { $exists: false } }) };
    const current = () => !reserved || (!this.stopping && recentEnabled() && Date.now() < +row.next);
    let state = 'unknown';
    let historical = false;
    try {
      const deadline = Date.now() + 14000;
      const info = reserved
        ? await withinResidencyDeadline(() => this.viva.checkoutEvidence(row._id, deadline), deadline)
        : await this.viva.checkoutEvidence(row._id, deadline);
      if (!current()) return false;
      const result = evaluate({
        input: { version: 1, offer: row.offer, transactionId: row._id, resume: false },
        actor: identify(info.transaction),
        ...info,
      });
      historical = Date.parse(String(info.transaction.createDate)) < Date.now() - 86400000;
      if (result) state = result.state;
      if (state === 'paid' && await this.hasClosure(row)) state = 'paid-review';
      if (state === 'paid' && row.offer === 'residency') {
        const actor = identify(info.transaction);
        if (reserved && (!await this.queue().findOne(filter, { ...readOptions, projection: { _id: 1 } })
          || !current() || Date.now() >= deadline)) return false;
        if (!actor || !await this.confirmResidency(actor.id, row._id, info.rights, deadline, reserved)) state = 'paid-review';
      }
      if (state === 'closed') {
        const sales = await this.db()
          .collection('lk_tournament_subscription_sales')
          .find({ transactionId: row._id }, readOptions)
          .limit(2)
          .toArray();
        const sale = sales[0];
        if (sales.length === 1 && row.offer === 'friendship' && sale?.monthlyCustody != null) {
          const actor = identify(info.transaction);
          const checked = actor && await monthlyCheckout(this.db().collection<Document & {_id:string}>('lk_tournament_subscription_sales'),
            sale, {version:1,offer:row.offer,transactionId:row._id,paymentRef:sale.paymentRef,resume:false},actor,info);
          if (!checked?.reservationReleased) state = 'hold';
        } else if (
          sales.length === 1 &&
          typeof sale.paymentRef === 'string' &&
          !sale.paymentRef.startsWith('zero-')
        ) {
          if (
            !(await legacyRelease(
              this.db().collection('lk_tournament_subscription_sales'),
              this.viva,
              sale,
              row.offer,
              info,
              deadline
            ))
          )
            state = 'hold';
        } else if (
          sales.length > 1 ||
          sale?.documentType === 'VIVA_SUBSCRIPTION_LINK_CLOSE_V1' ||
          (sale &&
            row.offer === 'friendship' &&
            (sale.monthlyCustody ||
              sale.hubLk1Sale ||
              sale.inventoryLedgerSchemaVersion ||
              sale.counterKey !== 'friendship' ||
              sale.productId !== products.friendship ||
              sale.status !== 'FAILED' ||
              sale.checkoutReset?.state !== 'PROVIDER_EXPIRED_UNPAID' ||
              sale.checkoutReset?.transactionId !== row._id ||
              sale.paymentUrl !== null))
        )
          state = 'hold';
      }
    } catch {
      if (reserved) this.noteUnavailable('RESIDENCY_REVIEW_READ_INCOMPLETE');
      state = 'unknown'; // A timeout reading a reservation is never proof of its release.
    }
    if (!current()) return false;
    if (reserved && state === 'unknown' && row.state === 'paid-review') state = 'paid-review';
    const now = new Date(),
      open = !['paid', 'closed'].includes(state);
    const alert = open && !['active', 'pending'].includes(state);
    // Watch for late settlement for a day from closure, including old purchases.
    const urgent = reserved && open && +now - +row.started < 20 * 60_000;
    const ms = urgent ? 30_000 :
      state === 'closed'
        ? 3600000
        : state === 'paid'
          ? 86400000
          : state === 'review' && historical
            ? 3600000
            : interval - 10000;
    const result = await this.queue().updateOne(
      filter,
      {
        ...(reserved && { $unset: { residencyReviewUntil: '' } }),
        $set: {
          state,
          at: now,
          open,
          next: new Date(+now + ms),
          ...(state === 'closed' && (row.state !== 'closed' || !row.closedAt) ? { closedAt: now } : {}),
        },
      },
      { writeConcern: { w: 'majority' }, maxTimeMS: 3000 }
    );
    if (result.modifiedCount === 1) await this.auditTransition(row, state, alert);
    return result.modifiedCount === 1;
  }

  private async hasClosure(row: Check) {
    return Boolean(row.closedAt || row.state === 'closed' ||
      await this.db().collection('lk_tournament_subscription_sales').findOne({
        transactionId: row._id,
        $or: [
          { 'checkoutReset.state': 'PROVIDER_EXPIRED_UNPAID' },
          { 'storefrontClosure.state': 'PROVIDER_EXPIRED_UNPAID' },
        ],
      }, { ...readOptions, projection: { _id: 1 } }));
  }

  private async auditTransition(row: Check, state: string, alert = false) {
    if (
      state !== row.state &&
      (alert || ['paid-review', 'review', 'unknown', 'hold'].includes(row.state))
    ) {
      await this.audit.appendAudit({
        id: randomUUID(),
        at: new Date().toISOString(),
        action: reasons[state],
        actor: { id: 'checkout-monitor', title: 'Сверка счетов' },
        targetType: 'RESOURCE',
        targetId: hash(row._id),
        targetLabel: names[row.offer] + ' · ' + hash(row._id),
      });
    }
  }

  private async discoverLegacy() {
    // Limit automatic historical reconciliation to the current storefront inventories.
    const rows = await this.db()
      .collection('lk_tournament_subscription_sales')
      .find(
        {
          status: 'PAYMENT_PENDING',
          inventoryId: { $in: ['ab_leto_20260910_epoch_friendship', 'ab_leto_20260910_epoch_ra'] },
        },
        { ...readOptions, projection: { transactionId: 1, productId: 1, counterKey: 1, paymentRef: 1 } }
      )
      .limit(1001)
      .toArray();
    if (rows.length > 1000) throw new Error('CHECKOUT_HISTORY_LIMIT');
    for (const row of rows) {
      if (
        (row.counterKey === 'friendship' || row.counterKey === 'ra') &&
        row.productId === products[row.counterKey as Offer]
      )
        await this.enqueue(
          row.transactionId,
          row.counterKey,
          row.counterKey === 'friendship' &&
            typeof row.paymentRef === 'string' &&
            row.paymentRef.startsWith('friendship-summer-')
        );
    }
    this.loadedHistory = true;
  }

  async sweep() {
    if (this.running || !enabled()) return;
    this.running = true;
    const now = Date.now(),
      deadline = now + 200000;
    this.lastScan = new Date(now);
    let checked = 0,
      discovery = false;
    try {
      const queue = this.queue();
      try {
        const since = this.discoveryCursor ? this.discoveryCursor - interval : now - 86400000;
        const recent = await this.viva.recentCheckoutIds(since, now + 70000, Object.values(products));
        for (const [id, product] of recent) {
          const key = (Object.keys(products) as Offer[]).find((k) => products[k] === product);
          if (key) await this.enqueue(id, key);
        }
        this.discoveryCursor = now;
        discovery = true;
      } catch {
        this.logger.warn('CHECKOUT_DISCOVERY_INCOMPLETE');
      }
      if (!this.loadedHistory) {
        try {
          await this.discoverLegacy();
        } catch {
          discovery = false;
          this.logger.warn('CHECKOUT_HISTORY_INCOMPLETE');
        }
      }
      const rows = await queue
        .find(
          {
            next: { $lte: new Date() },
            $or: [
              recentEnabled() && this.residency ? { open: true, offer: { $ne: 'residency' } } : { open: true },
              {
                state: 'closed',
                $or: [
                  { closedAt: { $gte: new Date(now - 86400000) } },
                  { closedAt: { $exists: false }, started: { $gte: new Date(now - 86400000) } },
                ],
              },
            ],
          },
          readOptions
        )
        .sort({ next: 1 })
        .limit(76)
        .toArray();
      for (const row of rows.slice(0, 75)) {
        if (Date.now() > deadline) break;
        await this.inspect(row);
        checked++;
      }
      if (discovery && checked === rows.length && rows.length <= 75
        && (!recentEnabled() || !this.residency || this.residencyWatchReady())) this.lastSuccess = new Date(now);
      this.logger.log(JSON.stringify({ type: 'checkout_review', checked, discovery }));
    } catch {
      this.logger.warn('CHECKOUT_SWEEP_INCOMPLETE');
    } finally {
      this.running = false;
    }
  }

  async problems() {
    if (!enabled()) throw new ServiceUnavailableException();
    const rows = await this.queue()
      .find(
        {
          open: true,
          $or: [{ state: { $ne: 'active' } }, { next: { $lt: new Date(Date.now() - interval) } }],
        },
        readOptions
      )
      .sort({ at: -1 })
      .limit(501)
      .toArray();
    return {
      lastScan: this.lastScan ?? null,
      lastSuccess: this.lastSuccess ?? null,
      truncated: rows.length > 500,
      rows: rows.slice(0, 500).map((r) => ({
        key: hash(r._id),
        name: names[r.offer],
        reason: r.state === 'active' ? 'Проверка задерживается' : reasons[r.state] || reasons.unknown,
        checkedAt: r.at,
      })),
    };
  }
}

@Controller('subscriptions')
export class CheckoutController {
  constructor(private readonly service: CheckoutRecovery) {}
  @Post('checkout-invoice')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @SkipAdminMutationAudit()
  async invoice(
    @Headers('authorization') auth: string,
    @Headers('idempotency-key') key: string,
    @Headers('origin') origin: string,
    @Body() body: unknown
  ) {
    return this.service.invoice(auth, key, origin, body);
  }

  @Post('checkout-status')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @SkipAdminMutationAudit()
  async status(@Headers('authorization') auth: string, @Body() body: unknown) {
    if (!validBody(body)) return { state: 'unavailable' };
    return (await this.service.status(auth, body)) ?? { state: 'unavailable' };
  }

  @Get('checkout-review')
  @CurrentAdminSession()
  @Permissions('subscriptions:analytics:read')
  @Header('Cache-Control', 'private, no-store')
  problems(@CurrentUser() user: RequestUser) {
    if (
      !user ||
      user.authSource !== 'token' ||
      user.storedRightsConfirmed === false ||
      getStationScopeForPermission(user, 'subscriptions:analytics:read') !== null
    )
      throw new ForbiddenException();
    return this.service.problems();
  }
}
