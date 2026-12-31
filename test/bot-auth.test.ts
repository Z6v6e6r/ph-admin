import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import { BotAuthService } from '../src/bot-auth/bot-auth.service';

type FetchCall = { url: string; init?: RequestInit };

function response(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

const attemptId = 'ed120c5d-0a4f-45f7-8b1d-7f6a1e2d3c4b';
const nextAttemptId = 'a4f0c4b7-c3d5-4d7e-a1d1-bb8c1e6f0a10';
const telegramChatId = '222';
const telegramUserId = '111';
const maxChatId = '333';
const maxUserId = '444';
const maxBotUserId = '555';
const testPhone = '+79990000001';

async function main() {
  const previous = { ...process.env };
  const calls: FetchCall[] = [];
  let nextResponse: (url: string, body: any) => Response = () => response(200, { handled: false });
  const originalFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    let body: any = undefined;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = undefined;
    }
    return nextResponse(url, body);
  }) as typeof fetch;

  try {
    const returnToken = 'q'.repeat(43);
    process.env.BOT_AUTH_LK2_WEB_ORIGIN = 'https://web.example.test';
    process.env.BOT_AUTH_ENABLED = 'true';
    process.env.BOT_AUTH_INTEGRATION_TOKEN = 'bot-auth-ingress-token-at-least-32-chars';
    process.env.BOT_AUTH_CUP_INTEGRATION_TOKEN = 'bot-auth-cup-token-at-least-32-chars';
    process.env.BOT_AUTH_LK2_BASE_URL = 'https://lk2.example.test';
    process.env.BOT_AUTH_TENANT_KEY = 'local-padel';
    process.env.BOT_AUTH_MAX_API_BASE_URL = 'https://max.example.test';
    process.env.MAX_BOT_ACCESS_TOKEN = 'synthetic-max-bot-token';

    const service = new BotAuthService();
    const warnings: string[] = [];
    const configService = new BotAuthService();
    Object.assign(configService, { logger: { error: (message: string) => warnings.push(message) } });
    process.env.TELEGRAM_DELIVERY_MODE = 'direct';
    for (const origin of ['', 'http://example.test', 'https://example.test/path', 'https://x@example.test']) {
      process.env.BOT_AUTH_LK2_WEB_ORIGIN = origin;
      configService.onModuleInit();
    }
    process.env.BOT_AUTH_LK2_WEB_ORIGIN = 'https://web.example.test';
    configService.onModuleInit();
    assert.equal(warnings.length, 4);

    assert.equal(service.isEnabled(), true);
    assert.throws(() => service.assertIngressToken('wrong'), /BOT_AUTH_INGRESS_FORBIDDEN/);
    service.assertIngressToken('bot-auth-ingress-token-at-least-32-chars');

    // Telegram: /start auth_<uuid> never falls through to the station selector.
    const start = await service.handleTelegramText({
      chatId: telegramChatId,
      userId: telegramUserId,
      text: '/start auth_' + attemptId,
      displayName: 'Иван Игрок',
    });
    assert.equal(start.handled, true);
    assert.match(start.replies[0]?.text ?? '', /6-значный код/);
    assert.equal(calls.length, 0);

    // A normal station start is not taken by the auth handler when no auth is pending.
    const ordinaryStart = await service.handleTelegramText({
      chatId: '555',
      userId: '556',
      text: '/start',
    });
    assert.equal(ordinaryStart.handled, false);

    // A wrong code is a handled auth message and does not enter support.
    nextResponse = () => response(401, { code: 'AUTH_CODE_INVALID' });
    const wrongCode = await service.handleTelegramText({
      chatId: telegramChatId,
      userId: telegramUserId,
      text: '000000',
    });
    assert.equal(wrongCode.handled, true);
    assert.match(wrongCode.replies[0]?.text ?? '', /не подошёл/);
    assert.match(
      calls.at(-1)?.url ?? '',
      /\/lk\/integrations\/v1\/auth\/bot-attempts\/.+\/presence$/,
    );
    assert.deepEqual(JSON.parse(String(calls.at(-1)?.init?.body)).provider, 'TELEGRAM');
    assert.deepEqual(JSON.parse(String(calls.at(-1)?.init?.body)).providerSubject, telegramUserId);
    assert.deepEqual(JSON.parse(String(calls.at(-1)?.init?.body)).presenceCode, '000000');

    // The correct code requests the provider-attested contact button.
    nextResponse = () => response(200, { state: 'PRESENCE_VERIFIED' });
    const presence = await service.handleTelegramText({
      chatId: telegramChatId,
      userId: telegramUserId,
      text: '123456',
    });
    assert.equal(presence.handled, true);
    assert.equal(presence.replies[0]?.requestContact, true);

    // A foreign contact is rejected without calling LK2 or creating a support message.
    const beforeForeign = calls.length;
    const foreign = await service.handleTelegramContact({
      chatId: telegramChatId,
      userId: telegramUserId,
      contactUserId: '999',
      phoneNumber: testPhone,
    });
    assert.equal(foreign.handled, true);
    assert.match(foreign.replies[0]?.text ?? '', /Не удалось подтвердить/);
    assert.equal(calls.length, beforeForeign);

    // A shared contact belonging to the same Telegram user completes the bot step.
    nextResponse = (url) =>
      url.includes('/phone')
        ? response(200, { state: 'APPROVED', completionCode: '654321', returnToken })
        : response(200, {});
    const contact = await service.handleTelegramContact({
      chatId: telegramChatId,
      userId: telegramUserId,
      contactUserId: telegramUserId,
      phoneNumber: testPhone,
      displayName: 'Иван Игрок',
    });
    assert.equal(contact.handled, true);
    assert.match(contact.replies[0]?.text ?? '', /654321/);
    assert.equal(contact.replies[0]?.privateProof, true);
    assert.equal(contact.replies[0]?.copyCode, '654321');
    assert.match(contact.replies[0]?.text ?? '', /Вернуться в ЛК/);
    assert.equal(contact.replies[0]?.returnUrl, 'https://web.example.test/#bot-return=' + attemptId + '.' + returnToken);
    assert.ok(!contact.replies[0]?.text.includes(returnToken));
    const phoneBody = JSON.parse(String(calls.at(-1)?.init?.body));
    assert.equal(phoneBody.phoneE164, testPhone);
    assert.equal(
      calls.at(-1)?.init?.headers &&
        (calls.at(-1)?.init?.headers as Record<string, string>)['x-cup-bot-auth-token'],
      'bot-auth-cup-token-at-least-32-chars',
    );

    // After success the next ordinary message is not an auth message.
    nextResponse = () => response(200, {});
    const afterSuccess = await service.handleTelegramText({
      chatId: telegramChatId,
      userId: telegramUserId,
      text: 'привет',
    });
    assert.equal(afterSuccess.handled, false);
    const lateTelegramContact = await service.handleTelegramContact({
      chatId: telegramChatId,
      userId: telegramUserId,
      contactUserId: telegramUserId,
      phoneNumber: testPhone,
    });
    assert.equal(lateTelegramContact.handled, true);
    assert.deepEqual(lateTelegramContact.replies, []);

    // MAX bot_started payload opens only the auth flow and sends its response via MAX API.
    calls.length = 0;
    nextResponse = (url) =>
      url.startsWith('https://max.example.test') ? response(200, { ok: true }) : response(200, {});
    const started = await service.handleMaxUpdate({
      update_type: 'bot_started',
      user: { user_id: Number(maxUserId), is_bot: false, first_name: 'Максим' },
      chat_id: Number(maxChatId),
      payload: 'auth_' + nextAttemptId,
    });
    assert.equal(started.handled, true);
    assert.equal(calls.length, 1);
    assert.match(calls[0]?.url ?? '', /https:\/\/max\.example\.test\/messages\?chat_id=333$/);
    assert.equal(
      (calls[0]?.init?.headers as Record<string, string>)['Authorization'],
      'synthetic-max-bot-token',
    );
    assert.match(JSON.parse(String(calls[0]?.init?.body)).text, /6-значный код/);

    const maxPresence = await service.handleMaxUpdate({
      update_type: 'message_created',
      message: {
        sender: { user_id: Number(maxUserId), is_bot: false, first_name: 'Максим' },
        recipient: { chat_id: Number(maxChatId), user_id: Number(maxBotUserId), chat_type: 'dialog' },
        body: { mid: 'mid-presence', text: '123456' },
      },
    });
    assert.equal(maxPresence.handled, true);
    const maxSentAfterPresence = calls
      .filter((call) => call.url.startsWith('https://max.example.test'))
      .at(-1);
    const maxSentBody = JSON.parse(String(maxSentAfterPresence?.init?.body));
    assert.equal(maxSentBody.attachments?.[0]?.type, 'inline_keyboard');
    assert.equal(maxSentBody.attachments?.[0]?.payload?.buttons?.[0]?.[0]?.type, 'request_contact');

    const card =
      'BEGIN:VCARD\r\nVERSION:3.0\r\nTEL;TYPE=cell:+79990000001\r\nFN:Максим\r\nEND:VCARD\r\n';
    const vcfInfo = card.replaceAll('\r\n', '\\r\\n');
    const validHash = createHmac('sha256', 'synthetic-max-bot-token').update(card).digest('hex');
    const invalidContact = {
      update_type: 'message_created',
      message: {
        sender: { user_id: Number(maxUserId), is_bot: false },
        recipient: { chat_id: Number(maxChatId), user_id: Number(maxBotUserId), chat_type: 'dialog' },
        body: {
          text: '',
          attachments: [
            {
              type: 'contact',
              payload: {
                vcf_info: vcfInfo,
                hash: '0'.repeat(64),
                max_info: { user_id: Number(maxUserId), is_bot: false },
              },
            },
          ],
        },
      },
    };
    const beforeInvalid = calls.length;
    const badContact = await service.handleMaxUpdate(invalidContact);
    assert.equal(badContact.handled, true);
    assert.equal(
      calls.slice(beforeInvalid).filter((call) => call.url.includes('/auth/bot-attempts/')).length,
      0,
    );
    assert.match(JSON.parse(String(calls.at(-1)?.init?.body)).text, /Не удалось подтвердить/);

    // A valid HMAC without max_info is not proof that the sender shared their own contact.
    const withoutOwner = {
      ...invalidContact,
      message: {
        ...invalidContact.message,
        body: {
          ...invalidContact.message.body,
          attachments: [{ type: 'contact', payload: { vcf_info: vcfInfo, hash: validHash } }],
        },
      },
    };
    const beforeOwnerless = calls.length;
    const afterOwnerless = await service.handleMaxUpdate(withoutOwner);
    assert.equal(afterOwnerless.handled, true);
    assert.equal(
      calls.slice(beforeOwnerless).filter((call) => call.url.includes('/auth/bot-attempts/'))
        .length,
      0,
    );
    assert.match(JSON.parse(String(calls.at(-1)?.init?.body)).text, /Не удалось подтвердить/);

    nextResponse = (url) =>
      url.includes('/phone')
        ? response(200, { state: 'APPROVED', completionCode: '112233', returnToken })
        : response(200, { ok: true });
    const goodContact = {
      ...invalidContact,
      message: {
        ...invalidContact.message,
        body: {
          ...invalidContact.message.body,
          attachments: [
            {
              type: 'contact',
              payload: {
                vcf_info: vcfInfo,
                hash: validHash,
                max_info: { user_id: Number(maxUserId), is_bot: false },
              },
            },
          ],
        },
      },
    };
    const okReply = nextResponse;
    for (const fail of ['http', 'timeout']) {
      nextResponse = (url, body) => {
        if (!url.startsWith('https://max.example.test')) return okReply(url, body);
        if (fail === 'timeout') throw new Error('test timeout');
        return response(503, {});
      };
      assert.equal((await service.handleMaxUpdate(goodContact)).handled, true);
    }
    nextResponse = okReply;
    const okContact = await service.handleMaxUpdate(goodContact);
    assert.equal(okContact.handled, true);
    assert.match(JSON.parse(String(calls.at(-1)?.init?.body)).text, /112233/);
    const button = JSON.parse(String(calls.at(-1)?.init?.body)).attachments[0].payload.buttons[0][0];
    assert.deepEqual(button, {
      type: 'link', text: 'Войти в ПадлХАБ',
      url: 'https://web.example.test/#bot-return=' + nextAttemptId + '.' + returnToken,
    });
    const contactCall = calls.find((call) => call.url.includes('/phone'));
    assert.equal(JSON.parse(String(contactCall?.init?.body)).phoneE164, testPhone);

    // A delayed replay of the same auth contact must not leak into support after success.
    nextResponse = () => response(200, {});
    const afterMaxSuccess = await service.handleMaxUpdate(goodContact);
    assert.equal(afterMaxSuccess.handled, true);

    const maxText = (text: string) => ({
      ...goodContact,
      message: { ...goodContact.message, body: { text } },
    });
    for (const text of [button.url, 'Код входа 112233']) {
      assert.equal((await service.handleMaxUpdate(maxText(text))).handled, true);
      assert.equal((await service.handleTelegramText({chatId:'other',userId:'other',text})).handled, true);
    }
    const restarted = new BotAuthService();
    const misplaced = await restarted.handleTelegramText({
      chatId: telegramChatId, userId: telegramUserId, text: ' 654321 ',
    });
    assert.equal(misplaced.handled, true);
    assert.ok(!JSON.stringify(misplaced).includes('654321'));
    assert.equal((await restarted.handleMaxUpdate(maxText(' 112233 '))).handled, true);
    assert.ok(!String(calls.at(-1)?.init?.body).includes('112233'));
    assert.equal((await restarted.handleMaxUpdate(maxText('Бронь 112233'))).handled, false);
    const chatReply = maxText('Можно уточнить время тренировки?');
    const lateCode = maxText(' 123456 ');
    const beforeChat = calls.length;
    assert.equal((await service.handleMaxUpdate(chatReply)).handled, false);

    // The first reply after the completed record ages out must reach support on this update.
    const realNow = Date.now;
    let now = realNow() + 61 * 60_000;
    Date.now = () => now;
    try {
      assert.equal((await service.handleMaxUpdate(chatReply)).handled, false);
      assert.equal((await service.handleMaxUpdate(lateCode)).handled, true);
      assert.equal((await service.handleMaxUpdate(goodContact)).handled, true);
      assert.equal(calls.length, beforeChat);

      // A different sender must not bypass the auth gate or consume the owner's pending state.
      now += 61 * 60_000;
      const otherSender = {
        ...chatReply,
        message: { ...chatReply.message, sender: { user_id: 999, is_bot: false } },
      };
      assert.equal((await service.handleMaxUpdate(otherSender)).handled, true);
      assert.equal(calls.length, beforeChat);
      assert.equal((await service.handleMaxUpdate(chatReply)).handled, false);
      assert.equal(calls.length, beforeChat);

      // An abandoned login also expires. Only an actual auth input warrants an expiry notice.
      for (const first of [chatReply, lateCode, goodContact]) {
        await service.handleMaxUpdate(maxText('/start auth_' + attemptId));
        now += 31 * 60_000;
        const beforeExpiry: number = calls.length;
        const authInput = first !== chatReply;
        assert.equal((await service.handleMaxUpdate(first)).handled, authInput);
        assert.equal(calls.length, beforeExpiry + (authInput ? 1 : 0));
        if (authInput) {
          assert.match(calls.at(-1)?.url ?? '', /^https:\/\/max\.example\.test\/messages/);
          assert.match(JSON.parse(String(calls.at(-1)?.init?.body)).text, /Вход через бота истёк/);
        }
        assert.equal((await service.handleMaxUpdate(chatReply)).handled, false);
        assert.equal((await service.handleMaxUpdate(goodContact)).handled, true);
        assert.equal((await service.handleMaxUpdate(lateCode)).handled, true);
        assert.equal(calls.length, beforeExpiry + (authInput ? 1 : 0));
      }

      // Node-RED also recognizes legacy contact and text fields outside message.body.
      const empty = maxText('');
      const contact = { phone_number: testPhone };
      const replays = [
        { ...empty, message: { ...empty.message, body: { contact } } },
        { ...empty, message: { ...empty.message, attachments: [{ type: 'CONTACT', payload: contact }] } },
        { ...empty, data: { attachments: [{ contact }] } },
        { ...empty, message: { ...empty.message, text: '123456' } },
        { ...empty, content: '/start auth_' + attemptId },
        // Support stores the raw update, including fields shadowed by the displayed text.
        { ...chatReply, message: { ...chatReply.message, text: '123456' } },
        { ...chatReply, content: '/start auth_' + attemptId },
        { ...chatReply, data: { body: { attachments: [{ type: 'contact', payload: contact }] } } },
      ];
      now += 61 * 60_000;
      const beforeReplays = calls.length;
      for (const replay of replays) {
        assert.equal((await service.handleMaxUpdate(replay)).handled, true);
      }
      assert.equal(calls.length, beforeReplays + 1);
      assert.match(JSON.parse(String(calls.at(-1)?.init?.body)).text, /Вход через бота истёк/);
      assert.equal((await service.handleMaxUpdate(chatReply)).handled, false);
    } finally {
      Date.now = realNow;
    }

    // Unknown non-auth bot_started payload is not swallowed.
    const plainStart = await service.handleMaxUpdate({
      update_type: 'bot_started',
      user: { user_id: 1, is_bot: false },
      chat_id: 2,
      payload: 'station:test',
    });
    assert.equal(plainStart.handled, false);

    // (One-click flow)
    // One-click deep link embeds the presence code: no manual code entry, go straight to contact.
    const linkedAttemptId = '11111111-2222-4333-8444-555555555555';
    calls.length = 0;
    nextResponse = (url) =>
      url.includes('/presence') ? response(200, { state: 'PRESENCE_VERIFIED' }) : response(200, {});
    const linkedStart = await service.handleTelegramText({
      chatId: '777',
      userId: '777',
      text: `/start auth_${linkedAttemptId}_123456`,
      displayName: 'Ссылка',
    });
    assert.equal(linkedStart.handled, true);
    assert.equal(linkedStart.replies[0]?.requestContact, true);
    assert.equal(linkedStart.replies[0]?.text.includes('6-значный'), false);
    assert.equal(calls.length, 1);
    assert.match(calls[0]?.url ?? '', /presence$/);
    assert.equal(JSON.parse(String(calls[0]?.init?.body)).presenceCode, '123456');

    const invalidLink = await service.handleTelegramText({
      chatId: '778',
      userId: '778',
      text: `/start auth_${linkedAttemptId}_12345`,
    });
    assert.equal(invalidLink.handled, true);
    assert.match(invalidLink.replies[0]?.text ?? '', /недействительна/);
    assert.equal(calls.length, 1);

    process.env.BOT_AUTH_LK2_WEB_ORIGIN = 'http://untrusted.example.test';
    nextResponse = () => response(200, { state: 'APPROVED', completionCode: '456789', returnToken });
    const fallback = await service.handleTelegramContact({
      chatId: '777', userId: '777', contactUserId: '777', phoneNumber: testPhone,
    });
    assert.equal(fallback.replies[0]?.returnUrl, undefined);
    assert.match(fallback.replies[0]?.copyCode ?? '', /^\d{6}$/);
    assert.match(fallback.replies[0]?.text ?? '', /456789/);
    assert.ok(!JSON.stringify(fallback).includes(returnToken));

    calls.length = 0;
    nextResponse = (url) =>
      url.startsWith('https://max.example.test') ? response(200, { ok: true }) : response(200, {});
    const linkedMaxStart = await service.handleMaxUpdate({
      update_type: 'bot_started',
      user: { user_id: 8888, is_bot: false, first_name: 'Ссылка' },
      chat_id: 8888,
      payload: `auth_${linkedAttemptId}_654321`,
    });
    assert.equal(linkedMaxStart.handled, true);
    assert.equal(calls.length, 2);
    const linkedMaxPresence = calls.find((call) => call.url.includes('/presence'));
    assert.equal(JSON.parse(String(linkedMaxPresence?.init?.body)).presenceCode, '654321');
    const linkedMaxMessage = JSON.parse(String(calls.at(-1)?.init?.body));
    assert.equal(linkedMaxMessage.attachments?.[0]?.payload?.buttons?.[0]?.[0]?.type, 'request_contact');

    // Disabled switch is a no-op for both providers.
    process.env.BOT_AUTH_ENABLED = 'false';
    const disabledService = new BotAuthService();
    assert.deepEqual(
      await disabledService.handleTelegramText({
        chatId: '1',
        userId: '2',
        text: '/start auth_' + attemptId,
      }),
      { handled: false, replies: [] },
    );
    assert.equal(
      (
        await disabledService.handleMaxUpdate({
          update_type: 'bot_started',
          payload: 'auth_' + attemptId,
        })
      ).handled,
      false,
    );

    // Node-RED must probe auth before its support resolve and may continue only on a real handled:false.
    const flow = JSON.parse(
      fs.readFileSync('node-red/max-support-bridge-flow.json', 'utf8'),
    ) as Array<{ id: string; wires?: unknown; func?: string }>;
    const normalize = flow.find((node) => node.id === '490575a5e40c77d2')!;
    const probePrep = flow.find((node) => node.id === 'a7b3c9d4e5f60001')!;
    const probeRequest = flow.find((node) => node.id === 'a7b3c9d4e5f60002')!;
    const probeGate = flow.find((node) => node.id === 'a7b3c9d4e5f60003')!;
    const supportResolve = flow.find((node) => node.id === '2025295e66d2f02a')!;
    assert.deepEqual((normalize.wires as unknown[])[0], ['a7b3c9d4e5f60001']);
    assert.deepEqual(probePrep.wires, [['a7b3c9d4e5f60002']]);
    assert.deepEqual(probeRequest.wires, [['a7b3c9d4e5f60003']]);
    assert.deepEqual(probeGate.wires, [[supportResolve.id]]);
    assert.match(probePrep.func ?? '', /\/integrations\/bot-auth\/max\/update/);
    assert.match(probePrep.func ?? '', /BOT_AUTH_INTEGRATION_TOKEN/);
    assert.match(probeGate.func ?? '', /status !== 200/);
    assert.match(probeGate.func ?? '', /response\.handled !== false/);

    console.log(
      'CUP bot auth: Telegram/MAX provider proof, state, replies and fail-closed gates PASS',
    );
  } finally {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
