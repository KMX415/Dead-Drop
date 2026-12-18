import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {manageExecution} from '../execute.mjs';
import {resolveExecution} from '../execution.mjs';
import {fixture,fixed,proposal,approved} from './helpers/execution-fixture.mjs';

const hold={action:'hold',summary:'Preserve the label for the private Indigo preview?'};
const answer='Keep the label as it is. Private note Orchid.';
const once=p=>manageExecution(['once'],p.options);

async function setup(t,{desktop=true,room=false,deliver=async()=>true}={}) {
  // Keep the real desktop isolated even if a listener drops the injected callback.
  const spawn=ChildProcess.prototype.spawn;
  let unexpected=0;
  t.mock.method(ChildProcess.prototype,'spawn',function(options){
    if(options.file==='git')return spawn.call(this,options);
    unexpected++;
    throw new Error('Unexpected process outside the fixture');
  });
  t.after(()=>assert.equal(unexpected,0));
  const f=await fixture(t,{consultant:true,room,v2:room,crossOwner:room,auto:false});
  const {a,b,store}=f;
  const calls=[];
  let externalAttempts=0;
  t.after(()=>assert.equal(externalAttempts,0));
  a.options.desktopNotify=async(...args)=>{
    calls.push(args);
    return deliver(...args);
  };
  // Every CLI invocation gets a new options object. Fail even for an attempted
  // mailbox read that the alert command catches internally.
  const alerts=async(...args)=>{
    const revision=store.revision,turns=a.requests.length;
    const denied=()=>{externalAttempts++;throw new Error('Unexpected external operation');};
    const backend={repo:store.repo,read:denied,verify:denied,write:denied,probeRevision:denied};
    try {
      return await manageExecution(['alerts',...args],{...a.options,store:backend,invoke:denied});
    } finally {
      assert.equal(store.revision,revision);
      assert.equal(a.requests.length,turns);
    }
  };
  a.config.consultation={peerId:f.consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  if(desktop)await alerts('--desktop','on');
  const started=a.options.now();
  const listen=()=>manageExecution(['listen'],{...a.options,
    store:{...a.options.store,probeRevision:async()=>({revision:store.revision.toString(16).padStart(40,'0')})},
    sleep:async ms=>{f.tick(ms);assert.ok(a.options.now()-started<60000,'Listener failed to reach a hold');}});
  const resolve=async()=>{
    const {confirm}=await resolveExecution(answer,undefined,a.options);
    await resolveExecution(answer,confirm,a.options);
  };
  return {...f,alerts,calls,listen,resolve};
}

async function pause(f){
  assert.equal((await once(f.a)).reason,'accepted');
  f.a.answers.push(hold);
  assert.equal((await once(f.a)).reason,'provider_requested_decision');
  return f.alerts();
}

test('room listener alerts once, restart preserves the event and acknowledgement leaves work held',async t=>{
  const f=await setup(t,{room:true});
  const {a,b,alerts,listen,calls}=f;
  a.answers.push(hold);
  assert.equal((await listen()).reason,'provider_requested_decision');
  assert.deepEqual(calls,[['clarification']]);
  const first=await alerts();
  const {id}=first.event;
  assert.match(id,/^[a-f0-9]{64}$/);
  assert.equal(first.status,'pending');
  assert.deepEqual(first.event,{id,kind:'clarification',remainingTurns:2,expiresAt:a.config.expiresAt,
    delivery:'accepted',next:'node execute.mjs decision'});
  const journal=await f.record(a),revision=f.store.revision;
  assert.equal((await listen()).status,'held');
  assert.deepEqual(await alerts(),first);
  await alerts('--notify',id);
  await alerts('--ack',id);
  await alerts('--ack',id);
  assert.equal((await alerts()).status,'acknowledged');
  assert.equal((await once(a)).status,'held');
  assert.deepEqual(calls,[['clarification']]);
  assert.deepEqual(await f.record(a),journal);
  assert.equal(f.store.revision,revision);
  assert.equal(a.requests.length,1);
  assert.equal(b.requests.length,0);
});

test('desktop is opt-in and enabling it does not replay a previous decision',async t=>{
  const f=await setup(t,{desktop:false});
  const {alerts,calls}=f;
  const first=await pause(f);
  assert.equal(first.desktop,false);
  assert.equal(first.event.delivery,'off');
  await assert.rejects(alerts('--notify',first.event.id));
  await alerts('--desktop','on');
  assert.deepEqual(calls,[]);
  await alerts('--notify',first.event.id);
  assert.equal((await alerts()).event.delivery,'accepted');
  await alerts('--desktop','off');
  assert.equal((await alerts()).desktop,false);
  assert.deepEqual(calls,[['clarification']]);
});

test('failed delivery preserves the decision and retries only on explicit request',async t=>{
  let accept=false;
  const f=await setup(t,{deliver:async()=>accept});
  const {alerts,calls,a}=f;
  const first=await pause(f);
  assert.equal(first.status,'pending');
  assert.equal(first.event.delivery,'failed');
  assert.equal((await once(a)).status,'held');
  assert.deepEqual(await alerts(),first);
  assert.equal(calls.length,1);
  await alerts('--notify',first.event.id);
  assert.equal((await alerts()).event.delivery,'failed');
  accept=true;
  await alerts('--notify',first.event.id);
  await alerts('--notify',first.event.id);
  assert.equal((await alerts()).event.delivery,'accepted');
  assert.deepEqual(calls,[['clarification'],['clarification'],['clarification']]);
  assert.equal(a.requests.length,1);
});

test('an in-flight desktop delivery is visible but another consumer cannot retry or acknowledge it',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const f=await setup(t,{desktop:false,deliver:async()=>{
    if(f.calls.length>1)return true;
    started.resolve();
    return release.promise;
  }});
  const {alerts,calls}=f;
  const {event}=await pause(f);
  await alerts('--desktop','on');
  const sending=alerts('--notify',event.id);
  try {
    await Promise.race([started.promise,sending]);
    assert.equal((await alerts()).event.delivery,'uncertain');
    await assert.rejects(alerts('--notify',event.id));
    await assert.rejects(alerts('--ack',event.id));
    assert.deepEqual(calls,[['clarification']]);
  } finally {
    release.resolve(true);
    await sending;
  }
  assert.equal((await alerts()).event.delivery,'accepted');
});

for(const end of ['resolve','stop','expiry']) {
  test('stale alerts cannot be delivered or acknowledged after '+end,async t=>{
    const f=await setup(t,{deliver:async()=>false});
    const {alerts,a,calls}=f;
    const {event}=await pause(f);
    if(end==='resolve')await f.resolve();
    if(end==='stop')await manageExecution(['stop'],a.options);
    if(end==='expiry')f.tick(3600000);
    assert.equal((await alerts()).event,undefined);
    await assert.rejects(alerts('--notify',event.id));
    await assert.rejects(alerts('--ack',event.id));
    assert.deepEqual(calls,[['clarification']]);
    assert.equal(a.requests.length,1);
  });
}

test('receipt recovery has its own alert after acknowledging a clarification on the same plan',async t=>{
  const f=await setup(t);
  const {a,b,calls,alerts}=f;
  const first=await pause(f);
  await alerts('--ack',first.event.id);
  await f.resolve();
  assert.equal((await alerts()).event,undefined);
  // The proposal reached the mailbox but the builder missed its receipt.
  const backend=a.options.store,read=backend.read;
  backend.read=async(...args)=>{
    if(f.cycle()){
      backend.read=read;
      throw new Error('Cannot inspect published proposal');
    }
    return read(...args);
  };
  a.answers.push(proposal(fixed));
  assert.equal((await once(a)).reason,'operator_review_required');
  const second=await alerts();
  assert.equal(second.status,'pending');
  assert.equal(second.event.kind,'receipt');
  assert.notEqual(second.event.id,first.event.id);
  assert.equal(second.event.remainingTurns,1);
  assert.doesNotMatch(JSON.stringify(second),/Indigo|Orchid|example\.json/);
  await assert.rejects(alerts('--ack',first.event.id));
  assert.deepEqual(await alerts(),second);
  b.answers.push(approved);
  assert.equal((await once(b)).reason,'review_approved');
  const revision=f.store.revision;
  assert.equal((await manageExecution(['reconcile'],a.options)).reason,'review_requested');
  assert.equal(f.store.revision,revision);
  assert.equal((await alerts()).event,undefined);
  await assert.rejects(alerts('--notify',second.event.id));
  assert.equal((await once(a)).reason,'proposal_approved');
  assert.equal(a.requests.length,2);
  assert.equal(b.requests.length,1);
  assert.deepEqual(calls,[['clarification'],['receipt']]);
});

test('a waiting peer question does not call the operator',async t=>{
  const f=await setup(t);
  assert.equal((await once(f.a)).reason,'accepted');
  f.a.answers.push({action:'ask',summary:'Which number should I use?'});
  assert.equal((await once(f.a)).reason,'awaiting_answer');
  assert.equal((await f.alerts()).event,undefined);
  assert.deepEqual(f.calls,[]);
});
