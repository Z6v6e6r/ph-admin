import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { VIVA_RESIDENT_DAY_SERVICE } from '../src/tournaments/residency-7291-viva-evidence';

const studioId = 'studio:fixture';
const input = { clientId: 'client:fixture', exerciseId: 'exercise:fixture', bookingId: 'booking:fixture' };
const organization = { id: 'organization:fixture', currency: 'RUB', onlinePaymentEnabled: true };
const booking = {
  id: input.bookingId, client: { id: input.clientId }, exerciseId: input.exerciseId,
  studio: { id: studioId }, exerciseDirection: { id: 7291 }, exerciseType: { id: 839 },
  settled: true, cost: 79000, bookingSettlement: { status: 'PAID', outstanding: 0 }
};

function page(content: unknown[], number = 0, total = content.length, pages = 1) {
  return { content, number, numberOfElements: content.length, totalElements: total,
    totalPages: pages, last: number + 1 >= pages };
}

test('7291 Viva readers verify studio currency and exact ownership without writing', async (t) => {
  const previousFlag = process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
  const previousFetch = globalThis.fetch;
  process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'true';
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
    else process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = previousFlag;
  });

  const service = new VivaAdminService();
  Object.assign(service, {
    requireAccessToken: async () => 'synthetic-admin-token',
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } })
  });

  function mockResponse(path: string, resolve: (url: URL) => unknown) {
    globalThis.fetch = async (target, options) => {
      const url = new URL(String(target));
      assert.equal(url.origin, 'https://api.vivacrm.ru');
      assert.equal(url.pathname, path);
      assert.equal(options?.method, 'GET');
      assert.equal(options?.redirect, 'error');
      assert.ok(options?.signal);
      const response = new Response(JSON.stringify(resolve(url)), { status: 200 });
      Object.defineProperty(response, 'url', { value: url.toString() });
      return response;
    };
  }

  const studioPath = `/api/v1/studios/${encodeURIComponent(studioId)}`;
  mockResponse(studioPath, () => ({ id: studioId, organization }));
  assert.deepEqual(await service.readResidency7291Studio(studioId), {
    organizationId: organization.id, onlinePaymentEnabled: true
  });
  mockResponse(studioPath, () => ({ id: studioId, organization: { ...organization, onlinePaymentEnabled: false } }));
  assert.equal((await service.readResidency7291Studio(studioId)).onlinePaymentEnabled, false);

  for (const payload of [
    { id: 'studio:different', organization },
    { id: studioId, currency: 'RUB', organization: { ...organization, currency: undefined } },
    { id: studioId, organization: { ...organization, currency: 'USD' } },
    { id: studioId, organization: { ...organization, id: undefined } },
    { id: studioId, organization: { ...organization, onlinePaymentEnabled: 'true' } }
  ]) {
    mockResponse(studioPath, () => payload);
    await assert.rejects(() => service.readResidency7291Studio(studioId));
  }

  const bookingPath = `/api/v1/clients/${encodeURIComponent(input.clientId)}/bookings`;
  const seen: string[] = [];
  mockResponse(bookingPath, (url) => {
    assert.equal(url.searchParams.get('includeCanceled'), 'true');
    const number = url.searchParams.get('page');
    assert.ok(number === '0' || number === '1');
    seen.push(number);
    return number === '0' ? page([{ id: 'booking:other' }], 0, 2, 2) : page([booking], 1, 2, 2);
  });
  assert.deepEqual(await service.readResidency7291Booking(input), booking);
  assert.deepEqual(seen, ['0', '1']);

  for (const unrelated of [
    { ...booking, id: 'booking:other' },
    { ...booking, exerciseType: { id: 2572 } },
    { ...booking, exerciseDirection: { id: 5278 } }
  ]) {
    mockResponse(bookingPath, () => page([unrelated]));
    assert.equal(await service.readResidency7291Booking(input), undefined);
  }
  for (const spoofed of [
    { ...booking, client: { id: 'client:other' } },
    { ...booking, clientId: 'client:other' },
    { ...booking, exerciseId: 'exercise:other' }
  ]) {
    mockResponse(bookingPath, () => page([spoofed]));
    await assert.rejects(() => service.readResidency7291Booking(input));
  }
  mockResponse(bookingPath, () => page([booking], 0, 2));
  await assert.rejects(() => service.readResidency7291Booking(input));
});

test('7291 transaction recovery requires one exact provider booking reference', async () => {
  const service = new VivaAdminService();
  const search = { clientId: input.clientId, studioId, bookingId: input.bookingId,
    discountReason: 'residency:fixture', zero: true };
  const line = { id: VIVA_RESIDENT_DAY_SERVICE, paymentBookingIds: [input.bookingId] };
  const transaction = { id: 'transaction:fixture', client: { id: input.clientId }, paymentMethod: 'NO_PAYMENT',
    discountReason: search.discountReason, products: [line] };
  const mockRows = (rows: unknown[]) => Object.assign(service, {
    requireAccessToken: async () => 'synthetic-admin-token',
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } }),
    fetchAdminJson: async (path: string) => {
      const request = new URL(path, 'https://api.vivacrm.ru');
      assert.equal(request.pathname, '/api/v1/transactions');
      assert.equal(request.searchParams.get('studioId'), studioId);
      assert.equal(request.searchParams.get('clientIds'), input.clientId);
      assert.equal(request.searchParams.get('productIds'), VIVA_RESIDENT_DAY_SERVICE);
      assert.equal(request.searchParams.get('paymentMethod'), 'NO_PAYMENT');
      return page(rows);
    }
  });

  mockRows([transaction]);
  assert.equal(await service.findResidency7291Transaction(search), transaction.id);
  mockRows([{ ...transaction, products: [{ ...line, clientBookingId: input.bookingId }] }]);
  assert.equal(await service.findResidency7291Transaction(search), transaction.id);
  for (const product of [
    { ...line, clientBookingId: 'booking:other' },
    { ...line, paymentBookingIds: ['booking:other'] },
    { ...line, paymentBookingIds: [input.bookingId, 'booking:other'] },
    { ...line, paymentBookingIds: undefined, clientBookingId: input.bookingId }
  ]) {
    mockRows([{ ...transaction, products: [product] }]);
    assert.equal(await service.findResidency7291Transaction(search), undefined);
  }
  mockRows([transaction, { ...transaction, id: 'transaction:other' }]);
  assert.equal(await service.findResidency7291Transaction(search), undefined);
});
