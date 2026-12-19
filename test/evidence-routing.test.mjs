import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {manageExecution} from '../execute.mjs';
import {failoverFixture} from './helpers/failover-fixture.mjs';

test('a listener recovering a lost question receipt arms the first timer without a mailbox change',async t=>{
  const f=await failoverFixture(t);
  f.store.afterWrite=state=>{
    if(!state.messages[0]?.evidenceOffer)return;
    delete f.store.afterWrite;
    throw Object.assign(new Error('Lost first offer response'),{uncertain:true});
  };
  await assert.rejects(f.ask(),/Lost first offer response/);
  const start=f.b.options.now();
  f.tick(17000);
  const result=await manageExecution(['listen'],{...f.b.options,sleep:async ms=>{
    f.tick(ms);
    assert.ok(f.b.options.now()<=start+120000,'missed the next pickup deadline');
  }});
  assert.equal(result.reason,'evidence_timeout');
  const [first,next]=f.snapshot().messages;
  assert.equal(first.evidenceClosed.at,start+60000);
  assert.equal(next.evidenceClosed.at,start+120000);
  assert.equal(f.b.requests.length,1);
});

test('removing the original reviewer receipt cannot authorize redelivery',async t=>{
  const f=await failoverFixture(t);
  assert.equal((await f.ask()).reason,'awaiting_answer');
  const [root]=f.snapshot().messages;
  const runs=f.store.state.workerRuns;
  const i=runs.findIndex(r=>r.requestId===root.requestId.slice(0,36));
  assert.ok(i>=0);
  runs.splice(i,1);
  f.store.revision++;
  f.tick(60000);
  const revision=f.store.revision;
  assert.equal((await f.b.step()).reason,'consultation_conflict');
  assert.equal(f.store.revision,revision);
  assert.equal(f.b.requests.length,1);
  assert.equal(f.snapshot().messages.length,1);
});

test('a committed pickup that wins the mailbox race cancels an in-flight timeout',async t=>{
  const f=await failoverFixture(t);
  await f.configure();
  assert.equal((await f.ask()).reason,'awaiting_answer');
  f.tick(60000);
  const pickup={at:f.b.options.now()-1,id:randomUUID(),by:f.primary.id};
  let collisions=0;
  f.store.onWrite=state=>{
    if(!state.messages[0]?.evidenceClosed)return;
    // Another writer commits the pre-cutoff pickup between read and CAS.
    delete f.store.onWrite;
    collisions++;
    f.store.state.messages[0].evidencePickup=pickup;
    f.store.revision++;
  };
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  assert.equal(collisions,1);
  f.tick(60000);
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  await f.backup.respond();
  assert.deepEqual(f.snapshot().messages[0].evidencePickup,pickup);
  assert.equal(f.snapshot().messages.length,1);
  assert.equal(f.backup.prompts.length,0);
  assert.equal(f.b.requests.length,1);
});

test('redelivery remains bounded to the original three workers even if more become eligible',async t=>{
  const f=await failoverFixture(t);
  const third=await f.addExpert('Third');
  assert.equal((await f.ask()).reason,'awaiting_answer');
  const [root]=f.snapshot().messages;
  const ids=root.evidenceOffer.routes.map(r=>r.peerId);
  assert.deepEqual(ids,[f.primary.id,f.backup.id,third.id].sort());
  const late=await f.addExpert('Late');
  for(const reason of ['awaiting_answer','awaiting_answer','evidence_timeout']){
    f.tick(60000);
    assert.equal((await f.b.step()).reason,reason);
  }
  const questions=f.snapshot().messages;
  assert.deepEqual(questions.map(q=>q.to),ids);
  assert.ok(questions.every(q=>q.body===root.body && q.evidenceClosed.reason==='timeout' && q.to!==late.id));
  assert.equal(questions[2].evidenceClosed.next,null);
  assert.equal(f.b.requests.length,1);
});

test('an uncertain terminal timeout reconciles into one blocked receipt with no new delivery',async t=>{
  const f=await failoverFixture(t,{v2:false});
  assert.equal((await f.ask()).reason,'awaiting_answer');
  f.tick(60000);
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  f.tick(60000);
  f.store.afterWrite=state=>{
    if(!state.messages.at(-1).evidenceClosed)return;
    delete f.store.afterWrite;
    throw Object.assign(new Error('Lost timeout response'),{uncertain:true});
  };
  await assert.rejects(f.b.step(),/Lost timeout response/);
  const before=structuredClone(f.snapshot().messages);
  assert.equal((await f.b.step()).reason,'evidence_timeout');
  assert.equal((await f.b.step()).reason,'evidence_timeout');
  assert.deepEqual(f.snapshot().messages,before);
  assert.deepEqual(f.store.state.workerRuns.filter(r=>r.agentId===f.b.id).map(r=>r.status),['completed','blocked']);
  assert.equal(f.b.requests.length,1);
});
