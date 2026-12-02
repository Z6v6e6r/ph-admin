import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { credentialFreeMongoTarget, validateTargetAttestation } from './managed-subscriptions-backup-core.mjs';

const DAY = 86_400_000;
const uuid = value => typeof value === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const keys = (value, expected) => !!value && typeof value === 'object'
  && Object.keys(value).sort().join(',') === expected;
const requireThat = (condition, code) => {
  if (!condition) throw new Error('RESIDENCY_PILOT_' + code);
};
const exactRead = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000 };
const flagKeys = ['SUBSCRIPTIONS_RESIDENCY_7291_CHECKOUT_ENABLED', 'SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED'];
const vivaOrigin = 'https://api.vivacrm.ru';
const keycloakOrigin = 'https://kc.vivacrm.ru';
const tokenUrl = keycloakOrigin + '/realms/prod/protocol/openid-connect/token';
const cupOwner = 'http://127.0.0.1:3000';
const cupEdge = 'https://padlhub.su';

export function parsePilot(raw, now) {
  requireThat(keys(raw, 'accounts,authorityTargetsSha256,endsAt,exerciseId,expiresAt,mongoDatabase,mongoTargetSha256,organizationId,schemaVersion,startsAt,studioId,tenantId,tournamentId')
    && raw.schemaVersion === 1 && identifier(raw.tenantId) && identifier(raw.tournamentId)
    && [raw.exerciseId, raw.studioId, raw.organizationId].every(uuid)
    && identifier(raw.mongoDatabase) && sha(raw.mongoTargetSha256) && sha(raw.authorityTargetsSha256)
    && [raw.expiresAt, raw.startsAt, raw.endsAt].every(Number.isSafeInteger)
    && now < raw.expiresAt && raw.expiresAt < raw.startsAt
    && [60, 90, 120].includes((raw.endsAt - raw.startsAt) / 60000)
    && Array.isArray(raw.accounts) && raw.accounts.length === 2, 'PLAN_INVALID');
  for (const [index, account] of raw.accounts.entries()) {
    requireThat(keys(account, 'activeFrom,activeTo,amountMinor,clientId,clientSubscriptionId,operationId')
      && [account.clientId, account.clientSubscriptionId, account.operationId].every(uuid)
      && [account.activeFrom, account.activeTo].every(Number.isSafeInteger)
      && [30 * DAY, 30 * DAY - 1].includes(account.activeTo - account.activeFrom)
      && account.activeFrom <= now && raw.endsAt <= account.activeTo
      && account.amountMinor === index * 79_000, 'ACCOUNT_INVALID');
  }
  for (const key of ['clientId', 'clientSubscriptionId', 'operationId']) {
    requireThat(raw.accounts[0][key] !== raw.accounts[1][key], 'ACCOUNT_NOT_DISTINCT');
  }
  return raw;
}

function assertWindow(pilot) {
  requireThat(Date.now() < pilot.expiresAt, 'EXPIRED');
}

function readResult(account, output) {
  const expectedState = account.amountMinor === 0 ? 'CONFIRMED' : 'PAYMENT_REQUIRED';
  requireThat(output?.state === expectedState && output.amountMinor === account.amountMinor
    && output.operationId === account.operationId && output.clientSubscriptionId === account.clientSubscriptionId
    && identifier(output.bookingId) && identifier(output.transactionId)
    && output.bookingId !== output.transactionId
    && (account.amountMinor === 0 || typeof output.paymentUrl === 'string'), 'RESULT_UNRESOLVED');
  return {
    state: output.state, amountMinor: output.amountMinor,
    operationSha256: digest(output.operationId),
    bookingSha256: digest(output.bookingId),
    transactionSha256: digest(output.transactionId),
    observedAt: new Date().toISOString()
  };
}

export async function runPilot(pilot, { mode, preflight, execute, attest, report }) {
  requireThat(mode === '--check' || mode === '--apply', 'MODE_INVALID');
  assertWindow(pilot);
  for (const account of pilot.accounts) await preflight(account, 0);
  report({ preflight: 'READY', accounts: 2, mutations: false });
  if (mode === '--check') return;
  for (const [occupied, account] of pilot.accounts.entries()) {
    assertWindow(pilot);
    // The second account is rechecked after the first booking consumes one place.
    await preflight(account, occupied);
    assertWindow(pilot);
    report({ state: 'STARTED', amountMinor: account.amountMinor, operationSha256: digest(account.operationId),
      observedAt: new Date().toISOString() });
    const output = await execute(account);
    const receipt = readResult(account, output);
    requireThat(output.exerciseId === pilot.exerciseId, 'RESULT_WRONG_EXERCISE');
    const readback = await attest(account, output);
    report({ ...receipt, ...readback });
  }
  report({ state: 'COMPLETE', provenOperations: 2 });
}

export function guardPilotFetch(realFetch, pilot, currentDispatch) {
  return async (input, init) => {
    requireThat(typeof input === 'string' || input instanceof URL, 'REQUEST_URL_INVALID');
    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requireThat([vivaOrigin, keycloakOrigin, cupOwner, cupEdge].includes(url.origin)
      && !url.username && !url.password, 'REQUEST_ORIGIN_DENIED');
    if (method === 'POST' && url.href !== tokenUrl) {
      assertWindow(pilot);
      const dispatch = currentDispatch();
      requireThat(url.origin === vivaOrigin && !url.search && !url.hash && dispatch, 'REQUEST_WRITE_DENIED');
      const routes = new Map([
        ['/api/v1/exercises/' + pilot.exerciseId + '/bookings', dispatch.bookingRequested],
        ['/api/v1/transactions', dispatch.paymentRequested],
        ['/api/v2/transactions/' + dispatch.transactionId + '/confirm-payment',
          dispatch.confirmRequested && dispatch.account.amountMinor === 0]
      ]);
      dispatch.sent ??= new Set();
      requireThat(routes.get(url.pathname) === true && !dispatch.sent.has(url.pathname), 'REQUEST_WRITE_DENIED');
      dispatch.sent.add(url.pathname);
    } else {
      requireThat(method === 'GET' || (method === 'POST' && url.href === tokenUrl), 'REQUEST_METHOD_DENIED');
    }
    return realFetch(input, { ...init, redirect: init?.redirect === 'manual' ? 'manual' : 'error' });
  };
}

export function createPilotProvider(Base, pilot, currentDispatch, residentServiceId) {
  return class extends Base {
    async readResidency7291Studio(studioId) {
      requireThat(studioId === pilot.studioId, 'STUDIO_OUTSIDE_SCOPE');
      const read = await this.residencyAdminReader(Date.now() + 8000);
      const studio = await read('/api/v1/studios/' + studioId);
      requireThat(studio.id === studioId && studio.showToUser === false
        && studio.organization?.id === pilot.organizationId && studio.organization.currency === 'RUB'
        && studio.organization.onlinePaymentEnabled === true, 'STUDIO_NOT_CLOSED_OR_PAYABLE');
      return { organizationId: pilot.organizationId, onlinePaymentEnabled: true };
    }

    async createExerciseBooking(input) {
      assertWindow(pilot);
      const dispatch = currentDispatch();
      requireThat(dispatch && !dispatch.bookingRequested && input.exerciseId === pilot.exerciseId
        && input.clientId === dispatch.account.clientId && input.forbidRedirect === true, 'BOOKING_OUTSIDE_SCOPE');
      dispatch.bookingRequested = true;
      const result = await super.createExerciseBooking(input);
      if (result.outcome === 'CREATED') dispatch.bookingId = result.bookingId;
      return result;
    }

    async createBookingPaymentCheckout(input) {
      assertWindow(pilot);
      const dispatch = currentDispatch();
      const account = dispatch?.account;
      requireThat(account && !dispatch.paymentRequested && dispatch.bookingId
        && input.bookingIds.length === 1 && input.bookingIds[0] === dispatch.bookingId
        && input.clientId === account.clientId && input.studioId === pilot.studioId
        && input.baseAmountMinor === 158_000 && input.amountMinor === account.amountMinor
        && input.discountAmountMinor === 158_000 - account.amountMinor && input.exactResidencyService === true
        && input.productId === residentServiceId
        && input.paymentMethod === (account.amountMinor === 0 ? 'NO_PAYMENT' : 'SMS'), 'PAYMENT_OUTSIDE_SCOPE');
      dispatch.paymentRequested = true;
      const result = await super.createBookingPaymentCheckout(input);
      dispatch.transactionId = result.transactionId;
      return result;
    }

    async confirmResidencyZeroTransaction(transactionId) {
      assertWindow(pilot);
      const dispatch = currentDispatch();
      requireThat(dispatch?.account.amountMinor === 0 && !dispatch.confirmRequested
        && dispatch.transactionId === transactionId, 'CONFIRM_OUTSIDE_SCOPE');
      dispatch.confirmRequested = true;
      await super.confirmResidencyZeroTransaction(transactionId);
    }
  };
}

export async function verifyCupPublicBoundary(slug, read = fetch) {
  requireThat(identifier(slug), 'PUBLIC_SLUG_INVALID');
  const base = '/api/tournaments/public';
  const request = (origin, path) => read(origin + path, { redirect: 'manual',
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  const listing = await request(cupEdge, base + '/list?limit=1');
  requireThat(listing.ok && listing.headers.get('content-type')?.includes('application/json'), 'CUP_PUBLIC_ROUTE_UNVERIFIED');
  const control = (await listing.json()).items?.[0]?.slug;
  requireThat(identifier(control) && control !== slug, 'CUP_PUBLIC_ROUTE_UNVERIFIED');
  // The edge intentionally redirects the public card route to the storefront.
  // Check card data at its owner and the join route at its public ingress.
  for (const [origin, suffix] of [[cupOwner, ''], [cupEdge, '/join']]) {
    const card = key => request(origin, base + '/' + encodeURIComponent(key) + suffix + '?format=json');
    requireThat((await card(control)).ok, 'CUP_PUBLIC_ROUTE_UNVERIFIED');
    requireThat([401, 403, 404].includes((await card(slug)).status), 'CUP_PUBLIC_CARD_OR_UNVERIFIED');
  }
}

async function privateJson(path, expectedSha) {
  requireThat(typeof path === 'string' && isAbsolute(path), 'FILE_PATH_INVALID');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireThat(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0
      && info.size > 0 && info.size <= 32_768, 'FILE_NOT_PRIVATE');
    const bytes = await file.readFile();
    requireThat(bytes.length === info.size && (!expectedSha || digest(bytes) === expectedSha), 'FILE_DIGEST_MISMATCH');
    return JSON.parse(bytes.toString('utf8'));
  } finally { await file.close(); }
}

export async function connectPilot(pilot, sessions, report) {
  const [{ Logger }, { VivaAdminService }, { VivaTournamentsService }, { LkIdentityService },
    { TournamentsService }, { TournamentsPersistenceService }, { TournamentCheckoutService },
    { ResidencyProviderSyncService }, { SubscriptionRuntimeContextService }, { SubscriptionsRepository },
    { ResidencyObservationRepository }, { PlayerRatingRepository }, { PlayerRatingsService },
    { LkPadelHubClientService }, { GamesService }, { AmericanoScheduleService }, { AmericanoRatingSimulationService },
    { readResidency7291Attempt }, { VIVA_RESIDENT_DAY_SERVICE }] = await Promise.all([
    import('@nestjs/common'), import('../dist/integrations/viva/viva-admin.service.js'),
    import('../dist/integrations/viva/viva-tournaments.service.js'), import('../dist/lk-identity/lk-identity.service.js'),
    import('../dist/tournaments/tournaments.service.js'), import('../dist/tournaments/tournaments-persistence.service.js'),
    import('../dist/tournaments/tournament-checkout.service.js'), import('../dist/subscriptions/residency-provider-sync.service.js'),
    import('../dist/subscriptions/subscription-runtime-context.service.js'), import('../dist/subscriptions/subscriptions.repository.js'),
    import('../dist/subscriptions/residency-observation.repository.js'), import('../dist/player-ratings/player-ratings.repository.js'),
    import('../dist/player-ratings/player-ratings.service.js'), import('../dist/integrations/lk-padelhub/lk-padelhub-client.service.js'),
    import('../dist/games/games.service.js'), import('../dist/tournaments/americano-schedule.service.js'),
    import('../dist/tournaments/americano-rating-simulation.service.js'), import('../dist/tournaments/residency-7291-checkout.js'),
    import('../dist/tournaments/residency-7291-viva-evidence.js')
  ]);
  Logger.overrideLogger(false);
  let dispatch;
  const PilotViva = createPilotProvider(VivaAdminService, pilot, () => dispatch, VIVA_RESIDENT_DAY_SERVICE);
  const viva = new PilotViva();
  const vivaTournaments = new VivaTournamentsService(viva);
  const identity = new LkIdentityService();
  const persistence = new TournamentsPersistenceService();
  const ratings = new PlayerRatingRepository();
  const subscriptions = new SubscriptionsRepository();
  const observations = new ResidencyObservationRepository();
  const lk = new LkPadelHubClientService();
  const games = new GamesService(lk);
  const tournaments = new TournamentsService(lk, vivaTournaments, games, persistence, new AmericanoScheduleService(),
    new AmericanoRatingSimulationService(), viva, undefined, undefined, identity, new PlayerRatingsService(ratings));
  const sync = new ResidencyProviderSyncService(new SubscriptionRuntimeContextService(identity, subscriptions), observations, viva);
  const checkout = new TournamentCheckoutService(tournaments, persistence, viva, sync);
  const integrationToken = process.env.LK_IDENTITY_INTEGRATION_TOKEN;
  const authorization = account => 'Bearer ' + sessions[pilot.accounts.indexOf(account)];
  const authority = () => viva.residencyAdminReader(Date.now() + 8000);
  const term = account => ({ tenantId: pilot.tenantId, clientId: account.clientId,
    clientSubscriptionId: account.clientSubscriptionId, activeFrom: account.activeFrom, activeTo: account.activeTo });
  const consumedBefore = new Map();
  const close = async () => {
    await Promise.allSettled([viva.onModuleDestroy(), persistence.onModuleDestroy(), games.onModuleDestroy(),
      ratings.close(), subscriptions.close(), observations.onModuleDestroy()]);
  };
  const authorityTargets = () => [
    ['subscriptions', subscriptions.mongoUri, subscriptions.dbName],
    ['residencyObservations', process.env.SUBSCRIPTIONS_MONGODB_URI || process.env.MONGODB_URI,
      process.env.SUBSCRIPTIONS_MONGODB_DB],
    ['playerRatings', ratings.mongoUri, ratings.dbName],
    ['vivaSettings', viva.mongoUri, viva.dbName, viva.collectionName]
  ].map(([label, uri, database, collection]) => [
    label, credentialFreeMongoTarget(uri, database).targetSha256, collection ?? null
  ]);

  const verifyTarget = async () => {
    await viva.readResidency7291Studio(pilot.studioId);
    const read = await authority();
    const exercise = await read('/api/v1/exercises/' + pilot.exerciseId);
    requireThat(exercise.id === pilot.exerciseId && exercise.studio?.id === pilot.studioId
      && exercise.type?.id === 839 && exercise.direction?.id === 7291
      && Date.parse(exercise.timeFrom) === pilot.startsAt && Date.parse(exercise.timeTo) === pilot.endsAt
      && exercise.maxClientsCount === 2 && exercise.isCancelled === false, 'EXERCISE_MISMATCH');
    return exercise;
  };
  const verifyNoPublicListing = async () => {
    const date = new Date(pilot.startsAt + 10_800_000).toISOString().slice(0, 10);
    const publicFeed = await vivaTournaments.listTournaments({ date });
    requireThat(Array.isArray(publicFeed) && !publicFeed.some(row => row.id === pilot.exerciseId
      || row.exerciseId === pilot.exerciseId), 'PUBLIC_LISTING_OR_UNVERIFIED');
    for (const widgetId of new Set([pilot.tenantId, ...vivaTournaments.widgetIds])) {
      const rows = await vivaTournaments.fetchExercisesByDate(date, widgetId);
      const ids = rows.map(row => row.id ?? row.exerciseId).filter(identifier);
      requireThat(!ids.includes(pilot.exerciseId) && ids.length > 0, 'PUBLIC_LISTING_OR_UNVERIFIED');
      const url = vivaOrigin + '/end-user/api/v1/' + encodeURIComponent(widgetId) + '/exercises/';
      const read = id => fetch(url + encodeURIComponent(id), { redirect: 'error', signal: AbortSignal.timeout(8000) });
      const control = await read(ids[0]);
      requireThat(control.ok && (await control.json()).id === ids[0], 'PUBLIC_EXERCISE_ROUTE_UNVERIFIED');
      for (const suffix of ['', '?include=clients,participants,bookings']) {
        const anonymous = await fetch(url + pilot.exerciseId + suffix, { redirect: 'error', signal: AbortSignal.timeout(8000) });
        requireThat([401, 403, 404].includes(anonymous.status), 'PUBLIC_EXERCISE_OR_UNVERIFIED');
      }
    }
  };

  return {
    async initialize() {
      requireThat(digest(JSON.stringify(authorityTargets())) === pilot.authorityTargetsSha256, 'AUTHORITY_TARGETS_MISMATCH');
      await viva.onModuleInit();
      const settings = await viva.getSettings();
      requireThat(settings.baseUrl === vivaOrigin && settings.tokenUrl === tokenUrl, 'PROVIDER_ENDPOINT_MISMATCH');
    },
    getDispatch: () => dispatch,
    close,
    report,
    async preflight(account, occupied) {
      assertWindow(pilot);
      const exercise = await verifyTarget();
      await verifyNoPublicListing();
      requireThat(exercise.clientsCount === occupied, 'EXERCISE_CAPACITY_UNAVAILABLE');
      const auth = authorization(account);
      const actor = await tournaments.verifyCheckoutOwner(auth, integrationToken);
      requireThat(actor.clientId === account.clientId && actor.tenantKey === pilot.tenantId, 'ACTOR_MISMATCH');
      const context = await tournaments.refreshCheckoutIdentity(pilot.exerciseId, actor);
      requireThat(context.tournament.id === pilot.tournamentId && context.tournament.isPublic === false
        && context.exerciseId === pilot.exerciseId && context.studioId === pilot.studioId
        && context.tournament.maxPlayers === 2 && context.tournament.participants.length === occupied
        && context.tournament.waitlist.length === 0, 'CUP_TARGET_NOT_PRIVATE');
      await verifyCupPublicBoundary(context.tournament.slug);
      await tournaments.checkCheckoutAdmission(context, auth, 'LK1');
      const right = await sync.readTournamentRight(auth, { tenantId: pilot.tenantId,
        clientId: actor.clientId, clientSubscriptionId: account.clientSubscriptionId });
      requireThat(right.activeFrom === account.activeFrom && right.activeTo === account.activeTo, 'TERM_CHANGED');
      const { attempts, quota } = await persistence.residency7291Collections();
      const history = await quota.findOne(term(account), exactRead);
      requireThat(history?.history?.evidenceRef
        && (account.amountMinor === 0 ? history.history.status === 'UNUSED' && !history.entry
          : history.entry?.phase === 'CONSUMED' && history.entry.target.exerciseId !== pilot.exerciseId), 'QUOTA_NOT_VERIFIED');
      if (account.amountMinor > 0) consumedBefore.set(account.operationId, digest(JSON.stringify(history.entry)));
      requireThat(!await readResidency7291Attempt(attempts, pilot.tenantId, account.clientId, account.operationId)
        && !await persistence.readTournamentCheckoutOperation(pilot.tournamentId, actor.phoneNorm), 'OPERATION_ALREADY_EXISTS');
      const quote = await checkout.quoteResidency7291(pilot.exerciseId, account.clientSubscriptionId, auth);
      requireThat(quote.state === 'READY' && quote.amountMinor === account.amountMinor, 'QUOTE_UNVERIFIED');
    },
    async execute(account) {
      dispatch = { account };
      try {
        return await checkout.residency7291(pilot.exerciseId, authorization(account), integrationToken, {
          operationId: account.operationId, clientSubscriptionId: account.clientSubscriptionId,
          expectedAmountMinor: account.amountMinor
        });
      } finally { dispatch = undefined; }
    },
    async attest(account, output) {
      const { attempts, quota } = await persistence.residency7291Collections();
      const attempt = await readResidency7291Attempt(attempts, pilot.tenantId, account.clientId, account.operationId);
      requireThat(attempt?.bookingId === output.bookingId && attempt.transactionId === output.transactionId
        && Object.entries(term(account)).every(([key, value]) => attempt.command[key] === value)
        && attempt.command.requestOperationId === account.operationId && attempt.amountMinor === account.amountMinor
        && attempt.command.target.exerciseId === pilot.exerciseId && attempt.command.target.studioId === pilot.studioId
        && attempt.command.target.startsAt === pilot.startsAt && attempt.command.target.endsAt === pilot.endsAt
        && attempt.command.target.basePriceMinor === 158_000
        && attempt.organizationId === pilot.organizationId, 'JOURNAL_UNVERIFIED');
      const row = await quota.findOne(term(account), exactRead);
      requireThat(row?.entry?.phase === 'CONSUMED' && (account.amountMinor === 0
        ? row.entry.bookingId === output.bookingId && row.entry.transactionId === output.transactionId
        : digest(JSON.stringify(row.entry)) === consumedBefore.get(account.operationId)), 'QUOTA_RESULT_UNVERIFIED');
      const [tx, booking, right] = await Promise.all([
        viva.readTournamentCopayTransaction(output.transactionId),
        viva.readResidency7291Booking({ clientId: account.clientId, exerciseId: pilot.exerciseId, bookingId: output.bookingId }),
        sync.readTournamentRight(authorization(account), { tenantId: pilot.tenantId, clientId: account.clientId,
          clientSubscriptionId: account.clientSubscriptionId })
      ]);
      requireThat(booking?.id === output.bookingId && booking.isCancelled === false && booking.clientSubscriptionId === null
        && right.activeFrom === account.activeFrom && right.activeTo === account.activeTo && right.visits === attempt.visitsBefore,
        'BOOKING_OR_VISITS_CHANGED');
      requireThat(account.amountMinor === 0 ? tx?.status === 'PAID' && tx?.paymentMethod === 'NO_PAYMENT' && tx.toPay === 0
        : ['WAITING', 'UNPAID'].includes(tx?.status) && tx.paymentMethod === 'SMS' && tx.toPay === 79_000
          && tx.deposit === 0 && tx.acquiringRrnCode == null && tx.acquiringAuthCode == null && tx.paymentDate == null
          && tx.cardPaymentInfo?.paymentUrl === output.paymentUrl && Date.parse(tx.paymentDueDate) > Date.now()
          && (tx.cardPaymentInfo.status === 'PENDING' || (tx.status === 'WAITING' && tx.cardPaymentInfo.status === 'NEW'))
          && booking.settled !== true && booking.bookingSettlement?.status !== 'PAID', 'SETTLEMENT_CHANGED');
      return account.amountMinor === 0 ? { settlement: 'NO_PAYMENT_PAID' } : {
        settlement: 'SMS_UNPAID', paymentDueAt: new Date(tx.paymentDueDate).toISOString()
      };
    }
  };
}

async function main() {
  const [, , mode, manifest, approvedSha, credentials] = process.argv;
  requireThat(process.argv.length === 6 && (mode === '--check' || mode === '--apply') && sha(approvedSha), 'ARGUMENTS_INVALID');
  requireThat(process.env.NODE_ENV === 'production' && flagKeys.every(key => process.env[key] === 'false')
    && process.env.TOURNAMENT_OWNER_RECOVERY_ONLY !== 'true', 'RUNTIME_MUST_BE_CLOSED');
  const pilot = parsePilot(await privateJson(manifest, approvedSha), Date.now());
  requireThat(process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID === pilot.tenantId, 'TENANT_MISMATCH');
  validateTargetAttestation(credentialFreeMongoTarget(
    process.env.TOURNAMENTS_MONGODB_URI?.trim() || process.env.MONGODB_URI,
    process.env.TOURNAMENTS_MONGODB_DB?.trim() || process.env.MONGODB_DB || 'tournaments'
  ), pilot.mongoDatabase, pilot.mongoTargetSha256);
  const sessions = await privateJson(credentials);
  requireThat(Array.isArray(sessions) && sessions.length === 2 && sessions[0] !== sessions[1]
    && sessions.every(value => typeof value === 'string' && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value))
    && Boolean(process.env.LK_IDENTITY_INTEGRATION_TOKEN?.trim()), 'SESSIONS_INVALID');
  const report = value => process.stdout.write(JSON.stringify({
    schemaVersion: 1, environment: 'production', planSha256: approvedSha, ...value
  }) + '\n');
  const runtime = await connectPilot(pilot, sessions, report);
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = guardPilotFetch(realFetch, pilot, runtime.getDispatch);
    await runtime.initialize();
    // These flags exist only in this operator process. No Nest application, listener or worker is started.
    flagKeys.forEach(key => { process.env[key] = 'true'; });
    await runPilot(pilot, { ...runtime, mode });
  } finally {
    flagKeys.forEach(key => { process.env[key] = 'false'; });
    globalThis.fetch = realFetch;
    await runtime.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const code = /^RESIDENCY_PILOT_[A-Z_]+$/.test(error?.message) ? error.message : 'RESIDENCY_PILOT_UNVERIFIED';
    process.stdout.write(JSON.stringify({ state: 'STOPPED', code }) + '\n');
    process.exitCode = 1;
  });
}
