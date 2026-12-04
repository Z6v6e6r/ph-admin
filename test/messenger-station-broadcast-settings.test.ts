import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import { RequestUser } from '../src/common/rbac/request-user.interface';
import { Role } from '../src/common/rbac/role.enum';
import { CreateStationDto } from '../src/messenger/dto/create-station.dto';
import { UpdateStationBroadcastTargetsDto } from '../src/messenger/dto/update-station-broadcast-targets.dto';
import { UpdateStationDto } from '../src/messenger/dto/update-station.dto';
import { MessengerPersistenceService } from '../src/messenger/messenger-persistence.service';
import { MessengerService } from '../src/messenger/messenger.service';
import { MessengerStationConfig } from '../src/messenger/messenger.types';

const BOX_ID = '7ff7af60-53e4-4cbc-89c3-4170b93697dc';
const SECOND_BOX_ID = 'b9dcfdb5-b8f5-4b1d-b251-f2cb4f73a641';

function createUser(): RequestUser {
  return {
    id: 'super-admin-1',
    roles: [Role.SUPER_ADMIN],
    stationIds: [],
    connectorRoutes: []
  };
}

function createSupportUser(): RequestUser {
  return {
    id: 'support-1',
    roles: [Role.SUPPORT],
    stationIds: [],
    connectorRoutes: []
  };
}

function createManagerUser(): RequestUser {
  return {
    id: 'manager-1',
    roles: [Role.MANAGER],
    stationIds: [],
    connectorRoutes: []
  };
}

async function validateDto<T extends object>(
  metatype: new () => T,
  payload: Record<string, unknown>
): Promise<T> {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true
  });
  return pipe.transform(payload, { type: 'body', metatype }) as Promise<T>;
}

async function main(): Promise<void> {
  const validCreate = await validateDto(CreateStationDto, {
    stationId: 'box-test',
    stationName: 'Тестовая станция',
    tournamentBroadcastBoxId: BOX_ID
  });
  assert.equal(validCreate.tournamentBroadcastBoxId, BOX_ID);

  await assert.rejects(
    validateDto(CreateStationDto, {
      stationId: 'invalid-box-test',
      tournamentBroadcastBoxId: `${BOX_ID}a`
    })
  );
  const clearUpdate = await validateDto(UpdateStationDto, {
    tournamentBroadcastBoxId: null
  });
  assert.equal(clearUpdate.tournamentBroadcastBoxId, null);

  const persisted: MessengerStationConfig[] = [];
  const service = new MessengerService(
    {} as never,
    { listRules: () => [] } as never,
    {
      persistStation(station: MessengerStationConfig) {
        persisted.push(structuredClone(station));
      }
    } as unknown as MessengerPersistenceService
  );
  const user = createUser();
  const created = service.createStationConfig(validCreate, user);
  assert.equal(created.tournamentBroadcastBoxId, BOX_ID);
  assert.equal(persisted.at(-1)?.tournamentBroadcastBoxId, BOX_ID);
  assert.equal(
    service.listStationConfigs(user).find((station) => station.stationId === 'box-test')
      ?.tournamentBroadcastBoxId,
    BOX_ID
  );
  assert.equal(
    service
      .listStationConfigs(createManagerUser())
      .find((station) => station.stationId === 'box-test')?.tournamentBroadcastBoxId,
    BOX_ID
  );
  assert.equal(
    'tournamentBroadcastBoxId' in
      (service
        .listStationConfigs(createSupportUser())
        .find((station) => station.stationId === 'box-test') ?? {}),
    false
  );
  assert.throws(() =>
    service.updateStationConfig(
      'box-test',
      { tournamentBroadcastBoxId: 'b9dcfdb5-b8f5-4b1d-b251-f2cb4f73a641' },
      createSupportUser()
    )
  );

  const unchanged = service.updateStationConfig('box-test', { isActive: false }, user);
  assert.equal(unchanged.tournamentBroadcastBoxId, BOX_ID);

  const cleared = service.updateStationConfig('box-test', clearUpdate, user);
  assert.equal('tournamentBroadcastBoxId' in cleared, false);
  assert.equal('tournamentBroadcastBoxId' in (persisted.at(-1) ?? {}), false);

  const mongoCalls: Array<{ filter: unknown; update: unknown; options: unknown }> = [];
  let writeMatches = true;
  let observedPair: MessengerStationConfig['tournamentBroadcastTargets'];
  const persistence = new MessengerPersistenceService();
  (persistence as unknown as { db: unknown }).db = {
    collection(name: string) {
      assert.equal(name, 'messenger_station_configs');
      return {
        async updateOne(filter: unknown, update: unknown, options: unknown) {
          mongoCalls.push({ filter, update, options });
          return { acknowledged: true, matchedCount: Number(writeMatches), upsertedCount: 0 };
        },
        async findOne() {
          return { updatedAt: new Date().toISOString(), tournamentBroadcastTargets: observedPair };
        }
      };
    }
  };
  persistence.persistStation(created);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  assert.deepEqual(mongoCalls.at(-1)?.update, { $set: created });

  persistence.persistStation(cleared);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  assert.deepEqual(mongoCalls.at(-1)?.update, {
    $set: cleared,
    $unset: { tournamentBroadcastBoxId: '' }
  });

  const targets = { right_arena: BOX_ID, left_arena: SECOND_BOX_ID };
  const pairDto = await validateDto(UpdateStationBroadcastTargetsDto, {
    tournamentBroadcastTargets: targets
  });
  for (const body of [
    {},
    { tournamentBroadcastTargets: [BOX_ID, SECOND_BOX_ID] },
    { tournamentBroadcastTargets: { right_arena: BOX_ID } },
    { tournamentBroadcastTargets: { ...targets, default: BOX_ID } },
    { tournamentBroadcastTargets: { ...targets, left_arena: 'invalid' } }
  ]) {
    await assert.rejects(validateDto(UpdateStationBroadcastTargetsDto, body));
  }
  const clearPair = await validateDto(UpdateStationBroadcastTargetsDto, {
    tournamentBroadcastTargets: null
  });
  const pairService = new MessengerService({} as never, { listRules: () => [] } as never, persistence);
  const readPiter = (reader = user) =>
    pairService.listStationConfigs(reader).find((station) => station.stationId === 'Piter')!;
  await assert.rejects(pairService.updateStationBroadcastTargets('Piter', targets, createSupportUser()), {
    status: 403
  });
  await assert.rejects(pairService.updateStationBroadcastTargets('Terehovo', targets, user), {
    status: 400
  });
  await assert.rejects(pairService.updateStationBroadcastTargets(
    'Piter',
    { right_arena: BOX_ID.toUpperCase(), left_arena: BOX_ID },
    user
  ), { status: 400 });
  const savedPair = await pairService.updateStationBroadcastTargets(
    'Piter', pairDto.tournamentBroadcastTargets, createManagerUser()
  );
  assert.deepEqual(savedPair.tournamentBroadcastTargets, targets);
  assert.deepEqual(readPiter().tournamentBroadcastTargets, targets);
  assert.equal('tournamentBroadcastTargets' in readPiter(createSupportUser()), false);
  const pairWrite = mongoCalls.at(-1)!;
  assert.deepEqual(pairWrite.filter, { stationId: 'Piter', tournamentBroadcastTargets: { $exists: false } });
  assert.deepEqual((pairWrite.update as { $set: unknown }).$set, { tournamentBroadcastTargets: targets });

  pairService.updateStationConfig('Piter', { isActive: false }, user);
  const toggleWrite = mongoCalls.at(-1)!.update as { $set: Record<string, unknown> };
  assert.equal(toggleWrite.$set.isActive, false);
  assert.equal('tournamentBroadcastTargets' in toggleWrite.$set, false);
  assert.deepEqual(readPiter().tournamentBroadcastTargets, targets);

  const persistPair = persistence.persistStationBroadcastTargets.bind(persistence);
  persistence.persistStationBroadcastTargets = async () => { throw new Error('test storage failure'); };
  await assert.rejects(
    pairService.updateStationBroadcastTargets('Piter', clearPair.tournamentBroadcastTargets, user),
    /test storage failure/
  );
  assert.deepEqual(readPiter().tournamentBroadcastTargets, targets);
  persistence.persistStationBroadcastTargets = persistPair;

  writeMatches = false;
  observedPair = { right_arena: SECOND_BOX_ID, left_arena: BOX_ID };
  await assert.rejects(
    pairService.updateStationBroadcastTargets('Piter', clearPair.tournamentBroadcastTargets, user),
    { status: 409 }
  );
  assert.deepEqual(readPiter().tournamentBroadcastTargets, observedPair);
  writeMatches = true;
  await pairService.updateStationBroadcastTargets('Piter', clearPair.tournamentBroadcastTargets, user);
  assert.deepEqual(mongoCalls.at(-1)?.filter, { stationId: 'Piter', tournamentBroadcastTargets: observedPair });
  assert.equal('tournamentBroadcastTargets' in readPiter(), false);
  assert.deepEqual((mongoCalls.at(-1)?.update as { $unset: unknown }).$unset, {
    tournamentBroadcastTargets: ''
  });

  const adminUiSource = readFileSync(
    resolve(process.cwd(), 'client-sdk/phab-admin-panel.js'),
    'utf8'
  );
  assert.match(adminUiSource, /ID приставки трансляции/);
  assert.match(adminUiSource, /station\.tournamentBroadcastBoxId \|\| 'не привязана'/);
  assert.match(adminUiSource, /UUID приставки экрана 1/);
  assert.match(adminUiSource, /UUID приставки экрана 2/);
  assert.match(
    adminUiSource,
    /tournamentBroadcastBoxId: tournamentBroadcastBoxId \|\| null/
  );

  console.log('Messenger station broadcast settings test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
