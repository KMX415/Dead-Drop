import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {acquireListener} from '../listener-state.mjs';
import {manageExecution} from '../execute.mjs';
import {executionStatus,resolveExecution,stopExecution} from '../execution.mjs';
import {fixture,fixed,proposal,approved} from './helpers/execution-fixture.mjs';

const answer='Retain the label. Local note Orchid-389.';
const hold={action:'hold',summary:'What about the label?'};
const loss=()=>Object.assign(new Error('Lost response'),{status:503});

async function setup(t,{prompt=hold,room=false}={}) {
  const f=await fixture(t,{room,turns:4,consultant:true,auto:false,crossOwner:true});
  const {a}=f;
  a.config.consultation={peerId:f.consultant.id,maxQuestions:1};
  await a.authorize();
  await f.b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push(prompt);
  assert.equal((await a.step()).status,'held');
  const held=await f.record(a);
  const folder=join(a.directory,'execution');
  const save=record=>writeFile(join(folder,held.id+'.json'),JSON.stringify(record));
  const resolve=(confirm,text=answer,options=a.options)=>resolveExecution(text,confirm,options);
  const record=async()=>resolve((await resolve()).confirm);
  return {...f,resolve,recordAnswer:record,held,save,folder};
}

test('only the exact preview can authorize a clarification, with no access from restricted callers',async t=>{
  const f=await setup(t);
  const {a,resolve,held}=f;
  const before=f.store.revision;
  for(const value of ['','two\nlines','password=synthetic-test-data','a'.repeat(501)]) {
    await assert.rejects(resolve(undefined,value),{code:'DECISION_INPUT'});
  }
  const {confirm}=await resolve();
  await assert.rejects(resolve(confirm,answer+' Other.'),{code:'DECISION_CHANGED'});
  await assert.rejects(resolve(confirm,answer,{...a.options,env:{DEAD_DROP_TOOLS:'restricted'}}));
  await assert.rejects(resolve(confirm,answer,{...a.options,store:{...a.options.store,verify:async()=>'other'}}));
  assert.deepEqual(await f.record(a),held);
  const results=await Promise.allSettled([resolve(confirm),resolve(confirm)]);
  assert.equal(results.filter(v=>v.status==='fulfilled').length,1);
  assert.equal((await f.record(a)).reason,'decision_recorded');
  await assert.rejects(resolve(confirm));
  assert.equal(f.store.revision,before);
  assert.equal(a.requests.length,1);
});

test('the held question, retry context, receipt and spent turns must all survive preview unchanged',async t=>{
  const f=await setup(t);
  const {resolve,save,held}=f;
  const {confirm}=await resolve();
  const before=f.store.revision;
  for(const patch of [{decision:'Something else?'},{turns:0},{decisionReceipt:undefined},
    {retry:{summary:'Simulated feedback',content:fixed}},{reason:'operator_review_required'},
    {decisionReceipt:{...held.decisionReceipt,turn:0}}]) {
    await save({...held,...patch});
    await assert.rejects(resolve(confirm));
  }
  await save(held);
  const run=f.store.state.workerRuns[0];
  run.resultEvidence[1]='a'.repeat(64);
  await assert.rejects(resolve(confirm));
  assert.equal(f.store.revision,before);
  assert.deepEqual(await f.record(f.a),held);
});

test('a live channel, monitor, archived attempt or changed approval prevents confirmation',async t=>{
  const f=await setup(t);
  const {a,resolve,folder}=f;
  const {confirm}=await resolve();
  for(const path of [a.directory,join(folder,'monitor')]) {
    const lock=await acquireListener(path);
    try {await assert.rejects(resolve(confirm));} finally {await lock.release();}
  }
  f.store.state.archivedWorkerRuns=[{agentId:a.id,requestId:f.held.decisionReceipt.key+'-resolve'}];
  await assert.rejects(resolve(confirm));
  delete f.store.state.archivedWorkerRuns;
  await a.revoke(f.consultant);
  await assert.rejects(resolve(confirm));
  assert.deepEqual(await f.record(a),f.held);
});

for(const [action,status] of [['stop','stopped'],['expiry','expired']]) {
  test(action+' during confirmation is effective for inspection and execution',async t=>{
    const f=await setup(t);
    const {a,resolve}=f;
    const {confirm}=await resolve();
    const read=a.options.store.read;
    a.options.store.read=async()=>{
      const result=await read();
      if(action==='stop')await stopExecution(a.directory);
      else f.tick(3600001);
      return result;
    };
    await assert.rejects(resolve(confirm));
    const report=await executionStatus(a.directory,a.options.now(),{decision:true});
    assert.equal(report.status,status);
    assert.equal((await a.step()).status,status);
    assert.equal(a.requests.length,1);
  });
}

async function changeTask(f) {
  await f.a.box.updateTask({agent_id:f.a.id,task_id:f.task().id,action:'progress',
    expected_revision:f.task().revision,request_id:'progress-elsewhere',summary:'Other progress'});
}
test('a progress-only task edit invalidates a preview without changing the original journal',async t=>{
  const f=await setup(t);
  const {confirm}=await f.resolve();
  await changeTask(f);
  await assert.rejects(f.resolve(confirm));
  assert.deepEqual(await f.record(f.a),f.held);
});

for(const [name,disturb] of Object.entries({
  'an intervening task revision':changeTask,
  'revoked reviewer access':f=>f.a.revoke(f.b),
  'changed operator answer':async f=>{
    const journal=await f.record(f.a);
    journal.resolution.answer='Use something else.';
    await f.save(journal);
  },
  'missing worker receipt':f=>{f.store.state.workerRuns=[];},
})) {
  test(name+' blocks a confirmed restart before dispatch',async t=>{
    const f=await setup(t);
    await f.recordAnswer();
    await disturb(f);
    const revision=f.store.revision;
    assert.equal((await f.a.step()).status,'held');
    assert.equal(f.a.requests.length,1);
    assert.equal(f.store.revision,revision);
    assert.equal(f.cycle(),undefined);
  });
}

test('the builder rechecks the decision after claiming and before the provider sees it',async t=>{
  const f=await setup(t);
  await f.recordAnswer();
  f.store.afterWrite=async state=>{
    if(state.claims.length) {
      delete f.store.afterWrite;
      await changeTask(f);
    }
  };
  assert.equal((await f.a.step()).status,'held');
  assert.equal(f.a.requests.length,1);
  assert.equal(f.cycle(),undefined);
});

test('a lost proposal receipt resumes without sharing the private summary or repeating dispatch',async t=>{
  const f=await setup(t,{room:true});
  await f.recordAnswer();
  f.a.answers.push({...proposal(fixed),summary:answer});
  f.store.afterWrite=state=>{
    if(state.rooms[0].reviewCycles?.length) {
      delete f.store.afterWrite;
      throw loss();
    }
  };
  await assert.rejects(f.a.step(),/Lost response/);
  const before=f.store.revision;
  assert.equal((await f.a.step()).reason,'review_requested');
  assert.equal(f.a.requests.length,2);
  assert.equal(f.store.revision,before);
  assert.ok(!JSON.stringify(f.store.state).includes('Orchid-389'));
  assert.ok(!JSON.stringify(await f.record(f.a)).includes('Orchid-389'));
  assert.equal(f.store.state.claims.length,0);
});

// The write succeeded. A non-transport failure while checking the committed
// result leaves a durable hold, which must never cause a second delivery.
async function interruptedRead(t,room=false) {
  const f=await setup(t,{room});
  const {a}=f;
  await f.recordAnswer();
  a.answers.push(proposal(fixed));
  const backend=a.options.store,read=backend.read;
  backend.read=async(...args)=>{
    if(f.cycle()) {
      backend.read=read;
      throw new Error('Cannot inspect published proposal');
    }
    return read(...args);
  };
  assert.equal((await a.step()).reason,'operator_review_required');
  assert.equal(backend.read,read);
  assert.equal(f.cycle().phase,'awaiting_review');
  const job=await f.record(a);
  assert.equal(job.status,'held');
  assert.equal(job.pending.stage,'result');
  assert.equal(job.pending.answer.action,'propose');
  assert.equal(job.resolution.answer,answer);
  const reconcile=()=>manageExecution(['reconcile'],a.options);
  return {...f,reconcile};
}

async function checkLocalOnly(f,accepted) {
  const {a,b,store}=f;
  const before=await f.record(a),revision=store.revision,state=structuredClone(store.state);
  const calls=[a.requests.length,b.requests.length];
  if(accepted) {
    const result=await f.reconcile();
    assert.equal(result.status,'progress');
    assert.equal(result.reason,'review_requested');
    assert.equal(result.turns,before.turns);
    const job=await f.record(a);
    assert.equal(job.cycleId,f.cycle().id);
    assert.equal(job.pending,undefined);
    assert.equal(job.decisionUsed,true);
    assert.ok(!JSON.stringify([result,job]).includes('Orchid-389'));
  } else {
    await assert.rejects(f.reconcile());
    assert.deepEqual(await f.record(a),before);
  }
  assert.equal(store.revision,revision);
  assert.deepEqual(store.state,state);
  assert.deepEqual([a.requests.length,b.requests.length],calls);
}

for(const early of [false,true]) {
  test('explicit reconciliation records one already delivered proposal '+(early?'after':'before')+' review',async t=>{
    const f=await interruptedRead(t,!early);
    const {a,b}=f;
    b.answers.push(approved);
    if(early)assert.equal((await b.step()).reason,'review_approved');
    assert.equal((await a.step()).status,'held');
    await checkLocalOnly(f,true);
    await checkLocalOnly(f,false);
    if(!early)assert.equal((await b.step()).reason,'review_approved');
    assert.equal((await a.step()).reason,'proposal_approved');
    assert.equal(f.task().status,'completed');
    assert.equal(a.requests.length,2);
    assert.equal(b.requests.length,1);
    assert.equal(f.cycle().history.length,2);
  });
}

for(const [reason,disturb] of Object.entries({
  'missing run':f=>{f.store.state.workerRuns.pop();},
  'unfinished run':f=>{f.store.state.workerRuns.at(-1).status='running';},
  'altered result':f=>{f.store.state.workerRuns.at(-1).resultEvidence[0]='0'.repeat(64);},
  'different dispatch':f=>{f.store.state.workerRuns.at(-1).evidence[2]='other';},
  'new task revision':changeTask,
  'expired plan':f=>f.tick(3600001),
  'operator stop':f=>stopExecution(f.a.directory),
})) {
  test('explicit reconciliation refuses a held proposal with '+reason,async t=>{
    const f=await interruptedRead(t);
    await disturb(f);
    await checkLocalOnly(f,false);
  });
}

test('altering a spent turn count cannot restore budget during lost validation receipt recovery',async t=>{
  const f=await setup(t);
  await f.recordAnswer();
  f.a.answers.push(proposal('{"count":3}'));
  f.store.afterWrite=state=>{
    if(state.workerRuns.at(-1).status==='failed') {
      delete f.store.afterWrite;
      throw loss();
    }
  };
  await assert.rejects(f.a.step(),/Lost response/);
  const journal=await f.record(f.a);
  assert.equal(journal.pending.stage,'result');
  await f.save({...journal,turns:0});
  assert.equal((await f.a.step()).status,'held');
  assert.equal(f.a.requests.length,2);
});

test('restoring a previous prepared journal cannot reuse an already dispatched provider turn',async t=>{
  const f=await setup(t);
  await f.recordAnswer();
  let prepared;
  f.store.onWrite=async state=>{
    if(state.claims.length)prepared=await f.record(f.a);
  };
  f.a.answers.push(()=>{throw new Error('Interrupted after call');});
  assert.equal((await f.a.step()).reason,'unknown_provider_outcome');
  assert.equal(prepared.pending.stage,'prepared');
  await f.save(prepared);
  assert.equal((await f.a.step()).status,'held');
  assert.equal(f.a.requests.length,2);
  await f.save(f.held);
  await assert.rejects(f.resolve());
  const spent=await readFile(join(f.folder,f.held.id+'.decision-spent.json'),'utf8');
  assert.ok(!spent.includes('Orchid-389'));
});

test('a hold with unsafe peer identifiers is inspectable but never offers to send it to the provider',async t=>{
  const f=await setup(t,{prompt:{action:'hold',summary:'Ask user/11111111-1111-1111-1111-111111111111 first.'}});
  const report=await executionStatus(f.a.directory,f.a.options.now(),{decision:true});
  assert.equal(report.status,'held');
  assert.doesNotMatch(report.next,/resolve --input/);
  await assert.rejects(f.resolve());
});
