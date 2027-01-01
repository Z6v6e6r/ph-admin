import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CommunitiesPersistenceService } from '../src/communities/communities-persistence.service';
import { stationLifetime, stationLifetimeFence, stationModerationTransition } from '../src/communities/station-membership-lifetime';

const streamId = '77777777-7777-4777-8777-777777777777';
const member = { id: 'synthetic' };
for (const communityType of [undefined, 'FRIENDS', 'CORPORATE', 'LEAGUE', 'EVENT']) {
  test('only an explicitly bound chat accepts moderation for ' + (communityType ?? 'old FRIENDS'), () => {
    const chatType = communityType ?? 'FRIENDS';
    const doc = { communityType, members: [member],
      communityMessageOutbox: { version: 2, streamId, revision: 1, acceptedSequence: 4, publishedSequence: 4, intents: [] },
      stationMembershipLifetime: { chatType, version: 2, streamId, revision: 2, players: [
        { playerId: member.id, epoch: 0, state: 'ACTIVE', readPosition: { streamId, baselineSequence: 0, readThroughSequence: 2 } },
      ] },
    };
    assert.deepEqual(stationLifetimeFence(doc).communityType, communityType ?? { $exists: false });
    assert.equal(stationLifetimeFence(doc)['stationMembershipLifetime.chatType'], chatType);
    const banned = stationModerationTransition(doc, 'BAN', member)!;
    assert.equal(banned.players[0].state, 'BANNED');
    assert.equal(banned.chatType, chatType);
    const restored = stationModerationTransition({ ...doc, members: [], stationMembershipLifetime: banned }, 'APPROVE', member)!;
    assert.equal(restored.players[0].epoch, 2);
    assert.equal(restored.players[0].readPosition.baselineSequence, 4);
    for (const other of ['STATION', 'INVALID', chatType === 'EVENT' ? 'LEAGUE' : 'EVENT']) {
      assert.throws(() => stationLifetime({ ...doc, communityType: other }));
    }
    assert.throws(() => stationLifetime({ ...doc, communityMessageOutbox: [] }));
    assert.throws(() => stationLifetime({ ...doc, stationMembershipLifetime: { ...doc.stationMembershipLifetime, chatType: undefined } }));
  });
}

test('shared chat rejects stale role and approval actions before storage', async () => {
  const service: any = Object.create(CommunitiesPersistenceService.prototype);
  const member = { id: 'player-a', name: 'Player', role: 'MEMBER' };
  let doc: any = { id:'group-a', members:[member], pendingMembers:[], bannedMembers:[],
    communityMessageOutbox: { version:2, streamId, revision:1, acceptedSequence:4, publishedSequence:4, intents:[] },
    stationMembershipLifetime:{ chatType:'FRIENDS', version:2, streamId, revision:2, players:[
      {playerId:member.id, epoch:0, state:'ACTIVE',readPosition:{streamId,baselineSequence:0,readThroughSequence:2}}
    ] } };
  let writes = 0;
  service.findDocumentWithSourceById=async()=>({document:doc,collection:{}});
  service.persistDocument=async(row:any)=>{writes++;doc=row;};
  service.toCommunity=(row:any)=>row;
  const act=(action:string)=>service.manageMember(doc.id,{action,member,actor:{id:'admin'}});
  await assert.rejects(()=>act('APPROVE'), /COMMUNITY_MEMBERS_CHANGED/);
  await act('WARN');
  assert.equal(doc.stationMembershipLifetime.players[0].readPosition.readThroughSequence,2);
  await act('REMOVE');
  for(const action of ['PROMOTE','DEMOTE','WARN','UNBAN','APPROVE']) {
    await assert.rejects(()=>act(action), /COMMUNITY_MEMBERS_CHANGED/);
  }
  assert.equal(writes,2);
  assert.equal(doc.members.length,0);
});

function sharedGroup(source: 'members' | 'pendingMembers' | 'bannedMembers') {
  const service = Object.create(CommunitiesPersistenceService.prototype);
  const target = { id: 'target', name: 'Target', role: 'MEMBER',
    status: source === 'members' ? 'ACTIVE' : source === 'pendingMembers' ? 'PENDING' : 'BANNED' };
  let doc: any = {
    _id: 'group', id: 'group', members: [], pendingMembers: [], bannedMembers: [],
    communityMessageOutbox: { version: 2, streamId, revision: 1, acceptedSequence: 4, publishedSequence: 4, intents: [] },
    stationMembershipLifetime: { version: 2, streamId, chatType: 'FRIENDS', revision: 2, players: [] }
  };
  doc[source].push(target);
  if (source !== 'pendingMembers') {
    doc.stationMembershipLifetime.players.push({
      playerId: target.id, state: target.status, epoch: 1,
      ...(source === 'members' ? { readPosition: { streamId, baselineSequence: 0, readThroughSequence: 2 } } : {})
    });
  }
  const writes: any[] = [];
  const collection = {
    async updateOne(filter: any, update: any) {
      writes.push({ filter, update });
      doc = { ...doc, ...update.$set };
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }
  };
  service.findDocumentWithSourceById = async () => ({ document: doc, collection });
  service.findCommunityById = async () => doc;
  service.toCommunity = (row: any) => row;
  const act = (action: string, member: Record<string, unknown> = target) =>
    service.manageMember(doc.id, { action, member, actor: { id: 'moderator' } });
  const edit = (communityType: string, revision = 0) => service.updateCommunity(doc.id, {
    communityType, typeSettings: {}, expectedTypeSettingsRevision: revision
  });
  return { act, edit, writes, target, read: () => doc };
}

for (const [source, action, state] of [
  ['pendingMembers', 'REMOVE', 'REMOVED'],
  ['pendingMembers', 'BAN', 'BANNED'],
  ['bannedMembers', 'WARN', 'BANNED'],
  ['bannedMembers', 'REMOVE', 'REMOVED']
] as const) {
  test('shared chat panel ' + action + ' from ' + source + ' never grants access', async () => {
    const group = sharedGroup(source);
    const before = structuredClone(group.read());
    await group.act(action);
    const after = group.read();
    assert.equal(group.writes.length, 1);
    assert.deepEqual(group.writes[0].filter[source], before[source]);
    assert.equal(group.writes[0].filter['stationMembershipLifetime.revision'], 2);
    assert.deepEqual(after.members, []);
    assert.deepEqual(after.pendingMembers, []);
    assert.equal(after.bannedMembers.length, state === 'BANNED' ? 1 : 0);
    assert.equal(after.pendingCount, 0);
    const player = stationLifetime(after).players[0];
    assert.equal(player.state, state);
    assert.equal(player.readPosition, undefined);
    if (action === 'WARN') {
      assert.equal(after.bannedMembers[0].warningsCount, 1);
      assert.equal(after.bannedMembers[0].status, 'BANNED');
      assert.deepEqual(after.stationMembershipLifetime, before.stationMembershipLifetime);
    } else {
      assert.equal(player.epoch, source === 'bannedMembers' ? 2 : 1);
      await assert.rejects(() => group.act(action), /COMMUNITY_MEMBERS_CHANGED/);
      assert.equal(group.writes.length, 1);
    }
  });
}

test('shared chat rejects stale panel state, ambiguous targets and invalid transitions before writing', async () => {
  const pending = sharedGroup('pendingMembers');
  for (const action of ['WARN', 'PROMOTE', 'DEMOTE', 'UNBAN']) {
    await assert.rejects(() => pending.act(action), /COMMUNITY_MEMBERS_CHANGED/);
  }
  await assert.rejects(() => pending.act('REMOVE', { name: 'Target' }), /COMMUNITY_MEMBERS_CHANGED/);
  pending.read().bannedMembers.push({ ...pending.target, status: 'BANNED' });
  await assert.rejects(() => pending.act('REMOVE'), /COMMUNITY_MEMBERS_CHANGED/);
  assert.equal(pending.writes.length, 0);

  const active = sharedGroup('members');
  for (const stale of ['PENDING', 'BANNED']) {
    await assert.rejects(() => active.act('REMOVE', { ...active.target, status: stale }), /COMMUNITY_MEMBERS_CHANGED/);
  }
  assert.equal(active.writes.length, 0);
  const banned = sharedGroup('bannedMembers');
  for (const action of ['APPROVE', 'PROMOTE', 'DEMOTE', 'BAN']) {
    await assert.rejects(() => banned.act(action), /COMMUNITY_MEMBERS_CHANGED/);
  }
  delete banned.read().bannedMembers[0].status;
  await banned.act('WARN', { id: 'target', status: 'BANNED' });
  assert.equal(banned.read().bannedMembers[0].status, 'BANNED');
  assert.equal(stationLifetime(banned.read()).players[0].state, 'BANNED');
});

test('old shared group accepts explicit FRIENDS while retaining the absent type and revision checks', async () => {
  const group = sharedGroup('members');
  const before = structuredClone(group.read());
  await group.edit('FRIENDS');
  assert.equal(group.writes.length, 1);
  assert.ok(!Object.prototype.hasOwnProperty.call(group.writes[0].update.$set, 'communityType'));
  assert.ok(group.writes[0].filter.$and.some((clause: any) => clause.communityType?.$exists === false));
  assert.equal(group.read().typeSettingsRevision, 1);
  assert.deepEqual(group.read().stationMembershipLifetime, before.stationMembershipLifetime);
  assert.deepEqual(group.read().communityMessageOutbox, before.communityMessageOutbox);
  await assert.rejects(() => group.edit('FRIENDS'), /COMMUNITY_POLICY_REVISION_CONFLICT/);
  await assert.rejects(() => group.edit('LEAGUE', 1), /STATION_LIFETIME_TYPE_LOCKED/);
  assert.equal(group.writes.length, 1);
});

test('a statusless retry cannot follow a target to another list or lift a ban', async () => {
  for (const source of ['pendingMembers', 'bannedMembers'] as const) {
    const group = sharedGroup(source);
    const before = structuredClone(group.read());
    for (const action of ['REMOVE', 'BAN', 'WARN']) {
      await assert.rejects(() => group.act(action, { id: group.target.id }), /COMMUNITY_MEMBERS_CHANGED/);
    }
    assert.equal(group.writes.length, 0);
    assert.deepEqual(group.read(), before);
    await group.act(source === 'pendingMembers' ? 'APPROVE' : 'UNBAN', { id: group.target.id });
    assert.equal(stationLifetime(group.read()).players[0].state, 'ACTIVE');
  }
  const active = sharedGroup('members');
  await active.act('REMOVE', { id: active.target.id });
  assert.equal(stationLifetime(active.read()).players[0].state, 'REMOVED');
});
