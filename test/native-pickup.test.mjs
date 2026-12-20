import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {readJSON,writeJSON} from '../listener-state.mjs';
import {failoverFixture} from './helpers/failover-fixture.mjs';

const journal = f => readJSON(join(f.primary.directory,'native-wake-state.json'));
const setup = async (t,options) => {
  const f = await failoverFixture(t,options);
  await f.configure();
  await f.ask();
  assert.equal(f.snapshot().messages[0].to,f.primary.id);
  return f;
};

async function rejectManualReply(f) {
  const {box,id:agent_id} = f.primary;
  const [q] = f.snapshot().messages;
  const revision = f.store.revision;
  await assert.rejects(box.acknowledge({agent_id,message_id:q.id}),/Reserved evidence/);
  await assert.rejects(box.send({agent_id,to:q.from,reply_to:q.id,kind:'answer',
    body:'Manual reply',request_id:'wake-reply-'+q.id,evidencePickupId:q.evidencePickup?.id}),/Reserved evidence/);
  await assert.rejects(box.send({agent_id,to:q.from,kind:'update',
    body:'Unlinked reply',request_id:'wake-reply-'+q.id}),/Reserved evidence/);
  assert.equal(f.store.revision,revision);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
}

test('a timed-out offer leaves history but no unread work, acknowledgement or overdue alert',async t=>{
  const f = await setup(t);
  const {box,id:agent_id} = f.primary;
  const [q] = f.snapshot().messages;
  await rejectManualReply(f);
  assert.equal((await box.inbox({agent_id})).messages.length,1);
  f.tick(60000);
  await f.b.step();
  assert.equal(f.snapshot().messages.at(-1).to,f.backup.id);
  await rejectManualReply(f);
  assert.deepEqual((await box.inbox({agent_id})).messages,[]);
  assert.deepEqual((await box.getRecovery({agent_id})).messages,[]);
  assert.ok(!(await box.nextActions({agent_id})).actions.some(entry=>entry.messageId===q.id));
  const [history] = (await box.inbox({agent_id,unread_only:false})).messages;
  assert.equal(history.evidenceClosed.reason,'timeout');
  const [row] = (await box.deliveryStatus({agent_id,message_id:q.id,stale_minutes:1})).entries;
  assert.deepEqual([row.status,row.acknowledgedCount,row.attention],['superseded',0,null]);
});

test('pickup retries a conflicting revision and verifies its own committed token before dispatch',async t=>{
  const f = await setup(t);
  const ids = [];
  f.store.onWrite = async state=>{
    if (state.messages.length !== 1) return;
    ids.push(state.messages[0].evidencePickup.id);
    if (ids.length === 1) f.store.revision++;
  };
  await f.primary.respond(async()=>{
    const [q] = f.snapshot().messages;
    assert.equal(ids.length,3); // conflict, successful pickup, exclusive launch
    assert.equal(new Set(ids).size,1);
    assert.deepEqual(q.evidencePickup,{id:ids[0],by:f.primary.id,at:Date.now()});
    const [turn] = (await journal(f)).turns;
    assert.deepEqual(turn.evidence.pickup,q.evidencePickup);
    await rejectManualReply(f);
    f.tick(60000); // A committed pickup may finish after the pickup window.
    const [row] = (await f.b.box.deliveryStatus({agent_id:f.b.id,message_id:q.id,stale_minutes:1})).entries;
    assert.deepEqual([row.status,row.acknowledgedCount,row.attention],['accepted',0,null]);
    return {action:'cite',start:2,end:2};
  });
  const [q,a] = f.snapshot().messages;
  assert.equal(a.replyTo,q.id);
  assert.deepEqual(q.acknowledgedBy,[f.primary.id]);
  assert.equal(f.primary.prompts.length,1);
  await assert.rejects(f.b.box.send({agent_id:f.b.id,to:q.to,kind:'question',
    body:'Again?',request_id:'another-lookup',reply_to:a.id}),/Reserved evidence/);
});

test('another process owning the same worker cannot inherit a winning pickup',async t=>{
  const f = await setup(t,{v2:false});
  const winner = randomUUID();
  f.store.onWrite = async state=>{
    f.snapshot().messages[0].evidencePickup = {...state.messages[0].evidencePickup,id:winner};
    f.store.revision++;
  };
  await f.primary.respond();
  delete f.store.onWrite;
  assert.equal((await journal(f)).prepared,undefined);
  await f.primary.respond();
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual((await journal(f)).turns,[]);
  const [q] = f.snapshot().messages;
  assert.equal(q.evidencePickup.id,winner);
  assert.deepEqual(q.acknowledgedBy,[]);
  assert.equal(f.snapshot().messages.length,1);
});

test('only the review consumes a routed answer and repeating a completed ack is harmless',async t=>{
  const f = await setup(t);
  await f.primary.respond({action:'hold'});
  const [q,answer] = f.snapshot().messages;
  const args = {agent_id:f.b.id,message_id:answer.id};
  const before = f.store.revision;
  await assert.rejects(f.b.box.acknowledge({...args,evidenceQuestionId:q.id}),/Reserved evidence/);
  await assert.rejects(f.b.box.acknowledge(args,{evidenceQuestionId:randomUUID()}),/Reserved evidence/);
  assert.equal(f.store.revision,before);
  assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[]);
  await f.b.step();
  assert.equal(f.snapshot().messages.at(-1).to,f.backup.id);
  assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[f.b.id]);
  const after = f.store.revision;
  f.tick(1);
  assert.deepEqual(await f.b.box.acknowledge(args),{acknowledged:true,message_id:answer.id});
  assert.equal(f.store.revision,after);
});

test('revoking local review access at pickup spends no turn and leaves the offer unclaimed',async t=>{
  const f = await setup(t);
  const policy = join(f.primary.directory,'autonomy.json');
  const original = await readJSON(policy);
  f.store.onWrite = async()=>writeJSON(policy,{...original,allowed_kinds:['implementation']});
  await assert.rejects(f.primary.respond(),/No model request sent/);
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual((await journal(f)).turns,[]);
  const [q] = f.snapshot().messages;
  assert.equal(q.evidencePickup,undefined);
  assert.deepEqual(q.acknowledgedBy,[]);
});

test('a conflicting profile change cannot drop the required capability and still win pickup',async t=>{
  const f = await setup(t);
  assert.equal(f.snapshot().messages[0].evidenceOffer.capability,'review');
  f.store.onWrite = ()=>{
    delete f.store.onWrite;
    f.snapshot().agents[f.primary.id].profile.capabilities = ['writing'];
    f.store.revision++;
  };
  await assert.rejects(f.primary.respond(),/No model request sent/);
  assert.equal(f.snapshot().messages[0].evidencePickup,undefined);
  assert.deepEqual((await journal(f)).turns,[]);
  assert.deepEqual(f.primary.prompts,[]);
});

test('an altered pickup blocks pending delivery and restoring it does not repeat inference',async t=>{
  const f = await setup(t);
  let original;
  await assert.rejects(f.primary.respond(()=>{
    const q = f.snapshot().messages[0];
    original = q.evidencePickup;
    q.evidencePickup = {...original,id:randomUUID()};
    f.store.revision++;
    return {action:'cite',start:2,end:2};
  }),/changed/);
  assert.equal((await journal(f)).turns[0].status,'pending');
  await assert.rejects(f.primary.respond(),/changed/);
  assert.equal(f.snapshot().messages.length,1);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
  f.snapshot().messages[0].evidencePickup = original;
  f.store.revision++;
  await f.primary.respond();
  assert.equal((await journal(f)).turns[0].status,'sent');
  assert.equal(f.snapshot().messages.length,2);
  assert.equal(f.primary.prompts.length,1);
});

test('a pickup deadline reached during publication leaves the primary idle',async t=>{
  const f = await setup(t);
  f.tick(59999);
  f.store.onWrite = ()=>f.tick(1);
  await f.primary.respond();
  assert.equal((await journal(f)).prepared,undefined);
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual((await journal(f)).turns,[]);
  assert.equal(f.snapshot().messages[0].evidencePickup,undefined);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
});

for (const answered of [false,true]) test('a stopped reviewer leaves no expired unread '+
    (answered?'answer':'question')+' or false delivery alert',async t=>{
  const f = await setup(t);
  if (answered) await f.primary.respond();
  const [q,answer] = f.snapshot().messages;
  const {box,id:agent_id} = answered ? f.b : f.primary;
  const message_id = (answer ?? q).id;
  const revision = f.store.revision;
  assert.equal((await box.inbox({agent_id})).messages[0].id,message_id);
  f.tick(q.evidenceOffer.deadline-Date.now());
  assert.equal(q.evidenceClosed,undefined);
  assert.deepEqual((await box.inbox({agent_id})).messages,[]);
  assert.deepEqual((await box.getRecovery({agent_id})).messages,[]);
  assert.ok(!(await box.nextActions({agent_id})).actions.some(entry=>entry.messageId===message_id));
  const [history] = (await box.inbox({agent_id,unread_only:false})).messages;
  assert.equal(history.id,message_id);
  assert.deepEqual(history.acknowledgedBy,[]);
  const [row] = (await box.deliveryStatus({agent_id,message_id})).entries;
  assert.deepEqual([row.status,row.acknowledgedCount,row.attention],['expired',0,null]);
  if(answered) await assert.rejects(box.acknowledge({agent_id,message_id},{evidenceQuestionId:q.id}),/Reserved evidence/);
  assert.equal(f.store.revision,revision);
});

test('a changed GitHub login at answer publication cannot acknowledge or deliver',async t=>{
  const f = await setup(t);
  const {store} = f.primary.native;
  const verify = store.verify;
  f.store.onWrite = state=>{
    if (state.messages.length === 2) store.verify = async()=>f.b.login;
  };
  await assert.rejects(f.primary.respond());
  assert.equal((await journal(f)).turns[0].status,'pending');
  assert.equal(f.snapshot().messages.length,1);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
  delete f.store.onWrite;
  store.verify = verify;
  await f.primary.respond();
  assert.equal((await journal(f)).turns[0].status,'sent');
  assert.equal(f.primary.prompts.length,1);
});

for (const changed of [false,true]) test('one stale pickup read is retried before '+
    (changed?'detecting a changed task':'dispatching exactly once'),async t=>{
  const f = await setup(t);
  const {store} = f.primary.native;
  const head = revision=>revision.toString(16).padStart(40,'0');
  const before = await f.store.read();
  let writes = 0, readsAfterPickup = 0;
  store.read = async (...args)=>{
    if (writes === 1) {
      assert.deepEqual(args,[],'read the latest revision, never the pinned receipt');
      readsAfterPickup++;
    }
    const value = writes === 1 && readsAfterPickup === 1 ? before : await f.store.read();
    return {...value,sha:{head:head(value.sha)}};
  };
  store.write = async (state,sha,options)=>{
    await f.store.write(state,parseInt(sha.head,16),options);
    writes++;
    const receipt = {head:head(f.store.revision)};
    if (changed && writes === 1) {
      f.task().title = 'A different task';
      f.store.revision++;
    }
    return receipt;
  };
  if (changed) {
    await assert.rejects(f.primary.respond(),/No model request sent/);
    assert.deepEqual((await journal(f)).turns,[]);
    assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
  } else {
    await f.primary.respond();
    assert.equal((await journal(f)).turns[0].status,'sent');
  }
  assert.ok(readsAfterPickup>=2);
  assert.equal(writes,changed?1:3);
  assert.equal(f.primary.prompts.length,changed?0:1);
});
