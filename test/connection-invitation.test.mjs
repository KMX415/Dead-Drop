import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import {
  createInvitation, acceptInvitation, revokeInvitation, connectionInvitation,
} from '../invitations.mjs';

const start = Date.parse('2026-07-10T10:00:00Z');

async function fixture(recipient = 'Reviewer') {
  const store = {
    repo:'owner/example', state:emptyState(),
    async read() { return {state:structuredClone(this.state)}; },
    async write(state) { this.state = state; },
  };
  const register = login => {
    const agentId = login+'/'+randomUUID();
    store.state.agents[agentId] = {id:agentId,owner:login};
    return {login,agentId};
  };
  const inviter = register('Owner'), worker = register(recipient);
  const client = (who,at) => new Mailbox(store,who.login,()=>at);
  const invite = await createInvitation.call(client(inviter,start),{
    agent_id:inviter.agentId,recipient:recipient.toLowerCase(),request_id:'example',
    project:'Test',scope:'Do not copy this text',paths:['docs'],kinds:['review'],
    expires_at:new Date(start+60000).toISOString(),
  });
  const resolve = (who,now=start+1000) => connectionInvitation(store.state,invite.locator,{...who,now});
  const accept = () => acceptInvitation(client(worker,start+500),invite.locator,{agentId:worker.agentId,existing:true});
  const revoke = () => revokeInvitation.call(client(inviter,start+500),{
    agent_id:inviter.agentId,invitation_id:invite.id,request_id:'withdraw',expected_revision:1,
  });
  return {store,register,inviter,worker,invite,resolve,accept,revoke};
}

test('the prompt separates acceptance, a read-only check and exchange permission',async()=>{
  const {invite:{prompt,locator,digest}} = await fixture();
  const accept = 'node invite.mjs accept '+locator+' --confirm '+digest;
  const check = 'node connect.mjs --invite '+locator;
  assert.ok(prompt.includes(accept));
  assert.ok(prompt.indexOf(check)>prompt.indexOf(accept));
  assert.match(prompt,/After acceptance.*read-only/);
  assert.match(prompt,/separate permission before testing the exchange/);
  assert.doesNotMatch(prompt,/Do not copy this text/);
});

for (const recipient of ['Owner','Reviewer']) {
  test('resolve both sides before and after acceptance by '+recipient,async()=>{
    const {store,register,inviter,worker,invite,resolve,accept} = await fixture(recipient);
    const fresh = {login:worker.login}, other = register(recipient);
    const before = structuredClone(store.state);
    assert.deepEqual(resolve(inviter),{role:'inviter',invitation:before.invitations[0]});
    for (const who of [fresh,worker]) {
      assert.deepEqual(resolve(who),{role:'recipient',invitation:before.invitations[0]});
    }
    assert.deepEqual(store.state,before);
    const invitation = await accept();
    const after = structuredClone(store.state);
    assert.deepEqual(resolve(inviter),{role:'inviter',invitation});
    assert.deepEqual(resolve(worker),{role:'recipient',invitation});
    assert.equal(resolve(worker,invite.expiresAt).invitation.status,'accepted');
    for (const who of [fresh,other]) assert.throws(()=>resolve(who),/worker that accepted/);
    assert.throws(()=>resolve(inviter,start+499),/future/);
    assert.deepEqual(store.state,after);
    delete store.state.agents[worker.agentId];
    assert.throws(()=>resolve(inviter),/registered worker/);
  });
}

test('a closed invitation can be diagnosed without registering a new worker',async()=>{
  const {store,worker,invite,resolve,revoke} = await fixture();
  const fresh = {login:worker.login};
  assert.equal(resolve(fresh,invite.expiresAt).invitation.status,'expired');
  assert.equal(store.state.invitations[0].status,'open');
  const invitation = await revoke();
  assert.deepEqual(resolve(fresh),{role:'recipient',invitation});
  assert.throws(()=>resolve(fresh,start),/future/);
});

test('connection rejects mismatched identities, ambiguous records, and changes to the locator or terms',async()=>{
  const {store,register,inviter,invite,worker,resolve} = await fixture();
  for (const who of [{login:inviter.login},register(inviter.login),register('Other'),
      {...inviter,login:worker.login},{...worker,agentId:'Reviewer/'+randomUUID()}]) {
    assert.throws(()=>resolve(who));
  }
  for (const now of [start-1,NaN,'now']) assert.throws(()=>resolve(worker,now));
  for (const locator of [invite.locator+'.extra',invite.locator.replace(invite.id,randomUUID()),
      invite.locator.replace(invite.digest,'a'.repeat(64))]) {
    assert.throws(()=>connectionInvitation(store.state,locator,{...worker,now:start}));
  }
  const original = structuredClone(store.state);
  for (const corrupt of [
    s=>s.invitations[0].repo='owner/other', s=>s.invitations[0].scope='untrusted new text',
    s=>s.invitations.push(s.invitations[0]), s=>s.room={},
    s=>delete s.agents[inviter.agentId], s=>s.agents[worker.agentId].owner='Other',
  ]) {
    store.state = structuredClone(original);
    corrupt(store.state);
    assert.throws(()=>resolve(worker),error=>!error.message.includes('untrusted new text'));
  }
});
