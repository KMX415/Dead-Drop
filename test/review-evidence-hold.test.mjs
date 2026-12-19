import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {digest} from '../execution-plan.mjs';
import {reviewerReportedHold} from '../execution-store.mjs';

const reviewer='test/'+randomUUID(), subject=digest('submission');
const question=digest('question'), reply=digest('answer'), binding=digest([[question,reply]]);
const submittedAt=100000, now=submittedAt+500;

// Recompute both fingerprints even for invalid combinations so these tests
// exercise the receipt checks independently of fingerprint validation.
function seal(run) {
  const {host,provider,trigger,scheduleId,schedulerRunId,evidence,leaseMinutes,status,summary,resultEvidence}=run;
  return {...run,fingerprint:digest({host,provider,trigger,scheduleId,schedulerRunId,evidence,leaseMinutes}),
    finishFingerprint:digest({status,summary,evidence:resultEvidence,expected_revision:1})};
}
function receipt(asking) {
  const requestId=randomUUID(), startedAt=submittedAt+(asking?100:300);
  const status=asking?'completed':'blocked';
  return seal({
    agentId:reviewer,id:randomUUID(),requestId,finishRequestId:requestId+'-finish',revision:2,
    host:'local execution',provider:'claude',trigger:'interactive',scheduleId:null,schedulerRunId:null,
    startedAt,finishedAt:startedAt+100,leaseMinutes:5,leaseUntil:startedAt+300000,
    status,reportedOutcome:status,summary:asking?'Question sent to approved peer':'Operator decision required',
    evidence:asking?[subject]:[subject,binding],
    resultEvidence:asking?[digest('ask'),question]:[digest('hold'),reply],
  });
}
const ask=receipt(true), hold=receipt(false);
function reported(workerRuns,archivedWorkerRuns) {
  const root={workerRuns,archivedWorkerRuns,get messages(){throw Error('Unexpected message read');}};
  return reviewerReportedHold(root,reviewer,subject,submittedAt,now);
}

test('a hold after a question requires the exact ordered pair of receipts',()=>{
  assert.equal(reported([ask,hold]),true);
  assert.equal(reported([ask,{...receipt(false),agentId:'other/'+randomUUID()},hold]),true);
  const direct=seal({...hold,evidence:[subject],resultEvidence:[digest('hold')]});
  assert.equal(reported([direct]),true);
  for(const runs of [[ask],[hold],[hold,ask],[ask,direct],[ask,ask,hold],[ask,hold,receipt(false)],
    [ask,{...hold,agentId:'other/'+randomUUID()}],[{...ask,agentId:'other/'+randomUUID()},hold],
    [seal({...ask,evidence:[digest('another submission')]}),hold]])assert.equal(reported(runs),false);
});

test('well-formed but unlinked evidence, extra fields and overlapping review runs are rejected',()=>{
  for(const patch of [
    {resultEvidence:[digest('ask'),digest('other question')]},{resultEvidence:[digest('ask')]},
    {resultEvidence:[null,question]},{evidence:[subject,digest([])]},
    {finishedAt:hold.startedAt+1},{status:'blocked',reportedOutcome:'blocked'},
  ])assert.equal(reported([seal({...ask,...patch}),hold]),false);
  for(const patch of [
    {resultEvidence:[digest('hold'),digest('different answer')]},
    {resultEvidence:[digest('hold'),reply,reply]},{resultEvidence:[digest('hold')]},
    {evidence:[subject,digest([[reply,question]])]},{evidence:[subject,binding,reply]},
    {status:'completed',reportedOutcome:'completed'},
  ])assert.equal(reported([ask,seal({...hold,...patch})]),false);
  assert.equal(reported([seal({...ask,finishedAt:hold.startedAt}),hold]),true);
});

test('each run must have valid metadata and unique live and archived identities',()=>{
  for(const run of [ask,hold]){
    const match=replacement=>reported(run===ask?[replacement,hold]:[ask,replacement]);
    for(const patch of [
      {provider:'codex'},{host:'remote'},{scheduleId:'schedule'},{schedulerRunId:'event'},
      {trigger:'scheduled'},{revision:1},{reportedOutcome:'failed'},{summary:'different'},
      {finishRequestId:'wrong'},{id:'wrong'},{leaseUntil:run.leaseUntil-1},
      {finishedAt:run.startedAt-1},{finishedAt:run.leaseUntil},{leaseMinutes:6},
    ])assert.equal(match(seal({...run,...patch})),false);
    assert.equal(match({...run,fingerprint:digest('other')}),false);
    assert.equal(match({...run,finishFingerprint:digest('other')}),false);
    for(const conflict of [{id:run.id},{requestId:run.requestId}]) {
      const duplicate={agentId:reviewer,...conflict};
      assert.equal(reported([ask,hold,duplicate]),false);
      assert.equal(reported([ask,hold],[duplicate]),false);
    }
  }
});
