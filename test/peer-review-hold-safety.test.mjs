import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {runDecisions} from '../decision-inbox.mjs';
import {digest} from '../execution-plan.mjs';
import {reviewerReportedHold} from '../execution-store.mjs';
import {stopExecution} from '../execution.mjs';
import {fixture,proposal,fixed} from './helpers/execution-fixture.mjs';

async function held(t) {
  const f=await fixture(t,{room:true,crossOwner:true,v2:true});
  const {a,b}=f;
  a.answers.push(proposal(fixed));
  b.answers.push({action:'hold',summary:'The private sample is missing.'});
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'provider_requested_decision');
  const run=f.store.state.workerRuns.find(r=>r.agentId===b.id);
  const brief=async()=>JSON.parse(await runDecisions(['brief','--json'],a.options));
  const check=async expected=>{
    const revision=f.store.revision;
    assert.equal((await a.step()).reason,'awaiting_verdict');
    assert.equal((await brief()).pending[0].reviewerReportedHold,expected);
    assert.equal(f.store.revision,revision);
    assert.deepEqual([a.requests.length,b.requests.length],[1,1]);
  };
  return {...f,run,brief,check};
}

test('only one intact, timely reviewer run can report a hold for the exact subject',async t=>{
  const {a,b,run,task,cycle}=await held(t);
  const now=a.options.now();
  const subject=digest([task(),cycle()]);
  const match=(workerRuns,archivedWorkerRuns)=>reviewerReportedHold({workerRuns,archivedWorkerRuns},
    b.id,subject,cycle().history.at(-1).createdAt,now);
  assert.equal(match([run]),true);
  const unrelated={...run,id:randomUUID(),requestId:randomUUID(),evidence:['other']};
  assert.equal(match([unrelated,run]),true);
  for(const patch of [
    {agentId:a.id},{id:'wrong'},{requestId:randomUUID()},{finishRequestId:'wrong'},
    {host:'other'},{trigger:'scheduled'},{scheduleId:'other'},{schedulerRunId:'other'},
    {provider:'other'},{status:'running'},{status:'interrupted'},{revision:1},
    {reportedOutcome:'completed'},{summary:'Different result'},{leaseMinutes:1},
    {fingerprint:'x'},{finishFingerprint:'x'},{leaseUntil:run.leaseUntil+1},
    {startedAt:null},{finishedAt:now-1},{finishedAt:run.leaseUntil},
    {evidence:[]},{evidence:[subject,'extra']},{evidence:[digest([task(),null])]},
    {resultEvidence:null},{resultEvidence:['not a digest']},{resultEvidence:['f'.repeat(64)]},
    {resultEvidence:[...run.resultEvidence,'extra']},
  ])assert.equal(match([{...run,...patch}]),false,JSON.stringify(patch));
  assert.equal(match([run,{...run,id:randomUUID(),requestId:randomUUID()}]),false);
  assert.equal(match([run,{...unrelated,requestId:run.requestId}]),false);
  assert.equal(match([run,{...unrelated,id:run.id}]),false);
  assert.equal(match([run],[{agentId:b.id,id:run.id}]),false);
  assert.equal(match([run],[{agentId:b.id,requestId:run.requestId}]),false);
  assert.equal(match([],[run]),false);
  assert.equal(match([null,{}]),false);
});

test('small differences between host clocks do not hide a valid receipt or extend its lease',async t=>{
  const {run,check}=await held(t);
  const {startedAt,finishedAt,leaseUntil}=run;
  for(const offset of [-5000,5000,-60000,60000,-60001,60001]){
    Object.assign(run,{startedAt:startedAt+offset,finishedAt:finishedAt+offset,leaseUntil:leaseUntil+offset});
    await check(Math.abs(offset)<=60000?true:undefined);
  }
  // The start and finish share a clock. Even a small inversion on that host is invalid.
  Object.assign(run,{startedAt,finishedAt:startedAt-1,leaseUntil});
  await check(undefined);
  Object.assign(run,{startedAt,finishedAt:leaseUntil,leaseUntil});
  await check(undefined);
});

test('a changed proposal cannot borrow a hold and a missing or archived receipt clears it on refresh',async t=>{
  const {run,check,store,cycle,task}=await held(t);
  await check(true);
  const history=cycle().history.at(-1),original=history.artifacts;
  const bindToCurrentSubject=()=>{
    const {host,provider,trigger,scheduleId,schedulerRunId,leaseMinutes}=run;
    run.evidence=[digest([task(),cycle()])];
    run.fingerprint=digest({host,provider,trigger,scheduleId,schedulerRunId,evidence:run.evidence,leaseMinutes});
  };
  history.artifacts=[original[0],'part-0:invalid'];
  bindToCurrentSubject();
  await check(undefined);
  history.artifacts=original;
  bindToCurrentSubject();
  await check(true);
  store.state.workerRuns=store.state.workerRuns.filter(r=>r.id!==run.id);
  store.state.archivedWorkerRuns=[{id:run.id,requestId:run.requestId,agentId:run.agentId}];
  await check(undefined);
});

test('the cached hint is bound to the recorded wait and disappears for expired or stopped work',async t=>{
  const {a,check,record,brief,tick}=await held(t);
  await check(true);
  const journal=await record(a);
  const path=join(a.directory,'execution',journal.id+'.json');
  for(const change of [{cycleId:randomUUID()},{submitted:'a'.repeat(64)},{reviewerId:a.id},{round:2},
    {reportedReviewHold:'private injected text'},{pending:{stage:'dispatched'}}]){
    await writeFile(path,JSON.stringify({...journal,...change}));
    const report=await brief();
    assert.equal(report.pending[0].reviewerReportedHold,undefined);
    assert.doesNotMatch(JSON.stringify(report),/injected/);
  }
  await writeFile(path,JSON.stringify(journal));
  tick(3600001);
  assert.equal((await brief()).blockers[0].reason,'deadline');
  assert.equal((await brief()).blockers[0].reviewerReportedHold,undefined);
  tick(-3600001);
  await stopExecution(a.directory);
  assert.equal((await brief()).stopped[0].reviewerReportedHold,undefined);
});
