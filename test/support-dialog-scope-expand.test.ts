// The DTO decorators need the metadata polyfill before the module is imported.
import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Role } from '../src/common/rbac/role.enum';
import { RequestUser } from '../src/common/rbac/request-user.interface';
import { SupportConnectorRegistry } from '../src/support/connectors/support-connector.registry';
import { IngestSupportEventDto } from '../src/support/dto/ingest-support-event.dto';
import {
  SupportPersistedState,
  SupportPersistenceService
} from '../src/support/support-persistence.service';
import { SupportController } from '../src/support/support.controller';
import { StationEventDto } from '../src/support/dto/station-event.dto';
import { SupportService } from '../src/support/support.service';
import {
  SUPPORT_UNASSIGNED_STATION_NAME,
  SupportClientAuthStatus,
  SupportClientProfile, SupportMessage,
  SupportConnectorRoute,
  SupportDialog,
  SupportDialogScope,
  SupportDialogStatus,
  SupportMessageDirection,
  SupportMessageKind
} from '../src/support/support.types';

const createdAt = '2026-09-24T10:00:00.000Z';

class InMemorySupportPersistence {
  private state: SupportPersistedState;

  constructor(initialState: SupportPersistedState) {
    this.state = structuredClone(initialState);
  }

  isEnabled(): boolean {
    return true;
  }

  async loadState(): Promise<SupportPersistedState> {
    return structuredClone(this.state);
  }

  persistClient(client: SupportClientProfile): void {
    this.state.clients = [...this.state.clients.filter(row => row.id !== client.id), structuredClone(client)];
  }

  async loadHistoryDialog(id: string) {
    return this.dialogs().find(dialog => dialog.id === id) ?? null;
  }

  async listStationDialogs(prefix: string) {
    return this.dialogs().filter(dialog => dialog.id.startsWith(prefix));
  }

  async findHistoryMessages(dialog: SupportDialog) {
    return structuredClone(this.state.messages.filter(message => message.dialogId === dialog.id));
  }

  async markHistoryRead() { return true; }

  failAfterInsert = false;

  async acceptStationMessage(client: SupportClientProfile, message: SupportMessage,
    project: (stored: SupportDialog | null) => SupportDialog) {
    const prior = this.state.messages.find(item => item.id === message.id);
    const stored = this.dialogs().find(item => item.id === message.dialogId) ?? null;
    if (prior) {
      if (prior.meta?.stationCommand !== message.meta?.stationCommand) throw new Error('IDEMPOTENCY_KEY_REUSED');
      return { dialog: stored, message: prior, replayed: true };
    }
    const dialog = project(stored);
    const before = structuredClone(this.state);
    this.persistClient(client);
    this.persistMessage(message);
    if (this.failAfterInsert) { this.state = before; throw new Error('aborted'); }
    this.persistDialog(dialog);
    return { dialog, message, replayed: false };
  }

  persistDialog(dialog: SupportDialog): void {
    const dialogs = this.state.dialogs.filter((item) => item.id !== dialog.id);
    dialogs.push(structuredClone(dialog));
    this.state = { ...this.state, dialogs };
  }

  persistMessage(message: SupportMessage): void { this.state.messages.push(structuredClone(message)); }

  persistServiceMessage(): void {}

  persistResponseMetric(): void {}

  persistOutboxCommand(): void {}

  async findServiceMessages(): Promise<[]> {
    return [];
  }

  async getRuntimeDiagnostics(): Promise<never> {
    throw new Error('Not implemented for this test');
  }

  async findDialogIdsByPhone(): Promise<string[]> {
    return [];
  }

  async findClients(): Promise<[]> {
    return [];
  }

  async findDialogsByClientId(): Promise<[]> {
    return [];
  }

  dialogs(): SupportDialog[] {
    return structuredClone(this.state.dialogs);
  }
}

function createConnectorRegistry(): SupportConnectorRegistry {
  return {
    resolveRoute(rawRoute: unknown): SupportConnectorRoute | undefined {
      const normalized = String(rawRoute ?? '').trim().toUpperCase();
      return Object.values(SupportConnectorRoute).find((value) => value === normalized);
    },
    listEntries() {
      return [];
    },
    normalizeIncomingEvent() {
      return {};
    }
  } as unknown as SupportConnectorRegistry;
}

function createQuickRepliesStub() {
  return {
    registerUsage() {},
    listRules() {
      return [];
    },
    findMatchingRules() {
      return [];
    }
  };
}

function createService(persistence: InMemorySupportPersistence): SupportService {
  return new SupportService(
    persistence as unknown as SupportPersistenceService,
    createConnectorRegistry(),
    createQuickRepliesStub() as never
  );
}

function emptyState(): SupportPersistedState {
  return { clients: [], dialogs: [], messages: [], responseMetrics: [], outbox: [] };
}

function event(overrides: Partial<IngestSupportEventDto> = {}): IngestSupportEventDto {
  return {
    connector: 'LK_WEB_MESSENGER',
    direction: SupportMessageDirection.INBOUND,
    authorType: 'CLIENT',
    eventType: 'MESSAGE',
    kind: SupportMessageKind.TEXT,
    phone: '79990000001',
    text: 'Здравствуйте',
    stationId: 'Yasenevo',
    stationName: 'Ясенево',
    ...overrides
  };
}

/** The access pattern the existing support tests already prove works. */
function dialogFixture(overrides: Partial<SupportDialog> = {}): SupportDialog {
  return {
    id: 'dialog-promo-1',
    clientId: 'client-1',
    stationId: 'promo',
    stationName: 'promo',
    accessStationIds: ['promo'],
    writeStationIds: ['promo'],
    readOnlyStationIds: [],
    status: SupportDialogStatus.OPEN,
    authStatus: SupportClientAuthStatus.VERIFIED,
    currentPhone: '79170000000',
    phones: ['79170000000'],
    emails: [],
    connectors: [SupportConnectorRoute.PROMO_WEB_MESSENGER],
    lastInboundConnector: SupportConnectorRoute.PROMO_WEB_MESSENGER,
    lastReplyConnector: undefined,
    subject: 'Диалог promo',
    unreadCount: 0,
    hasUnreadMessages: false,
    hasNewMessages: false,
    isResolved: false,
    resolvedAt: undefined,
    resolvedByUserId: undefined,
    waitingForStaffSince: undefined,
    pendingClientMessageIds: [],
    responseTimeTotalMs: 0,
    responseCount: 0,
    averageFirstResponseMs: undefined,
    lastFirstResponseMs: undefined,
    lastMessageAt: createdAt,
    lastRankingMessageAt: createdAt,
    lastMessageText: 'Нужна помощь',
    lastMessageSenderRole: Role.CLIENT,
    lastClientMessageAt: createdAt,
    lastStaffMessageAt: undefined,
    ai: undefined,
    settings: undefined,
    createdAt,
    updatedAt: createdAt,
    ...overrides
  };
}

function clientProfile() {
  return {
    id: 'client-1',
    displayName: 'Promo User',
    authStatus: SupportClientAuthStatus.VERIFIED,
    unverifiedTextAttempts: 0,
    primaryPhone: '79170000000',
    phones: ['79170000000'],
    emails: [],
    identities: [],
    currentStationId: 'promo',
    currentStationName: SUPPORT_UNASSIGNED_STATION_NAME,
    createdAt,
    updatedAt: createdAt
  };
}

function createUser(): RequestUser {
  return {
    id: 'support-1',
    roles: [Role.SUPPORT],
    stationIds: ['promo'],
    connectorRoutes: [SupportConnectorRoute.PROMO_WEB_MESSENGER]
  };
}

async function verifyContract(): Promise<void> {
  const accepted = plainToInstance(IngestSupportEventDto, {
    connector: 'LK_WEB_MESSENGER',
    dialogScope: SupportDialogScope.STATION
  });
  const acceptedErrors = await validate(accepted, {
    whitelist: true,
    forbidNonWhitelisted: true
  });
  assert.deepEqual(acceptedErrors, [], 'a declared dialog scope must validate');
  assert.equal(accepted.dialogScope, SupportDialogScope.STATION);

  const invalidScope = plainToInstance(IngestSupportEventDto, {
    connector: 'LK_WEB_MESSENGER',
    dialogScope: 'PER_STATION'
  });
  const invalidErrors = await validate(invalidScope, {
    whitelist: true,
    forbidNonWhitelisted: true
  });
  assert.ok(
    invalidErrors.some((error) => error.property === 'dialogScope'),
    'an unknown scope value must be refused'
  );

  const unknownProperty = plainToInstance(IngestSupportEventDto, {
    connector: 'LK_WEB_MESSENGER',
    dialogScopeUnknown: true
  });
  const unknownErrors = await validate(unknownProperty, {
    whitelist: true,
    forbidNonWhitelisted: true
  });
  assert.ok(
    unknownErrors.some((error) =>
      Object.values(error.constraints ?? {}).some((message) =>
        message.includes('dialogScopeUnknown')
      )
    ),
    'an undeclared property must still be refused'
  );
}

async function verifyResolutionIsUnchanged(): Promise<void> {
  const persistence = new InMemorySupportPersistence(emptyState());
  const service = createService(persistence);
  await service.hydrateFromPersistence();

  const first = await service.ingestEvent(event());
  assert.equal(
    first.dialog.dialogScope,
    SupportDialogScope.CLIENT,
    'an event without a scope stays client-scoped'
  );

  const second = await service.ingestEvent(
    event({ stationId: 'Nagatinskaya', stationName: 'Нагатинская', text: 'И ещё' })
  );
  assert.equal(
    second.dialog.id,
    first.dialog.id,
    'resolution still keeps one dialog per client and connector'
  );
  assert.equal(persistence.dialogs().length, 1);
}

async function verifyScopeIsStored(): Promise<void> {
  const persistence = new InMemorySupportPersistence(emptyState());
  const service = createService(persistence);
  await service.hydrateFromPersistence();

  const result = await service.ingestEvent(event({ dialogScope: SupportDialogScope.STATION }));
  assert.equal(result.dialog.dialogScope, SupportDialogScope.STATION);
  const stored = persistence.dialogs().find((dialog) => dialog.id === result.dialog.id);
  assert.equal(
    stored?.dialogScope,
    SupportDialogScope.STATION,
    'the declared scope must survive persistence'
  );
}

async function verifySeparateStations(): Promise<void> {
  const persistence = new InMemorySupportPersistence(emptyState());
  const service = createService(persistence);
  await service.hydrateFromPersistence();

  const first = await service.ingestEvent(
    event({
      dialogScope: SupportDialogScope.STATION,
      selectedStationId: 'Yasenevo',
      selectedStationName: 'Ясенево'
    })
  );
  assert.equal(first.dialog.dialogScope, SupportDialogScope.STATION);

  const second = await service.ingestEvent(
    event({
      dialogScope: SupportDialogScope.STATION,
      selectedStationId: 'Nagatinskaya',
      selectedStationName: 'Нагатинская',
      stationId: 'Nagatinskaya',
      stationName: 'Нагатинская',
      text: 'И ещё'
    })
  );
  assert.notEqual(second.dialog.id, first.dialog.id);
  assert.equal(persistence.dialogs().length, 2);
  assert.equal(first.dialog.stationId, 'Yasenevo');
  assert.equal(second.dialog.stationId, 'Nagatinskaya');
  assert.equal(first.client.currentStationId, undefined);
  const third = await service.ingestEvent(event({ dialogScope: SupportDialogScope.STATION }));
  assert.equal(third.dialog.id, first.dialog.id);
  await assert.rejects(service.ingestEvent(event({ dialogScope: SupportDialogScope.STATION, stationId: undefined })));
}

async function verifyBridge() {
  const persistence = new InMemorySupportPersistence(emptyState());
  const service = createService(persistence);
  const controller = new SupportController(service);
  const viewer = 'a'.repeat(64), other = 'b'.repeat(64);
  const token = 's'.repeat(32);
  const dto = (stationId: string, key: string, text: string): StationEventDto => ({
    dialogScope: 'STATION', phone: '79990000001', stationId, stationName: stationId, text,
    externalMessageId: 'phub:' + key.repeat(48)
  });
  const a = dto('Yasenevo', '1', 'A');
  const b = dto('Nagatinskaya', '2', 'B');
  const before = process.env.SUPPORT_STATIONS_TOKEN;
  try {
    delete process.env.SUPPORT_STATIONS_TOKEN;
    assert.throws(() => controller.stationDialogs(token, viewer));
    process.env.SUPPORT_STATIONS_TOKEN = token;
    assert.throws(() => controller.stationDialogs('wrong', viewer));
    assert.throws(() => controller.stationDialogs(token, '.*'));
    assert.equal((await validate(plainToInstance(StationEventDto, a), { whitelist: true, forbidNonWhitelisted: true })).length, 0);
    assert.ok((await validate(plainToInstance(StationEventDto, { ...a, connector: 'MAX_BOT' }),
      { whitelist: true, forbidNonWhitelisted: true })).length);
    const legacy = await service.ingestEvent(event({selectedStationId: 'Piter', stationId: 'Piter', text: 'legacy'}));
    const notifications: string[] = [];
    service.registerMessageObserver(dialog => { notifications.push(dialog.id); });
    await assert.rejects(service.stationEvent(viewer, {...a, stationId:'yas'}));
    persistence.failAfterInsert = true;
    await assert.rejects(service.stationEvent(viewer, a), /aborted/);
    assert.deepEqual((await service.stationDialogs(viewer)).dialogs, []);
    persistence.failAfterInsert = false;
    const [first, second] = await Promise.all([controller.stationEvent(a, token, viewer),
      controller.stationEvent(b, token, viewer)]);
    assert.notEqual(first.dialog.id, second.dialog.id);
    assert.equal((await controller.stationEvent(a, token, viewer)).dialog.id, first.dialog.id);
    await assert.rejects(controller.stationEvent({...a, text:'changed'}, token, viewer), /Conflict|IDEMPOTENCY/);
    const race = await Promise.allSettled(['one','two'].map(text =>
      controller.stationEvent(dto('Yasenevo', '3', text), token, viewer)));
    assert.equal(race.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal((await service.stationDialogs(viewer)).dialogs.length, 2);
    assert.equal((await service.stationDialogs(other)).dialogs.length, 0);
    await assert.rejects(service.stationMessages(other, first.dialog.id, 50, Date.now()+1000));
    const otherA = await service.stationEvent(other, a);
    assert.notEqual(otherA.dialog.id, first.dialog.id);
    const staff = {id:'staff',roles:[Role.SUPER_ADMIN],stationIds:[],connectorRoutes:[]};
    const limited = {...staff, roles:[Role.STATION_ADMIN],stationIds:['Yasenevo'],
      connectorRoutes:[SupportConnectorRoute.LK_WEB_MESSENGER]};
    await assert.rejects(service.replyToDialog(second.dialog.id,{text:'forbidden'},limited));
    const key = 'synthetic-reply-command';
    const send = (text = 'answer A') => service.replyToDialog(first.dialog.id, {text}, staff, key);
    await assert.rejects(service.replyToDialog(first.dialog.id,{text:'no key'},staff));
    persistence.failAfterInsert = true;
    await assert.rejects(send(), /aborted/);
    assert.equal((await service.stationMessages(viewer, first.dialog.id, 50, Date.now()+1000)).messages.length, 2);
    persistence.failAfterInsert = false;
    const [reply, retry] = await Promise.all([send(), send()]);
    assert.deepEqual(retry.message, reply.message);
    await assert.rejects(send('changed'), /IDEMPOTENCY/);
    assert.equal(reply.outbox, undefined);
    assert.deepEqual(notifications, [], 'no station content reaches the shared client push observer');
    assert.equal((await service.resolveClient({phone:a.phone})).client?.currentStationId, 'Piter');
    const restarted = createService(persistence);
    await restarted.hydrateFromPersistence();
    (restarted as unknown as { reconcileState(): void }).reconcileState();
    assert.equal((await restarted.stationDialogs(viewer)).dialogs.length, 2);
    const page = await restarted.stationMessages(viewer, first.dialog.id, 50, Date.now()+1000);
    assert.deepEqual(page.messages.map(item => item.text), ['A', 'one', 'answer A']);
    assert.deepEqual((await restarted.listMessages(second.dialog.id,staff)).map(item => item.text), ['B']);
    assert.deepEqual((await restarted.listMessages(legacy.dialog.id,staff)).map(item => item.text), ['legacy']);
    assert.equal((await restarted.stationEvent(viewer, a)).dialog.id, first.dialog.id);
    assert.equal((await restarted.stationMessages(viewer, first.dialog.id, 50, Date.now()+1000)).messages.length, 3);
  } finally {
    if (before === undefined) delete process.env.SUPPORT_STATIONS_TOKEN;
    else process.env.SUPPORT_STATIONS_TOKEN = before;
  }
}

async function verifySummaryDefaults(): Promise<void> {
  const persistence = new InMemorySupportPersistence({
    ...emptyState(),
    clients: [clientProfile()],
    dialogs: [
      dialogFixture(),
      dialogFixture({ id: 'dialog-promo-2', dialogScope: SupportDialogScope.STATION })
    ]
  });
  const service = createService(persistence);
  await service.hydrateFromPersistence();
  const user = createUser();

  assert.equal(
    service.getDialogSummary('dialog-promo-1', user).dialogScope,
    SupportDialogScope.CLIENT,
    'a legacy row without the field reads as client-scoped'
  );
  assert.equal(
    service.getDialogSummary('dialog-promo-2', user).dialogScope,
    SupportDialogScope.STATION,
    'a stored station scope is reported on the summary'
  );
}

async function verifyAcademyRoutes(): Promise<void> {
  const academy = SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER;
  const web = SupportConnectorRoute.LK_WEB_MESSENGER;
  const ids = ['bratislavskaya', 'kantemirovskaya', 'novatorskaya', 'sevastopolskaya',
    'Yasenevo', 'Nagatinskaya', 'NagatinskayaP', 'Piter', 'Terehovo', 'Skolkovo', 'seleger', 'lub', 'fixture-resort'];
  const viewer = 'd'.repeat(64);
  const persistence = new InMemorySupportPersistence(emptyState());
  const service = createService(persistence);
  const send = (stationId: string, n: number) => service.stationEvent(viewer, {
    stationId, stationName: n < 4 ? 'Нагатинская' : stationId, dialogScope: 'STATION', phone: '79990000001',
    text: 'question ' + n, externalMessageId: 'phub:' + n.toString(16).padStart(48, '0')
  });
  const staff = (i: number, route = i < 4 ? academy : web): RequestUser => ({
    id: 'staff-' + i, login: 'private-login', roles: [Role.STATION_ADMIN], connectorRoutes: [route], stationIds: [ids[i]]
  });
  await assert.rejects(send('Novatorskaya', 100));
  const threads: string[] = [];
  for (const [i, id] of ids.entries()) threads.push((await send(id, i)).dialog.id);
  assert.equal(new Set(threads).size, ids.length);
  for (const [i, id] of [...ids.entries()].reverse()) {
    const thread = threads[i];
    assert.equal((await send(id, i)).dialog.id, thread);
    const reply = (user: RequestUser) => service.replyToDialog(thread, {text:'answer ' + i}, user, 'synthetic-response-' + i);
    await assert.rejects(reply(staff(i, i < 4 ? web : academy)));
    for (let j = 0; j < ids.length; j++) if (i !== j) await assert.rejects(reply(staff(j)));
    const sent = await reply(staff(i));
    assert.equal(sent.message.senderName, 'Администратор станции');
    assert.equal(sent.message.connector, i < 4 ? academy : web);
    assert.equal(sent.outbox, undefined);
    assert.equal((await reply(staff(i))).message.id, sent.message.id);
  }
  const reloaded = createService(persistence);
  await reloaded.hydrateFromPersistence();
  (reloaded as unknown as { reconcileState(): void }).reconcileState();
  assert.equal((await reloaded.stationDialogs(viewer)).dialogs.length, 13);
  for (const [i, thread] of threads.entries()) {
    const page = await reloaded.stationMessages(viewer, thread, 50, Date.now()+1000);
    assert.equal(page.messages[1].senderName, 'Администратор станции');
    assert.deepEqual(page.messages.map(m => m.text), ['question ' + i, 'answer ' + i]);
    await assert.rejects(reloaded.stationMessages('f'.repeat(64), thread, 50, Date.now()+1000));
  }
  const first = persistence.dialogs().find(d => d.id === threads[0])!;
  persistence.persistDialog({...first, connectors:[web]});
  await assert.rejects(reloaded.stationMessages(viewer, first.id, 50, Date.now()+1000));
  await assert.rejects(send(ids[0], 101));
  assert.equal((await reloaded.stationDialogs(viewer)).dialogs.length, 12);
}

async function main(): Promise<void> {
  await verifyContract();
  await verifyResolutionIsUnchanged();
  await verifyScopeIsStored();
  await verifySeparateStations();
  await verifySummaryDefaults();
  await verifyBridge();
  await verifyAcademyRoutes();
  console.log('Support dialog scope expand test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
