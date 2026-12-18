import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {emptyState} from '../github.mjs';
import {Mailbox} from '../mailbox.mjs';
import {call} from '../tools.mjs';
import {acceptInvitation} from '../invitations.mjs';
import {connectionExchange} from '../connection-exchange.mjs';

async function fixture(sameOwner=false) {
  let time=Date.parse('2026-03-04T11:00:00Z');
  const store={
    repo:'example/private',state:emptyState(),
    async read() {return {state:structuredClone(this.state)};},
    async write(state) {this.state=structuredClone(state);},
  };
  const inviter=new Mailbox(store,'Alice',()=>time++);
  const recipient=new Mailbox(store,sameOwner?'Alice':'Bob',()=>time++);
  const {id}=await inviter.join({label:'Sender',task:'Test'});
  const issued=await inviter.createInvitation({agent_id:id,recipient:recipient.login.toLowerCase(),project:'Example',
    scope:'Review docs',paths:['docs'],kinds:['review'],expires_at:new Date(time+60000).toISOString(),request_id:'invite'});
  const invite=await acceptInvitation(recipient,issued.locator,{
    agentId:recipient.login+'/'+randomUUID(),label:'Reviewer',existing:false,
  });
  const check=role=>connectionExchange(store.state.messages,invite,role);
  const run=(role,{tool,input})=>call(role==='inviter'?inviter:recipient,tool,
    {agent_id:role==='inviter'?id:invite.acceptedBy,...input});
  return {invite,check,run,store};
}

for (const sameOwner of [false,true]) {
  test('drafts a replay-safe exchange for '+(sameOwner?'two workers on one account':'two separate accounts'),async()=>{
    const {check,run,invite,store}=await fixture(sameOwner);
    assert.equal(check('recipient').status,'needs_question');
    assert.deepEqual(check('recipient').actions,[]);
    const first=check('inviter');
    assert.equal(first.status,'needs_question');
    const [question]=first.actions;
    assert.equal(question.input.request_id,'connection-question-'+invite.id);
    assert.equal(question.input.to,invite.acceptedBy);
    assert.deepEqual(check('inviter'),first);
    const q=await run('inviter',question);
    assert.deepEqual(await run('inviter',question),q);
    assert.equal(check('inviter').status,'waiting_for_answer');
    assert.deepEqual(check('inviter').actions,[]);
    const second=check('recipient');
    assert.equal(second.status,'waiting_for_answer');
    assert.equal(second.actions.length,1);
    const [answer]=second.actions;
    assert.equal(answer.input.request_id,'wake-reply-'+q.id);
    assert.equal(answer.input.to,invite.inviterId);
    assert.equal(answer.input.reply_to,q.id);
    const a=await run('recipient',answer);
    assert.deepEqual(await run('recipient',answer),a);
    const order=sameOwner?['inviter','recipient']:['recipient','inviter'];
    for (const role of order) {
      const {status,actions}=check(role);
      assert.equal(status,'waiting_for_receipts');
      assert.deepEqual(actions,[{tool:'acknowledge_message',input:{message_id:role==='inviter'?a.id:q.id}}]);
      await run(role,actions[0]);
      await run(role,actions[0]);
      assert.deepEqual(check(role).actions,[]);
    }
    assert.equal(store.state.messages.length,2);
    for (const role of order) assert.equal(check(role).status,'verified');
    const other=connectionExchange(store.state.messages,{...invite,id:randomUUID()},'inviter');
    assert.equal(other.status,'needs_question');
    assert.notEqual(other.actions[0].input.request_id,question.input.request_id);
  });
}

test('incidental traffic never verifies a connection or leaks message bodies',async()=>{
  const {check,run,invite,store}=await fixture();
  const {id}=await run('inviter',{tool:'send_message',input:{
    kind:'question',to:invite.acceptedBy,body:'PRIVATE QUESTION',request_id:'unrelated',
  }});
  const a=await run('recipient',{tool:'send_message',input:{
    kind:'answer',to:invite.inviterId,body:'PRIVATE ANSWER',reply_to:id,request_id:'unrelated-reply',
  }});
  await run('recipient',{tool:'acknowledge_message',input:{message_id:id}});
  await run('inviter',{tool:'acknowledge_message',input:{message_id:a.id}});
  const before=structuredClone(store.state);
  for (const role of ['inviter','recipient']) {
    assert.equal(check(role).status,'needs_question');
    assert.doesNotMatch(JSON.stringify(check(role)),/PRIVATE/);
  }
  assert.deepEqual(store.state,before);
});

for (const nativeFirst of [true,false]) {
  test('competing connection answers are deduplicated when '+(nativeFirst?'a wake':'a draft')+' wins',async()=>{
    const {check,run,invite,store}=await fixture();
    const question=await run('inviter',check('inviter').actions[0]);
    const draft=check('recipient').actions[0];
    const wake={tool:'send_message',input:{kind:'answer',to:invite.inviterId,
      body:'PRIVATE PROVIDER OUTPUT',reply_to:question.id,request_id:'wake-reply-'+question.id}};
    const [first,stale]=nativeFirst?[wake,draft]:[draft,wake];
    await run('recipient',first);
    await assert.rejects(run('recipient',stale),/request_id already used/);
    assert.equal(store.state.messages.length,2);
    assert.equal(check('recipient').status,'waiting_for_receipts');
    for (const role of ['inviter','recipient']) await run(role,check(role).actions[0]);
    assert.equal(check('inviter').status,'verified');
    assert.doesNotMatch(JSON.stringify(check('recipient')),/PRIVATE PROVIDER OUTPUT/);
  });
}

test('recognizes native and independently keyed answers without drafting a second reply',async()=>{
  for (const native of [true,false]) {
    const {check,run,invite}=await fixture();
    const {id}=await run('inviter',check('inviter').actions[0]);
    const a=await run('recipient',{tool:'send_message',input:{kind:'answer',to:invite.inviterId,
      body:'Dead Drop connection check received. PRIVATE CONTENT',reply_to:id,request_id:native?'wake-reply-'+id:'agent-receipt'}});
    for (const role of ['recipient','inviter']) {
      const report=check(role);
      assert.equal(report.status,'waiting_for_receipts');
      assert.doesNotMatch(JSON.stringify(report),/PRIVATE/);
      assert.deepEqual(report.actions,[{tool:'acknowledge_message',input:{message_id:role==='recipient'?id:a.id}}]);
      await run(role,report.actions[0]);
    }
    assert.equal(check('inviter').status,'verified');
  }
});

async function complete() {
  const {check,run,store,invite}=await fixture();
  for (const role of ['inviter','recipient','recipient','inviter']) await run(role,check(role).actions[0]);
  return {invite,pair:store.state.messages};
}

function assertConflict(messages,invite) {
  for (const role of ['inviter','recipient']) {
    const result=connectionExchange(messages,invite,role);
    assert.equal(result.status,'conflict');
    assert.deepEqual(result.actions,[]);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  }
}

test('future-dated messages cannot prove delivery or trigger new drafts',async()=>{
  const {invite,pair:[q,a]}=await complete();
  const now=a.createdAt;
  for(const messages of [[{...q,createdAt:now+1}],[q,{...a,createdAt:now+1}]]) {
    const result=connectionExchange(messages,invite,'recipient',now);
    assert.equal(result.status,'conflict');
    assert.deepEqual(result.actions,[]);
  }
});

test('rejects conflicting retry keys, ambiguous identity and more than one direct reply',async()=>{
  const {invite,pair:[q,a]}=await complete();
  const extra={...a,id:randomUUID(),sequence:3,requestId:'other-reply'};
  for (const messages of [
    [a], [a,q], [q,a,extra], [q,a,{...extra,replyTo:null,requestId:a.requestId}],
    [q,a,{...extra,replyTo:null,id:q.id}], [q,a,{...extra,replyTo:null,sequence:a.sequence}],
    [q,a,{...extra,replyTo:null,requestId:q.requestId}], [q,{...a,replyTo:null,requestId:'wake-reply-'+q.id}],
    [q,{...a,body:'Dead Drop connection check received. '+randomUUID()}], [q,{...a,requestId:'wake-reply-'+randomUUID()}],
    [q,a,null], {}, null,
  ]) assertConflict(messages,invite);
});

test('rejects malformed, stale, misaddressed and tampered exchange evidence',async()=>{
  const {invite,pair:[q,a]}=await complete();
  for (const m of [q,a]) {
    for (const changes of [
      {to:'team'}, {to:m.to.split('/')[0]}, {to:m.to.split('/')[0]+'/'+randomUUID()},
      {from:m.owner+'/'+randomUUID()}, {owner:'other'}, {kind:'update'}, {depth:3},
      {id:'PRIVATE'}, {sequence:0}, {sequence:1.5}, {createdAt:invite.acceptedAt-1},
      {createdAt:null}, {body:m===q?'PRIVATE':'   '}, {body:''}, {replyTo:randomUUID()},
      {acknowledgedBy:[m.from]}, {acknowledgedBy:[m.to,m.to]}, {acknowledgedBy:'PRIVATE'},
    ]) {
      const changed={...m,...changes};
      assertConflict(m===q?[changed,a]:[q,changed],invite);
    }
  }
  assertConflict([q,{...a,createdAt:q.createdAt-1}],invite);
  assertConflict([q,{...a,requestId:''}],invite);
  assertConflict([q,{...a,id:q.id}],invite);
  assertConflict([q,{...a,sequence:q.sequence}],invite);
});

test('invalid roles or missing accepted identities never produce a draft',async()=>{
  const {invite}=await fixture();
  for (const changes of [{status:'open'},{id:''},{acceptedBy:invite.inviterId},{acceptedBy:'team'},{acceptedAt:null}]) {
    assertConflict([],{...invite,...changes});
  }
  assert.deepEqual(connectionExchange([],invite,'stranger').actions,[]);
});
