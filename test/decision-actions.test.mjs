import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {join} from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {decisionActions} from '../decision-window.mjs';
import {acquireListener} from '../listener-state.mjs';
import {listenExecution} from '../execution-listener.mjs';
import {executionTarget,resolveExecution} from '../execution.mjs';
import {manageExecution} from '../execute.mjs';
import {fixture,proposal,fixed} from './helpers/execution-fixture.mjs';

const question='Should I retain the private Indigo label?';
const answer='Keep the private Orchid label.';
const preview=text=>'preview '+Buffer.from(text).toString('base64');
const rejected=value=>{
  assert.ok(value===null || value?.ok===false);
  assert.doesNotMatch(JSON.stringify(value),/Indigo|Orchid|private failure|[a-f0-9]{64}/);
};
async function setup(t){
  // All remote, provider and UI operations must stay inside the fixture.
  const spawn=ChildProcess.prototype.spawn;
  let unexpected=0;
  t.mock.method(ChildProcess.prototype,'spawn',function(opts){
    if(opts.file==='git')return spawn.call(this,opts);
    unexpected++;
    throw Error('Unexpected process');
  });
  t.after(()=>assert.equal(unexpected,0));
  const f=await fixture(t,{consultant:true,auto:false});
  const {a,b,consultant}=f;
  a.config.consultation={peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push({action:'hold',summary:question});
  assert.equal((await a.step()).reason,'provider_requested_decision');
  const alerts=(...args)=>manageExecution(['alerts',...args],a.options);
  const {event}=await alerts();
  const calls=[];
  const resume=async options=>{
    calls.push(options);
    options.onReady();
  };
  const panel=(key=event.id,mode='open',launch=resume)=>decisionActions(a.options,key,mode,launch);
  const receipt=async()=>{
    const {confirm}=await resolveExecution(answer,undefined,a.options);
    await resolveExecution(answer,confirm,a.options);
    const backend=a.options.store,read=backend.read;
    backend.read=async(...args)=>{
      if(f.cycle()){backend.read=read;throw Error('Cannot inspect published proposal');}
      return read(...args);
    };
    a.answers.push(proposal(fixed));
    assert.equal((await a.step()).reason,'operator_review_required');
    return (await alerts()).event;
  };
  return {...f,alerts,calls,panel,event,receipt};
}
async function checkResume(a,calls){
  assert.equal(calls.length,1);
  const [options]=calls;
  assert.equal(options.expectedBinding,(await executionTarget(a.directory)).binding);
  assert.equal(options.directory,a.directory);
  assert.equal(options.store,a.options.store);
}

test('the panel requires details and a preview, saves only the latest answer, then resumes the bound job once',async t=>{
  const {a,panel,calls,store,alerts,record}=await setup(t);
  const send=panel(),before=await record(a),initial=await alerts(),revision=store.revision;
  rejected(await send(preview(answer)));
  rejected(await send('confirm'));
  assert.equal((await send('details')).summary,question);
  rejected(await send('confirm'));
  rejected(await send('recover'));
  for(const text of ['Use Indigo.',answer]){
    const response=await send(preview(text));
    assert.equal(response.ok,true);
    assert.equal(response.answer,text);
    assert.doesNotMatch(JSON.stringify(response),/[a-f0-9]{64}/);
  }
  assert.deepEqual(await alerts(),initial);
  assert.deepEqual(await record(a),before);
  assert.equal(calls.length,0);
  assert.equal((await send('confirm')).ok,true);
  rejected(await send('confirm'));
  await checkResume(a,calls);
  const after=await record(a);
  assert.equal(after.resolution.answer,answer);
  assert.equal(after.reason,'decision_recorded');
  assert.deepEqual(after.config,before.config);
  assert.equal(a.requests.length,1);
  assert.equal(store.revision,revision);
});

test('invalid encodings and invalid answers cannot authorize a previous preview',async t=>{
  const {a,record,panel,calls}=await setup(t);
  const before=await record(a);
  const send=panel();
  await send('details');
  assert.equal((await send(preview(answer))).ok,true);
  for(const cmd of [preview(answer)+'!', 'preview /w==', 'preview ',preview('line\nbreak'),
    preview(' credential '),preview('x'.repeat(501)), 'confirm '+answer, 'resume']){
    rejected(await send(cmd));
  }
  rejected(await send('confirm'));
  assert.deepEqual(await record(a),before);
  assert.equal(calls.length,0);
});

test('automatic windows require opt-in and reject confirmation after desktop delivery is disabled',async t=>{
  const {a,record,event,panel,alerts,calls}=await setup(t);
  const before=await record(a);
  rejected(await panel('f'.repeat(64))('details'));
  rejected(await panel(event.id,'auto')('details'));
  await alerts('--desktop','on');
  const send=panel(event.id,'auto');
  assert.equal((await send('details')).summary,question);
  assert.equal((await send(preview(answer))).ok,true);
  await alerts('--desktop','off');
  rejected(await send('confirm'));
  assert.deepEqual(await record(a),before);
  assert.equal(calls.length,0);
});

for(const reason of ['expired','revoked','changed question','changed mailbox account']){
  test('the preview cannot resume after '+reason,async t=>{
    const {a,panel,tick,consultant,calls,record}=await setup(t);
    const send=panel();
    await send('details');
    assert.equal((await send(preview(answer))).ok,true);
    if(reason==='expired')tick(3600000);
    if(reason==='revoked')await a.revoke(consultant);
    if(reason==='changed mailbox account')a.options.store.verify=async()=>'other';
    if(reason==='changed question'){
      const job=await record(a);
      const path=join(a.directory,'execution',job.id+'.json');
      const data=JSON.parse(await readFile(path,'utf8'));
      await writeFile(path,JSON.stringify({...data,decision:'A new question?'}));
    }
    const before=await record(a);
    rejected(await send('confirm'));
    assert.deepEqual(await record(a),before);
    assert.equal(calls.length,0);
  });
}

test('a failed listener launch preserves a confirmed answer without replay or a false success',async t=>{
  const {a,panel,event,record}=await setup(t);
  let launches=0;
  const send=panel(event.id,'open',async options=>{
    launches++;
    await options.verifyLaunch?.();
    throw Error('private failure');
  });
  await send('details');
  assert.equal((await send(preview(answer))).ok,true);
  const failure=await send('confirm');
  rejected(failure);
  assert.equal(failure.saved,true);
  rejected(await send('confirm'));
  assert.equal(launches,1);
  assert.equal((await record(a)).resolution.answer,answer);
  assert.equal(a.requests.length,1);
});

test('receipt recovery requires a separate event and resumes only after verifying the existing proposal',async t=>{
  const {a,receipt,panel,calls,alerts,record,store}=await setup(t);
  const stale=panel();
  await stale('details');
  const current=await receipt();
  const revision=store.revision,turns=a.requests.length,send=panel(current.id);
  rejected(await stale('recover'));
  rejected(await send('recover'));
  const details=await send('details');
  assert.doesNotMatch(JSON.stringify(details),/Indigo|Orchid/);
  rejected(await send('dismiss'));
  rejected(await send(preview(answer)));
  rejected(await send('confirm'));
  assert.equal((await alerts()).status,'pending');
  assert.equal(calls.length,0);
  assert.equal((await send('recover')).ok,true);
  rejected(await send('recover'));
  await checkResume(a,calls);
  assert.equal((await record(a)).reason,'review_requested');
  assert.equal(a.requests.length,turns);
  assert.equal(store.revision,revision);
});

test('explicit dismissal drops the draft and resumes only the viewed builder once with no answer',async t=>{
  const {a,b,event,panel,calls,record,store,alerts}=await setup(t);
  const original=await record(a),revision=store.revision;
  const send=panel(),late=panel();
  rejected(await send('dismiss'));
  await send('details');
  await late('details');
  assert.equal((await send(preview(answer))).ok,true);
  rejected(await send('dismiss '+answer));
  assert.equal((await send(preview(answer))).ok,true);
  assert.equal((await send('dismiss')).ok,true);
  rejected(await send('dismiss'));
  rejected(await late('dismiss'));
  rejected(await send('confirm'));
  await checkResume(a,calls);
  const ready=await record(a);
  assert.equal(ready.resolution.kind,'dismiss');
  assert.equal(Object.hasOwn(ready.resolution,'answer'),false);
  assert.deepEqual(ready.config,original.config);
  assert.equal(store.revision,revision);
  assert.equal((await alerts()).event,undefined);
  assert.equal((await record(b)).turns,0);
  a.answers.push(proposal(fixed));
  assert.equal((await a.step()).reason,'review_requested');
  assert.deepEqual(a.requests.at(-1).operatorDecision,{question,dismissed:true});
  assert.equal(a.requests.at(-1).consultation.canAsk,false);
  assert.doesNotMatch(JSON.stringify(a.requests),/Orchid/);
  const consumed=await record(a);
  assert.equal(consumed.decisionDismissed,true);
  assert.equal(consumed.decisionUsed,true);
  assert.equal(consumed.resolution,undefined);
  assert.equal(consumed.turns,2);
  assert.ok(!JSON.stringify(store.state).includes(event.id));
  assert.doesNotMatch(JSON.stringify(store.state),/Orchid|Indigo|dismissed/);
});

test('dismissal checks current access before saving and cannot use an expired hold',async t=>{
  const {a,b,panel,calls,record,tick}=await setup(t);
  const send=panel();
  await send('details');
  await a.revoke(b);
  rejected(await send('dismiss'));
  tick(86400000);
  rejected(await send('dismiss'));
  assert.equal(calls.length,0);
  assert.equal((await record(a)).resolution,undefined);
});

test('a quick preview waits for the old alert delivery lock and runs only once',async t=>{
  const {a,panel,calls,record}=await setup(t);
  const send=panel();
  await send('details');
  const lock=await acquireListener(join(a.directory,'execution'));
  let reads=0;
  const read=a.options.store.read;
  a.options.store.read=async(...args)=>{reads++;return read(...args);};
  const pending=send(preview(answer));
  try {
    await new Promise(resolve=>setTimeout(resolve,80));
    assert.equal(reads,0);
  } finally { await lock.release(); }
  assert.equal((await pending).ok,true);
  assert.equal(reads,1);
  assert.equal(calls.length,0);
  assert.equal((await record(a)).status,'held');
});

test('a rejected first mailbox probe keeps the decision saved without reporting a running listener',async t=>{
  const {a,event,panel,record}=await setup(t);
  const send=panel(event.id,'open',listenExecution);
  let probes=0;
  a.options.store.probeRevision=async()=>{
    probes++;
    throw Object.assign(new Error('private failure'),{status:403});
  };
  await send('details');
  assert.equal((await send(preview(answer))).ok,true);
  const result=await send('confirm');
  rejected(result);
  assert.equal(result.saved,true);
  assert.equal((await record(a)).reason,'decision_recorded');
  rejected(await send('confirm'));
  assert.equal(probes,1);
  assert.equal(a.requests.length,1);
});
