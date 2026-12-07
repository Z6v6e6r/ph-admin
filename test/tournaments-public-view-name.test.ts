import * as assert from 'node:assert/strict';
import { TournamentsPersistenceService } from '../src/tournaments/tournaments-persistence.service';
import { TournamentsService } from '../src/tournaments/tournaments.service';
import { CustomTournament, TournamentStatus } from '../src/tournaments/tournaments.types';

function createCustomTournament(): CustomTournament {
  return {
    id: 'custom-public-1',
    source: 'CUSTOM',
    slug: 'public-title-test',
    publicUrl: '/api/tournaments/public/public-title-test',
    name: 'Служебное имя турнира',
    status: TournamentStatus.REGISTRATION,
    tournamentType: 'Американо',
    accessLevels: ['D', 'D+'],
    gender: 'MIXED',
    maxPlayers: 12,
    participants: [],
    participantsCount: 0,
    paidParticipantsCount: 0,
    waitlist: [],
    waitlistCount: 0,
    allowedManagerPhones: [],
    studioName: 'TestMiniApp',
    trainerName: 'Тренер Сергеев',
    startsAt: '2026-05-18T12:00:00.000Z',
    mechanics: {
      enabled: true,
      config: {
        mode: 'short_americano',
        rounds: null,
        courts: null,
        useRatings: true,
        firstRoundSeeding: 'auto',
        roundExactThreshold: 12,
        balanceOutlierThreshold: 1.1,
        balanceOutlierWeight: 120,
        strictPartnerUniqueness: 'high',
        strictBalance: 'medium',
        avoidRepeatOpponents: true,
        avoidRepeatPartners: true,
        distributeByesEvenly: true,
        historyDepth: 0,
        localSearchIterations: 6,
        pairingExactThreshold: 16,
        matchExactThreshold: 12,
        weights: {
          partnerRepeat: 1000,
          partnerImmediateRepeat: 1200,
          opponentRepeat: 150,
          opponentRecentRepeat: 250,
          balance: 100,
          unevenBye: 300,
          consecutiveBye: 700,
          pairInternalImbalance: 30
        }
      }
    },
    changeLog: [],
    skin: {
      title: 'Публичное имя из скина',
      subtitle: 'Битва ракеток'
    }
  };
}

function createService(customTournament: CustomTournament): TournamentsService {
  return new TournamentsService(
    { listTournaments: async () => [] } as never,
    { listTournaments: async () => [] } as never,
    { getTournamentResults: async () => { throw new Error('Not used in test'); } } as never,
    {
      isEnabled: () => true,
      findCustomTournamentBySlug: async (slug: string) =>
        slug === customTournament.slug ? customTournament : null,
      listCustomTournaments: async () => [customTournament]
    } as never,
    { generateSchedule: () => { throw new Error('Not used in test'); } } as never,
    { simulateRating: () => { throw new Error('Not used in test'); } } as never
  );
}

async function main(): Promise<void> {
  const customTournament = createCustomTournament();
  const service = createService(customTournament);

  const publicBySlug = await service.getPublicBySlug(customTournament.slug);
  assert.equal(
    publicBySlug.name,
    customTournament.skin.title,
    'public tournament view should expose skin title as public name'
  );

  const directory = await service.listPublicDirectory({ includePast: true });
  assert.equal(directory.count, 1);
  assert.equal(directory.items[0]?.name, customTournament.skin.title);
  assert.equal(directory.items[0]?.skin.title, customTournament.skin.title);

  const canceledTournament = {
    ...createCustomTournament(),
    id: 'custom-public-canceled',
    slug: 'public-title-canceled',
    publicUrl: '/api/tournaments/public/public-title-canceled',
    status: TournamentStatus.CANCELED
  };
  const canceledDirectory = await createService(canceledTournament).listPublicDirectory({
    includePast: true
  });
  assert.equal(canceledDirectory.count, 0);
  assert.equal(canceledDirectory.items.length, 0);

  const closedTournament = {
    ...createCustomTournament(),
    id: 'custom-public-closed',
    slug: 'public-title-closed',
    publicUrl: '/api/tournaments/public/public-title-closed',
    isPublic: false
  };
  const closedDirectory = await createService(closedTournament).listPublicDirectory({
    includePast: true
  });
  assert.equal(closedDirectory.count, 0);
  assert.equal(closedDirectory.items.length, 0);

  const cup = createCustomTournament();
  const exerciseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const clientId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const bookingId = 'synthetic-paid-booking';
  const phone = '12025550144';
  cup.sourceTournamentId = cup.exerciseId = exerciseId;
  cup.startsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  cup.endsAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  const otherPlayers = Array.from({ length: 11 }, (_, i) => ({
    id: `other-${i}`, name: `Player ${i + 1}`, vivaBookingId: `other-booking-${i}`
  }));
  const source = { id: exerciseId, exerciseId, source: 'VIVA', name: cup.name, status: cup.status, participantsCount: 11 };
  const paidSourceRow = { id: clientId, vivaBookingId: bookingId, name: 'Paid Player' };
  const rosterRead = createService(cup) as any;
  const repository = new TournamentsPersistenceService();
  const normalizeStoredTournament = () => (repository as any).toCustomTournament(structuredClone(cup));
  rosterRead.tournamentsPersistence.findCustomTournamentBySlug = async () => normalizeStoredTournament();
  rosterRead.tournamentsPersistence.listCustomTournaments = async () => [normalizeStoredTournament()];
  rosterRead.tournamentsPersistence.readVivaMechanicsRoster = async () => null;
  rosterRead.vivaTournamentsService.findTournamentById = async () => ({ ...source,
    participantsCount: 12, participants: [...otherPlayers, paidSourceRow] });
  rosterRead.playerRatingsService = { resolveCanonicalLevelByIdentity: async (identity: unknown) => {
    assert.deepEqual(identity, { clientId, phone });
    return { name: 'Paid Player', levelLabel: '3.02', ratingNumeric: 3.02 };
  } };
  let rosterAvailable = true;
  let roster = [...otherPlayers, paidSourceRow];
  let rosterReads = 0;
  rosterRead.vivaAdminService = {
    readMechanicsParticipants: async (ref: string) => {
      assert.equal(ref, exerciseId);
      rosterReads++;
      if (!rosterAvailable) throw new Error('Synthetic roster outage');
      return roster;
    },
    lookupClientCabinetByPhone: async () => null
  };
  let resolveOldRead!: (value: unknown[]) => void;
  let oldReadStarted!: () => void;
  const oldReadEntered = new Promise<void>(resolve => { oldReadStarted = resolve; });
  let first = true;
  rosterRead.listSourceTournaments = async (options: { readModelOnly: boolean }) => {
    assert.equal(options.readModelOnly, true);
    if (!first) return [source];
    first = false;
    return new Promise(resolve => { resolveOldRead = resolve; oldReadStarted(); });
  };
  const before = rosterRead.listPublicDirectory({ includePast: true });
  await oldReadEntered;
  cup.participants = [{ id: 'owner:original', name: 'Player', phone, vivaBookingId: bookingId,
    status: 'REGISTERED', paymentStatus: 'PAID', registeredAt: new Date().toISOString() }];
  cup.details = { booking: { pendingJoinPayments: [{ transactionId: 'original', state: 'OWNER_COMPLETED', clientId, exerciseId,
    phone, providerBookingId: bookingId, ownerCommand: { kind: 'SUBSCRIPTION' }, ownerReceipt: { kind: 'COPAY', bookingId } }] } };
  assert.equal(normalizeStoredTournament().participants[0].vivaBookingId, undefined,
    'the Mongo reader omits internal booking IDs before building either public view');
  rosterRead.invalidatePublicDirectoryCache();
  const after = await rosterRead.listPublicDirectory({ includePast: true });
  assert.equal(after.items[0].participantsCount, 12);
  assert.equal(after.items[0].participants.length, 12);
  assert.deepEqual(after.items[0].participants.filter((p: any) => p.name === 'Paid Player').map((p: any) => [p.paymentStatus, p.levelLabel]),
    [['PAID', '3.02']]);
  assert.equal(rosterReads, 1);
  assert.ok(!JSON.stringify(after).includes(bookingId));
  assert.ok(!JSON.stringify(after).includes(phone));
  resolveOldRead([source]);
  assert.equal((await before).items[0].participantsCount, 11);
  assert.deepEqual(await rosterRead.listPublicDirectory({ includePast: true }), after,
    'the earlier request cannot repopulate the invalidated cache');
  const detail = await rosterRead.getPublicBySlug(cup.slug);
  assert.deepEqual(detail.participants.filter((p: any) => p.name === 'Paid Player').map((p: any) => p.levelLabel), ['3.02']);

  rosterRead.vivaTournamentsService.findTournamentById = async () => ({ ...source });
  const detailWithCountOnly = await rosterRead.getPublicBySlug(cup.slug);
  assert.deepEqual(detailWithCountOnly.participants.filter((p: any) => p.name === 'Paid Player').map((p: any) => p.levelLabel), ['3.02']);
  assert.equal(detailWithCountOnly.participantsCount, 12);
  assert.equal(rosterReads, 1);
  roster = [];
  rosterRead.vivaMechanicsRosterCache.clear();
  const detailWithAuthoritativeEmptyRoster = await rosterRead.getPublicBySlug(cup.slug);
  assert.equal(detailWithAuthoritativeEmptyRoster.participants.length, 0, 'a successful empty exact roster supersedes a local paid row');
  assert.equal(detailWithAuthoritativeEmptyRoster.participantsCount, 0);

  rosterAvailable = false;
  rosterRead.vivaMechanicsRosterCache.clear();
  rosterRead.invalidatePublicDirectoryCache();
  const degraded = await rosterRead.listPublicDirectory({ includePast: true });
  assert.equal(degraded.items[0].participantsCount, 11, 'a count-only snapshot cannot establish whether the booking was already counted');
  assert.deepEqual(degraded.items[0].participants.map((p: any) => [p.name, p.levelLabel]), [['Paid Player', '3.02']]);

  const operations = (cup.details!.booking as any).pendingJoinPayments;
  operations[0].exerciseId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  rosterRead.invalidatePublicDirectoryCache();
  const remapped = await rosterRead.listPublicDirectory({ includePast: true });
  assert.equal(remapped.items[0].participants.length, 0);
  assert.equal(rosterReads, 3, 'a receipt from another exercise does not open the admin roster read');

  operations[0].exerciseId = exerciseId;
  operations[0].state = 'OWNER_CANCELLED';
  const second = otherPlayers[1];
  const secondPhone = '12025550145';
  cup.participants = [{ ...second, id: 'owner:another', phone: secondPhone, levelLabel: '3.1',
    status: 'REGISTERED', paymentStatus: 'PAID' }];
  operations.push({ ...operations[0], transactionId: 'another', state: 'OWNER_COMPLETED', clientId: second.id, phone: secondPhone,
    providerBookingId: second.vivaBookingId, ownerReceipt: { kind: 'COPAY', bookingId: second.vivaBookingId } });
  rosterRead.vivaMechanicsRosterCache.set(exerciseId, { exerciseId, fetchedAt: new Date().toISOString(), participants: [
    { ...otherPlayers[0], id: clientId, name: 'Independent Replacement' }, ...otherPlayers.slice(1), paidSourceRow
  ] });
  rosterRead.invalidatePublicDirectoryCache();
  const cancelled = await rosterRead.listPublicDirectory({ includePast: true });
  assert.equal(cancelled.items[0].participantsCount, 11);
  assert.equal(cancelled.items[0].participants.some((p: any) => p.name === 'Paid Player'), false);
  assert.equal(cancelled.items[0].participants.some((p: any) => p.name === 'Independent Replacement'), true);
  assert.equal(cancelled.items[0].participants.filter((p: any) => p.name === second.name).length, 1);
  assert.equal(rosterReads, 3, 'the cancelled booking is removed even from a cached roster while another paid row remains');

  const legacy = createCustomTournament();
  legacy.sourceTournamentId = legacy.exerciseId = exerciseId;
  const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const conflictId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const secondConflictId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const typedSource = { ...source, startsAt: legacy.startsAt, participantsCount: 6, participants: [
    { id: clientId, name: 'Verified participant', phone, vivaBookingId: 'active-replacement' },
    { id: clientId, name: 'Cancelled participant', vivaBookingId: bookingId },
    { id: otherId, name: 'Phone conflict', phone: '12025550122', vivaBookingId: 'other-booking' },
    { id: otherId, name: 'Summary-only participant' },
    { id: conflictId, name: 'Ambiguous booking A', vivaBookingId: 'conflicting-booking' },
    { id: secondConflictId, name: 'Ambiguous booking B', vivaBookingId: 'conflicting-booking' },
    { id: secondConflictId, name: 'Existing grade', vivaBookingId: 'existing-grade-booking', levelLabel: '2.5' }
  ] };
  legacy.details = { booking: { pendingJoinPayments: [{ ...operations[0] }] } };
  const legacyService = createService(legacy) as any;
  legacyService.vivaTournamentsService.findTournamentById = async () => typedSource;
  let batchReads = 0;
  let ratingsUnavailable = false;
  legacyService.playerRatingsService = { resolveCanonicalDisplayRatingsByClientIds: async (ids: Set<string>) => {
    batchReads++;
    assert.deepEqual(ids, new Set([clientId, otherId]));
    if (ratingsUnavailable) throw new Error('Synthetic CUP rating outage');
    return new Map([[clientId, { levelLabel: '3.03614', phoneNorm: phone }],
      [otherId, { levelLabel: '3.2', phoneNorm: '12025550133' }]]);
  } };
  const storedBefore = structuredClone(legacy);
  const sourceBefore = structuredClone(typedSource);
  const historical = await legacyService.getPublicBySlug(legacy.slug);
  assert.deepEqual(historical.participants.map((player: any) => [player.name, player.levelLabel]), [
    ['Verified participant', '3.03614'], ['Phone conflict', undefined], ['Summary-only participant', undefined],
    ['Ambiguous booking A', undefined], ['Ambiguous booking B', undefined], ['Existing grade', '2.5']
  ]);
  assert.equal(batchReads, 1);
  assert.deepEqual(legacy, storedBefore);
  assert.deepEqual(typedSource, sourceBefore);
  assert.ok(!JSON.stringify(historical).includes('active-replacement'));
  assert.ok(!JSON.stringify(historical).includes(phone));

  ratingsUnavailable = true;
  const fallback = await legacyService.getPublicBySlug(legacy.slug);
  assert.equal(fallback.participants[0].name, 'Verified participant');
  assert.equal(fallback.participants[0].levelLabel, undefined);
  assert.equal(batchReads, 2);

  legacyService.vivaTournamentsService.findTournamentById = async () => ({ ...typedSource, exerciseId: otherId });
  assert.equal((await legacyService.getPublicBySlug(legacy.slug)).participants[0].levelLabel, undefined);
  assert.equal(batchReads, 2, 'cross-exercise source rows do not open the rating lookup');

  console.log('Public tournament display name test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
