import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {runDecisions} from '../decision-inbox.mjs';
import {inspectExecutionAlerts} from '../execution-alerts.mjs';
import {listenExecution} from '../execution-listener.mjs';
import {contentHash} from '../execution-plan.mjs';
import {call} from '../tools.mjs';
import {fixture,proposal,fixed,change} from './helpers/execution-fixture.mjs';

const hold={action:'hold',summary:'The private Orchid review record is missing.'};
const brief=async a=>JSON.parse(await runDecisions(['brief','--json'],a.options));

async function waitForReview(f) {
  const status=await f.a.step();
  assert.deepEqual([status.status,status.reason],['waiting','awaiting_verdict']);
  const report=await brief(f.a);
  assert.deepEqual(report.decisions,[]);
  assert.deepEqual(report.blockers,[]);
  assert.equal(report.pending.length,1);
  const [row]=report.pending;
  assert.deepEqual([row.name,row.role,row.reason],['here','builder','awaiting_verdict']);
  assert.equal(row.waitingOn,undefined);
  return row.reviewerReportedHold;
}

// After the reviewer independently resolves the missing prerequisite, record
// the verdict through the mailbox API without restarting its held model turn.
async function verdict(f,{action,summary}) {
  const {a,b}=f,cycle=f.cycle();
  return call(b.box,'advance_review_cycle',{
    agent_id:b.id,...(b.config.roomId && {room_id:b.config.roomId}),
    cycle_id:cycle.id,expected_revision:cycle.revision,expected_task_revision:f.task().revision,
    action,summary,artifacts:['checked:'+(await f.record(a)).submitted],request_id:'checked-'+cycle.round,
  });
}

test('an unlinked reviewer in a cross-owner room reports a private hold on the next builder check',async t=>{
  const f=await fixture(t,{room:true,crossOwner:true,v2:true});
  const {a,b,store,record}=f;
  a.answers.push(proposal(fixed));
  b.answers.push(hold);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(await waitForReview(f),undefined);
  assert.equal((await b.step()).reason,'provider_requested_decision');
  assert.equal((await brief(a)).pending[0].reviewerReportedHold,undefined);

  const before=await store.read();
  assert.equal(await waitForReview(f),true);
  assert.equal(await waitForReview(f),true);
  assert.deepEqual(await store.read(),before);
  assert.equal(f.task().status,'in_progress');
  assert.equal(f.cycle().phase,'awaiting_review');
  assert.deepEqual([a.requests.length,b.requests.length],[1,1]);
  assert.equal((await inspectExecutionAlerts(a.directory,{},a.options.now())).status,'none');

  const saved=await record(a);
  const deny=()=>{throw Error('Offline inspection attempted external work');};
  const spawn=t.mock.method(ChildProcess.prototype,'spawn',deny);
  const fetch=t.mock.method(globalThis,'fetch',deny);
  const read=t.mock.method(store,'read',deny);
  const legacy={decisions:[],unavailable:[],clear:['here']};
  assert.deepEqual(JSON.parse(await runDecisions(['--json'],a.options)),legacy);
  assert.deepEqual(JSON.parse(await runDecisions(['list','--json'],a.options)),legacy);
  const summary=await runDecisions([],a.options);
  assert.match(summary,/reviewer reported a hold/);
  const report=await brief(a);
  assert.equal(report.pending[0].reviewerReportedHold,true);
  assert.doesNotMatch(summary+JSON.stringify(report),/Orchid|example\.json|example\/private|dd-cycle-|author\/|other\/|[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i);
  assert.deepEqual(await record(a),saved);
  for(const guard of [spawn,fetch,read])assert.equal(guard.mock.callCount(),0);
});

test('an independent verdict clears a second-round hold in the original mailbox without replaying a model turn',async t=>{
  const f=await fixture(t,{room:false,v2:false});
  const {a,b}=f;
  a.answers.push(proposal('{"count":2}'),proposal(fixed));
  b.answers.push(change,hold);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(f.cycle().round,2);
  assert.equal((await b.step()).reason,'provider_requested_decision');
  assert.equal(await waitForReview(f),true);
  await verdict(f,{action:'approve',summary:'Verified the revised proposal and the missing record.'});
  // An offline reader still sees the last builder check until the next step.
  assert.equal((await brief(a)).pending[0].reviewerReportedHold,true);
  const display=await runDecisions([],a.options);
  assert.match(display,/last builder check/);
  assert.doesNotMatch(display,/No verdict yet|Keep the original review open/i);
  const result=await a.step();
  assert.equal(result.reason,'proposal_approved');
  assert.equal(result.sha256,contentHash(fixed));
  assert.deepEqual((await brief(a)).clear,['here']);
  assert.deepEqual([a.requests.length,b.requests.length],[2,2]);
});

test('the prior hold does not follow a new proposal after a valid change request',async t=>{
  const f=await fixture(t,{room:true,crossOwner:true,v2:true});
  const {a,b}=f;
  a.answers.push(proposal('{"count":2}'),proposal(fixed));
  b.answers.push(hold);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'provider_requested_decision');
  assert.equal(await waitForReview(f),true);
  await verdict(f,change);
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(f.cycle().round,2);
  assert.equal(a.requests[1].feedback,change.summary);
  assert.ok(!JSON.stringify(a.requests[1]).includes('Orchid'));
  assert.equal((await brief(a)).pending[0].reviewerReportedHold,undefined);
  assert.equal(await waitForReview(f),undefined);
  assert.deepEqual([a.requests.length,b.requests.length],[2,1]);
});

test('a listening builder picks up the report and a later verdict without another model turn or alert',async t=>{
  const f=await fixture(t,{room:true,crossOwner:true,v2:true});
  const {a,b,store}=f;
  a.answers.push(proposal(fixed));
  b.answers.push(hold);
  let checks=0,notices=0,stage=0;
  a.options.store.probeRevision=async()=>({revision:store.revision.toString(16).padStart(40,'0')});
  a.options.desktopNotify=b.options.desktopNotify=async()=>{notices++;return false;};
  const result=await listenExecution({...a.options,sleep:async ms=>{
    assert.ok(++checks<60,'The builder should observe each revision during the normal poll interval');
    f.tick(ms);
    const row=(await brief(a)).pending[0];
    if(row?.reason!=='awaiting_verdict')return;
    if(stage===0){
      assert.equal(row.reviewerReportedHold,undefined);
      assert.equal((await b.step()).reason,'provider_requested_decision');
      stage++;
    }else if(stage===1 && row.reviewerReportedHold){
      assert.equal((await inspectExecutionAlerts(a.directory,{},a.options.now())).status,'none');
      await verdict(f,{action:'approve',summary:'Independently verified the missing record.'});
      stage++;
    }
  }});
  assert.equal(stage,2);
  assert.equal(result.reason,'proposal_approved');
  assert.deepEqual((await brief(a)).clear,['here']);
  assert.deepEqual([a.requests.length,b.requests.length,notices],[1,1,0]);
  assert.equal(store.state.workerRuns.length,2);
  assert.equal(f.snapshot().messages.length,0);
});
