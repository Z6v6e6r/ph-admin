import * as assert from 'node:assert/strict';
import { VivaTournamentsService } from '../src/integrations/viva/viva-tournaments.service';

async function main(): Promise<void> {
  const originalFetch = globalThis.fetch;
  const originalApiBaseUrl = process.env.VIVA_END_USER_API_BASE_URL;
  const originalWidgetId = process.env.VIVA_END_USER_WIDGET_ID;
  const originalWidgetIds = process.env.VIVA_END_USER_WIDGET_IDS;
  const originalUserAgent = process.env.VIVA_END_USER_USER_AGENT;
  process.env.VIVA_END_USER_API_BASE_URL = 'https://viva.example';
  process.env.VIVA_END_USER_WIDGET_ID = 'iSkq6G';
  delete process.env.VIVA_END_USER_WIDGET_IDS;
  delete process.env.VIVA_END_USER_USER_AGENT;

  const requestedUrls: string[] = [];
  const requestedUserAgents: Array<string | null> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requestedUrls.push(url.toString());
    requestedUserAgents.push(new Headers(init?.headers).get('user-agent'));
    const studioId = url.searchParams.get('studioId');
    const station = studioId === '0ee051b1-53e2-443f-941c-9168e7b22245' ? 'Люберцы'
      : studioId === '35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9' ? 'Завидово' : null;
    return new Response(JSON.stringify([
      {
        id: station || 'manual-day-tournament',
        ...(station ? { studio: { id: studioId, name: station } } : {}),
        name: 'Турнир Американо',
        startsAt: '2026-08-04T19:00:00+03:00',
        endsAt: '2026-08-04T21:00:00+03:00'
      }
    ]), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;

  try {
    const service = new VivaTournamentsService(undefined);
    const tournaments = await service.listTournaments({
      date: '2026-08-04',
      includePast: true
    });

    assert.deepEqual(tournaments?.map((item) => item.id).sort(), ['manual-day-tournament', 'Завидово', 'Люберцы']);
    assert.equal(requestedUrls.length, 4, 'one network day and one request per supplemental club');
    const requestUrls = requestedUrls.map((url) => new URL(url));
    assert.ok(requestUrls.every((url) =>
      url.pathname === '/end-user/api/v1/iSkq6G/exercises'
    ));
    assert.ok(requestUrls.every((url) => url.searchParams.get('date') === '2026-08-04'));
    assert.ok(requestUrls.every((url) => url.searchParams.get('includePast') === 'true'));
    assert.ok(requestUrls.every((url) => url.searchParams.get('past') === 'true'));
    assert.equal(
      requestUrls.filter((url) =>
        url.searchParams.get('studioId') === '1ea77cbf-bc36-49a1-96d6-f35c216a409b'
      ).length,
      1
    );
    assert.deepEqual(requestedUserAgents, Array(4).fill('PadlHub-LK-Tournament-Refresh/1.0'));
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv('VIVA_END_USER_API_BASE_URL', originalApiBaseUrl);
    restoreEnv('VIVA_END_USER_WIDGET_ID', originalWidgetId);
    restoreEnv('VIVA_END_USER_WIDGET_IDS', originalWidgetIds);
    restoreEnv('VIVA_END_USER_USER_AGENT', originalUserAgent);
  }

  console.log('Viva tournaments manual-day test passed');
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
