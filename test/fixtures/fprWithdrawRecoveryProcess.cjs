require('reflect-metadata');
const assert = require('node:assert/strict');
const { MongoClient } = require('mongodb');
const { TournamentCheckoutService } = require('../../src/tournaments/tournament-checkout.service.ts');
const { TournamentsPersistenceService } = require('../../src/tournaments/tournaments-persistence.service.ts');
const { FPR_V5_COMPATIBILITY_DIGEST } = require('../../src/tournaments/residency-fpr-v5.ts');

const uri = process.env.R3_ISOLATED_MONGO;
const dbName = process.env.TOURNAMENTS_MONGODB_DB;
assert.match(new URL(uri).href, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=(?:r3isolated|residency_test)$/);
assert.equal(process.env.TOURNAMENTS_MONGODB_URI, uri);
assert.match(dbName, /^r3_fpr_\d+$/);

function send(payload) {
  return new Promise((resolve, reject) => {
    process.send({ ...payload, pid: process.pid }, error => error ? reject(error) : resolve());
  });
}

process.once('message', async ({ stage, event, actor, exercise, catalog, right, originalKey, revokedKey, nextKey }) => {
  const driver = new MongoClient(uri);
  const persistence = new TournamentsPersistenceService();
  const providerStore = driver.db(dbName).collection('fpr_process_fixture_provider');
  const bookingId = 'process-successor-booking';
  const transactionId = 'process-successor-transaction';
  const key = operationId => ({ operationId, clientSubscriptionId: 'fixture-owned-right' });
  const providerWriteAllowed = stage === 'reserve-and-crash';
  const provider = {
    listExerciseTypes: async () => ({ ...catalog, observedAt: new Date().toISOString() }),
    createExerciseBooking: async input => {
      assert.equal(providerWriteAllowed, true, 'this process must not dispatch bookings');
      assert.equal(await input.beforeResidencyDispatch(), true);
      await providerStore.insertOne({ _id: 'booking-post', booking: {
        id: bookingId, exerciseId: event.exerciseId, clientId: actor.clientId, studioId: event.studioId, isCancelled: false
      } });
      return { outcome: 'CREATED', bookingId };
    },
    createBookingPaymentCheckout: async input => {
      assert.equal(providerWriteAllowed, true, 'this process must not dispatch payments');
      assert.deepEqual(input.bookingIds, [bookingId]);
      await providerStore.insertOne({ _id: 'payment-post', transaction: {
        id: transactionId, clientId: actor.clientId, studioId: event.studioId, currency: 'RUB',
        discountReason: input.discountReason, sum: input.baseAmountMinor, toPay: input.amountMinor,
        paymentMethod: 'SMS', status: 'PAID',
        products: [{ id: input.productId, type: 'SERVICE', count: 1,
          discount: input.discountAmountMinor, paymentBookingIds: [bookingId] }]
      } });
      await send({ kind: 'payment-committed-without-ack', operationId: nextKey.value });
      await new Promise(() => {});
    },
    readClientBookingHistory: async () => {
      const row = await providerStore.findOne({ _id: 'booking-post' });
      const transaction = await providerStore.findOne({ _id: 'payment-post' });
      if (!row) return new Map();
      return new Map([[bookingId, { ...row.booking, ...(transaction ? { transactionId } : {}) }]]);
    },
    readTournamentCopayTransaction: async id => id === transactionId
      ? (await providerStore.findOne({ _id: 'payment-post' }))?.transaction
      : undefined
  };
  const authorities = {
    verifyCheckoutOwner: async () => actor,
    refreshCheckoutIdentity: async () => ({ ...event, actor, tournament: { id: event.tournamentId },
      mappingChecks: [{ $eq: ['$exerciseId', event.exerciseId] }] }),
    assertTournamentOwnerNewOperationsOpen: () => assert.notEqual(process.env.TOURNAMENT_OWNER_RECOVERY_ONLY, 'true'),
    isFprNetworkWidget: () => true,
    checkCheckoutAdmission: async () => {
      const tournament = await driver.db(dbName).collection('custom_tournaments').findOne({ id: event.tournamentId });
      return { updatedAt: tournament.updatedAt, gender: 'ANY', accessLevels: [] };
    }
  };
  const service = new TournamentCheckoutService(authorities, persistence, provider, {
    readFprV5TournamentRight: async () => right,
    readFprV5TournamentCatalog: async studioScope => provider.listExerciseTypes({ studioScope })
  });
  service.http = async (target, _auth, body) => {
    assert.equal(body, undefined, 'provider HTTP writes are stubbed');
    return target.includes('/products/') ? {
      products: [{ id: 'authoritative-tariff', productType: 'SERVICE', cost: 10999, currency: 'RUB' }], totalElements: 1
    } : exercise;
  };
  const route = [event.exerciseId, 'fixture-bearer', 'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST];
  const status = operationId => service.reconcileFprV5(...route.slice(0, 3), key(operationId));
  try {
    await driver.connect();
    if (stage === 'withdraw') {
      const result = await service.residencyFprV5(...route, key(revokedKey), true);
      assert.equal(result.state, 'REFUSED');
      await send({ kind: 'withdrawn' });
      await new Promise(() => {});
    } else if (stage === 'reserve-and-crash') {
      const quote = await service.residencyFprV5(...route, key(originalKey), false, true);
      assert.equal(quote.state, 'QUOTED');
      assert.match(quote.operationId, /^fpr-rebook-sha256:[a-f0-9]{64}$/);
      assert.notEqual(quote.operationId, revokedKey);
      nextKey.value = quote.operationId;
      const body = { ...key(quote.operationId), quoteDigest: quote.quoteDigest };
      assert.equal((await service.residencyFprV5(...route, key(revokedKey))).state, 'REFUSED');
      assert.equal((await service.residencyFprV5(...route, body)).state, 'RESERVED');
      assert.equal((await service.dispatchFprV5(...route, { ...body, phase: 'BOOKING' })).state, 'BOOKING_ACKNOWLEDGED');
      await service.dispatchFprV5(...route, { ...body, phase: 'PAYMENT' });
      assert.fail('payment response must be lost at the process boundary');
    } else {
      assert.equal(stage, 'recover');
      assert.equal(process.env.TOURNAMENT_OWNER_RECOVERY_ONLY, 'true');
      assert.equal(process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED, 'false');
      assert.deepEqual(await service.reconcilePendingFprPayments(), { checked: 1, completed: 1 });
      assert.deepEqual(await status(nextKey.value), { state: 'COMPLETED', bookingId, transactionId });
      assert.deepEqual(await status(originalKey), { state: 'BOOKING_ACKNOWLEDGED', bookingId: 'process-original-booking' });
      assert.equal((await service.residencyFprV5(...route, key(revokedKey), true)).state, 'REFUSED');
      assert.equal(await providerStore.countDocuments(), 2);
      await send({ kind: 'recovered' });
    }
  } catch (error) {
    await send({ kind: 'failure', message: error.stack || String(error) });
    process.exitCode = 1;
  } finally {
    await persistence.onModuleDestroy();
    await driver.close();
    process.disconnect();
  }
});
