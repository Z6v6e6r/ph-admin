import * as assert from 'node:assert/strict';
import type { BotAuthService } from '../src/bot-auth/bot-auth.service';
import { TelegramOutboxService } from '../src/integrations/telegram/telegram-outbox.service';
import { TelegramConnectorController } from '../src/integrations/telegram/telegram-connector.controller';
import { TelegramConnectorService } from '../src/integrations/telegram/telegram-connector.service';

const secret = 'synthetic-telegram-relay-secret';

function startUpdate(chatId = 7001, userId = 7002) {
  return {
    update_id: 1,
    message: {
      chat: { id: chatId, type: 'private' },
      from: { id: userId, is_bot: false, first_name: 'Тест' },
      text: '/start auth_11111111-1111-4111-8111-111111111111'
    }
  };
}

async function main() {
  const previous = { ...process.env };
  process.env.TELEGRAM_WEBHOOK_SECRET = secret;
  process.env.TELEGRAM_STATION_MAPPINGS = '[]';
  const fetchCalls: string[] = [];
  const originalFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL) => {
    fetchCalls.push(String(input));
    return new Response(JSON.stringify({ ok: false }), { status: 500 });
  }) as typeof fetch;
  try {
    const botAuthCalls: Array<{ kind: 'text' | 'contact'; input: unknown }> = [];
    let handled = true;
    const botAuth = {
      handleTelegramText: async (input: unknown) => {
        botAuthCalls.push({ kind: 'text', input });
        return { handled, replies: [] };
      },
      handleTelegramContact: async (input: unknown) => {
        botAuthCalls.push({ kind: 'contact', input });
        return { handled, replies: [] };
      }
    } as unknown as BotAuthService;
    const messenger = {
      sendMessage: () => {
        throw new Error('legacy support path must not be called');
      },
      registerMessageObserver: () => undefined
    };
    const outbox = {} as never;
    const connector = new TelegramConnectorService(
      messenger as never,
      outbox,
      botAuth
    );
    const controller = new TelegramConnectorController(connector, outbox);

    await assert.rejects(
      () => connector.handleBotAuthRelay(startUpdate(), 'wrong-secret'),
      /Invalid telegram webhook secret/
    );
    await assert.rejects(
      () => connector.handleBotAuthRelay(startUpdate()),
      /Invalid telegram webhook secret/
    );

    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    const unconfigured = new TelegramConnectorService(
      messenger as never,
      outbox,
      botAuth
    );
    await assert.rejects(
      () => unconfigured.handleBotAuthRelay(startUpdate(), undefined),
      /Telegram webhook secret is not configured/
    );
    process.env.TELEGRAM_WEBHOOK_SECRET = secret;

    const start = await connector.handleBotAuthRelay(startUpdate(), secret);
    assert.deepEqual(start, { ok: true, handled: true });
    assert.equal(botAuthCalls.length, 1);
    assert.equal(botAuthCalls[0].kind, 'text');
    assert.equal((botAuthCalls[0].input as { chatId: string }).chatId, '7001');

    handled = true;
    botAuthCalls.length = 0;
    const contact = await connector.handleBotAuthRelay(
      {
        update_id: 2,
        message: {
          chat: { id: 7001, type: 'private' },
          from: { id: 7002, is_bot: false, first_name: 'Тест' },
          contact: { user_id: 7002, phone_number: '+79990000001' }
        }
      },
      secret
    );
    assert.deepEqual(contact, { ok: true, handled: true });
    assert.equal(botAuthCalls[0].kind, 'contact');

    handled = false;
    botAuthCalls.length = 0;
    const ordinary = await connector.handleBotAuthRelay(
      {
        update_id: 3,
        message: {
          chat: { id: 7001, type: 'private' },
          from: { id: 7002, is_bot: false, first_name: 'Тест' },
          text: 'Привет, хочу арендовать корт'
        }
      },
      secret
    );
    assert.deepEqual(ordinary, { ok: true, handled: false });
    assert.equal(botAuthCalls.length, 1);
    assert.equal(fetchCalls.length, 0, 'non-auth message must not enter Telegram support flow');

    botAuthCalls.length = 0;
    const group = await connector.handleBotAuthRelay(
      {
        update_id: 4,
        message: {
          chat: { id: -1001, type: 'supergroup' },
          from: { id: 7002, is_bot: false },
          text: 'ignored'
        }
      },
      secret
    );
    assert.deepEqual(group, { ok: true, handled: false });
    assert.equal(botAuthCalls.length, 0);

    const viaController = await controller.botAuthRelay(startUpdate(), secret);
    assert.deepEqual(viaController, { ok: true, handled: false });

    const url = 'https://web.example.test/#bot-return=synthetic';
    let failures = 0;
    const privateBot = {
      handleTelegramText: async () => ({
        handled: true, replies: [{ text: 'private-proof', copyCode: '012345', returnUrl: url, privateProof: true, onDeliveryFailure: () => { failures++; } }]
      })
    } as unknown as BotAuthService;
    process.env.TELEGRAM_DELIVERY_MODE = 'outbox';
    delete process.env.TELEGRAM_INTEGRATION_TOKEN;
    const queue = new TelegramOutboxService();
    const protectedConnector = new TelegramConnectorService(messenger as never, queue, privateBot);
    const delivery = new TelegramConnectorController(protectedConnector, queue);
    await protectedConnector.handleBotAuthRelay(startUpdate(), secret);
    assert.equal(queue.list().length, 0);
    process.env.TELEGRAM_INTEGRATION_TOKEN = 'fixture-delivery';
    await protectedConnector.handleBotAuthRelay(startUpdate(), secret);
    assert.deepEqual(queue.list()[0].payload, {});
    assert.throws(() => delivery.pullOutbox('wrong'));
    assert.equal(queue.pull().length, 0);
    const leased = delivery.pullOutbox('fixture-delivery').commands[0];
    assert.deepEqual(leased.payload.reply_markup, {
      inline_keyboard: [
        [{ text: 'Скопировать код', copy_text: { text: '012345' } }],
        [{ text: 'Вернуться в ЛК', url }]
      ]
    });
    assert.equal(leased.payload.protect_content, true);
    assert.deepEqual(queue.list()[0].payload, {});
    assert.ok(!JSON.stringify(queue.fail(leased.id, url, true)).includes(url));
    assert.equal(delivery.pullOutbox('fixture-delivery').commands[0].payload.text, 'private-proof');
    assert.deepEqual(queue.ack(leased.id).payload, {});
    assert.ok(!JSON.stringify(queue.list()).includes('private-proof'));

    process.env.TELEGRAM_DELIVERY_MODE = 'direct';
    process.env.TELEGRAM_BOT_TOKEN = 'fixture-bot';
    const direct = new TelegramConnectorService(messenger as never, queue, privateBot);
    await direct.handleBotAuthRelay(startUpdate(), secret);
    global.fetch = async () => { throw new Error('synthetic timeout'); };
    await direct.handleBotAuthRelay(startUpdate(), secret);
    assert.equal(failures, 3); // unprotected queue, HTTP failure and timeout
    let body: Record<string, unknown> = {};
    global.fetch = (async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ ok: true }));
    }) as typeof fetch;
    await new TelegramConnectorService(messenger as never, queue, privateBot)
      .handleBotAuthRelay(startUpdate(), secret);
    assert.deepEqual(body, leased.payload);

    console.log('CUP Telegram bot-auth relay: handled/auth-only boundary PASS');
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
