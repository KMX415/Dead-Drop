import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFile,writeFile,unlink} from 'node:fs/promises';
import {executionStatus,stopExecution,startExecution} from '../execution.mjs';
import {inspectPlan,contentHash} from '../execution-plan.mjs';
import {fixture,source,fixed,proposal,approved,change} from './helpers/execution-fixture.mjs';

test('independent operators route, repair, approve and retain the exact validated proposal in a room',async t=>{
  const f=await fixture(t,{crossOwner:true});
  const {a,b}=f;
  a.answers.push(proposal('{"count":2}'),proposal(fixed));
  b.answers.push(change,approved);
  assert.equal((await b.step()).status,'waiting');
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await a.step()).status,'waiting');
  assert.equal(b.requests.length,0);
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal((await b.step()).status,'waiting');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(a.requests[1].feedback,change.summary);
  assert.equal(b.requests[0].candidate,'{"count":2}');
  assert.equal(f.cycle().round,2);
  assert.equal((await b.step()).status,'completed');
  const result=await a.step();
  assert.equal(result.status,'completed');
  assert.equal(result.sha256,contentHash(fixed));
  assert.equal(f.task().status,'completed');
  assert.equal(f.store.state.tasks?.length??0,0);
  assert.equal(f.store.state.claims.length,0);
  assert.equal(f.store.state.workerRuns.filter(r=>r.status==='completed').length,4);
  const record=await f.record(a);
  const output=JSON.parse(await readFile(join(a.directory,'execution',record.id+'.approved.json'),'utf8'));
  assert.equal(output.content,fixed);
  assert.equal(await readFile(join(f.project,'example.json'),'utf8'),source);
  assert.equal(f.git('status','--porcelain'),'');
  const revision=f.store.revision;
  assert.deepEqual(await a.step(),result);
  assert.equal(f.store.revision,revision);
});

test('original mailbox validation repair stays local until the named checks pass',async t=>{
  const f=await fixture(t,{room:false});
  const {a,b}=f;
  a.answers.push(proposal('{"count":"2"}'),proposal(fixed));
  b.answers.push(approved);
  await a.step();
  assert.equal((await a.step()).reason,'repair_validation');
  assert.equal(f.cycle(),undefined);
  assert.equal((await a.step()).reason,'review_requested');
  assert.match(a.requests[1].feedback,/JSON/);
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).status,'completed');
});

test('lost submission receipt is recovered without another model call or progress write',async t=>{
  const f=await fixture(t);
  const {a,b}=f;
  a.answers.push(proposal(fixed));
  b.answers.push(approved);
  await a.step();
  f.store.afterWrite=async()=>{if(f.cycle())throw Object.assign(new Error('Lost receipt'),{uncertain:true});};
  await assert.rejects(a.step(),/Lost receipt/);
  delete f.store.afterWrite;
  const revision=f.store.revision;
  await a.step();
  assert.equal(f.store.revision,revision);
  assert.equal(a.requests.length,1);
  assert.equal(f.task().history.filter(h=>h.action==='progress').length,1);
  await b.step();
  assert.equal((await a.step()).status,'completed');
});

test('authorization binds the proposal to worker, exact task, file, deadline and immutable limits',async t=>{
  const {a,task}=await fixture(t,{auto:false});
  const {confirm}=await inspectPlan(a.config,a.options);
  await assert.rejects(startExecution({...a.config,maxTurns:5},confirm,a.options));
  await assert.rejects(startExecution({...a.config,shareFile:false},confirm,a.options));
  await assert.rejects(startExecution({...a.config,path:'../example.json'},confirm,a.options));
  task().description='Unexpected new task';
  await assert.rejects(startExecution(a.config,confirm,a.options));
  assert.equal((await executionStatus(a.directory)).status,'unset');
});

test('stop and expiry prevent new turns without writing any mailbox changes',async t=>{
  const {a,b,store,tick}=await fixture(t);
  const revision=store.revision;
  await stopExecution(a.directory);
  assert.equal((await a.step()).status,'stopped');
  tick(3600001);
  assert.equal((await b.step()).status,'expired');
  assert.equal(store.revision,revision);
});

test('an interrupted activation can republish only an unchanged pristine journal',async t=>{
  const f=await fixture(t);
  const {a}=f;
  const pointer=join(a.directory,'execution','active.json');
  const before=await f.record(a);
  await unlink(pointer);
  assert.equal((await a.authorize()).status,'waiting');
  assert.deepEqual(await f.record(a),before);
  await unlink(pointer);
  const job=join(a.directory,'execution',before.id+'.json');
  await writeFile(job,JSON.stringify({...before,turns:1}));
  await assert.rejects(a.authorize(),/previous execution budget/);
  assert.equal((await executionStatus(a.directory)).status,'unset');
});
