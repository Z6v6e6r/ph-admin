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
