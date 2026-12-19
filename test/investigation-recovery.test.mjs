import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {runDecisions} from '../decision-inbox.mjs';
import {manageExecution} from '../execute.mjs';
import {readJSON} from '../listener-state.mjs';
import {approved,fixed,proposal} from './helpers/execution-fixture.mjs';
import {failoverFixture} from './helpers/failover-fixture.mjs';

const hash=text=>createHash('sha256').update(text).digest('hex');
const repair={action:'request_changes',summary:'Change the count to 75 per the Orchid reference.'};
const corrected='{"count":75,"label":"demo"}\n';
const journal=worker=>readJSON(join(worker.directory,'native-wake-state.json'));

function waiting(result) {
  assert.deepEqual([result.status,result.reason,result.turns,result.questions],['waiting','awaiting_answer',1,1]);
}

async function start(t,options) {
  const f=await failoverFixture(t,options);
  await f.configure();
  waiting(await f.ask());
  const [q]=f.snapshot().messages;
  assert.equal(q.to,f.primary.id);
  assert.deepEqual(q.evidenceOffer.routes.map(r=>r.peerId),[f.primary.id,f.backup.id]);
  assert.equal(q.evidenceOffer.index,0);
  assert.equal(q.evidencePickup,undefined);
  return f;
}

function rerouted(f,reason) {
  const questions=f.snapshot().messages.filter(m=>m.kind==='question');
  assert.equal(questions.length,2);
  const [q,next]=questions;
  assert.deepEqual(q.evidenceClosed,{at:next.createdAt,reason,next:next.requestId});
  assert.deepEqual([next.from,next.to,next.replyTo,next.depth,next.body],[f.b.id,f.backup.id,null,0,f.question]);
  assert.notEqual(next.id,q.id);
  assert.notEqual(next.requestId,q.requestId);
  assert.equal(next.evidenceOffer.index,1);
  assert.deepEqual(next.evidenceOffer.routes,q.evidenceOffer.routes);
  return next;
}

async function quietHold(f,reason) {
  const {a,b}=f;
  const result=await b.step();
  assert.deepEqual([result.status,result.reason,result.turns,result.questions],['held',reason,1,1]);
  assert.equal(f.cycle().phase,'awaiting_review');
  assert.equal((await a.step()).reason,'awaiting_verdict');
  assert.deepEqual([a.requests.length,b.requests.length],[1,1]);
  const brief=JSON.parse(await runDecisions(['brief','--json'],a.options));
  assert.equal(brief.pending[0].reviewerReportedHold,true);
  assert.deepEqual(brief.decisions,[]);
  assert.deepEqual(await manageExecution(['alerts'],b.options),{desktop:false,status:'none'});
  assert.doesNotMatch(JSON.stringify(brief),/OC-521|reference\.txt|no_excerpt|second\.txt/);
}

test('a quiet inbox wakes at pickup expiry, then one backup citation enables correction and approval',async t=>{
  const f=await start(t);
  const {a,b,primary,backup}=f;
  const startAt=b.options.now();
  // An idle inbox would normally defer full checks for five minutes. Offset the
  // listener start so a periodic revision probe cannot explain the exact wake.
  f.tick(17000);
  b.answers.push(repair,approved);
  a.answers.push(proposal(corrected));
  let sent=false,revised=false;
  const result=await manageExecution(['listen'],{...b.options,sleep:async ms=>{
    f.tick(ms);
    assert.ok(b.options.now()-startAt<240000,'review listener failed to resume');
    if(!sent && f.snapshot().messages.length===2) {
      sent=true;
      const q=rerouted(f,'timeout');
      assert.equal(q.createdAt,startAt+60000);
      assert.equal(q.evidencePickup,undefined);
      assert.equal(b.requests.length,1);
      const before=f.store.revision;
      await primary.respond();
      assert.equal(f.store.revision,before);
      assert.deepEqual((await journal(primary)).turns,[]);
      await backup.respond();
    } else if(!revised && f.cycle().phase==='changes_requested') {
      revised=true;
      assert.equal((await a.step()).reason,'review_requested');
    }
  }});
  assert.deepEqual([result.reason,result.turns,result.questions,result.round],['review_approved',3,1,2]);
  assert.equal((await a.step()).reason,'proposal_approved');
  assert.equal(f.task().status,'completed');
  assert.deepEqual(f.cycle().history.map(h=>h.action),['submit','request_changes','resubmit','approve']);
  assert.deepEqual([a.requests.length,b.requests.length,primary.prompts.length,backup.prompts.length],[2,3,0,1]);
  assert.equal(f.snapshot().messages.length,3);
  const [q,next,answer]=f.snapshot().messages;
  assert.equal(q.evidencePickup,undefined);
  assert.deepEqual(q.acknowledgedBy,[]);
  assert.equal(next.evidencePickup.by,backup.id);
  assert.deepEqual(next.acknowledgedBy,[backup.id]);
  assert.deepEqual([answer.from,answer.replyTo,answer.acknowledgedBy],[backup.id,next.id,[b.id]]);
  assert.equal(JSON.parse(answer.body).excerpt,f.reference.split('\n')[1]);
  assert.deepEqual(b.requests.map(r=>r.candidate),[fixed,fixed,corrected]);
  assert.deepEqual(b.requests[1].reviewEvidence.exchanges,[{question:f.question,answer:answer.body}]);
  assert.deepEqual(b.requests[2].reviewEvidence.exchanges,[]);
  assert.doesNotMatch(JSON.stringify([a.requests,b.requests[2]]),/OC-521|OC-999|reference\.txt/);
  assert.doesNotMatch(JSON.stringify([f.snapshot(),backup.prompts]),/OC-999/);
});

test('inference may outlast the pickup window without a second delivery',async t=>{
  const f=await start(t);
  const {b,primary,backup}=f;
  f.tick(59999);
  await primary.respond(async()=>{
    const [q]=f.snapshot().messages;
    assert.equal(q.evidencePickup.by,primary.id);
    assert.equal(q.evidencePickup.at,q.createdAt+59999);
    f.tick(60001);
    waiting(await b.step());
    await backup.respond();
    assert.equal(f.snapshot().messages.length,1);
    return {action:'cite',start:2,end:2};
  });
  b.answers.push(repair);
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal(f.snapshot().messages[0].evidenceClosed,undefined);
  assert.deepEqual([primary.prompts.length,backup.prompts.length,b.requests.length],[1,0,2]);
});

test('a primary that loses pickup to a concurrent reroute never dispatches',async t=>{
  const f=await start(t);
  f.tick(59999);
  f.store.onWrite=async state=>{
    if(!state.messages[0].evidencePickup)return;
    delete f.store.onWrite;
    f.tick(1);
    waiting(await f.b.step());
  };
  await f.primary.respond();
  rerouted(f,'timeout');
  assert.equal(f.primary.prompts.length,0);
  assert.deepEqual((await journal(f.primary)).turns,[]);
  assert.equal(f.snapshot().messages[0].evidencePickup,undefined);
  await f.backup.respond();
  assert.equal(f.backup.prompts.length,1);
  assert.equal(f.snapshot().messages.length,3);
});

test('the last unanswered offer closes quietly, even if both native listeners wake late',async t=>{
  const f=await start(t);
  f.tick(60000);
  waiting(await f.b.step());
  const next=rerouted(f,'timeout');
  f.tick(59999);
  waiting(await f.b.step());
  f.tick(1);
  await quietHold(f,'evidence_timeout');
  const before=f.store.revision;
  await f.primary.respond();
  await f.backup.respond();
  assert.equal(f.store.revision,before);
  assert.deepEqual([f.primary.prompts.length,f.backup.prompts.length],[0,0]);
  assert.equal(f.snapshot().messages.length,2);
  assert.deepEqual(f.snapshot().messages[1].evidenceClosed,{reason:'timeout',at:next.createdAt+60000,next:null});
});

for(const decline of [false,true])test('a source-bound refusal immediately tries a second file, then '+
  (decline?'holds on a second refusal':'uses only the verified alternate excerpt'),async t=>{
  const f=await start(t,{fallbackPath:'second.txt'});
  const {b,primary,backup,secondSource}=f;
  await primary.respond({action:'hold'});
  waiting(await b.step());
  const next=rerouted(f,'no_excerpt');
  const [q,refusal]=f.snapshot().messages;
  assert.equal(next.createdAt,q.createdAt);
  assert.equal(refusal.replyTo,q.id);
  assert.equal(JSON.parse(refusal.body).status,'no_excerpt');
  assert.deepEqual(refusal.acknowledgedBy,[b.id]);
  assert.doesNotMatch(JSON.stringify([q,next,primary.prompts]),/second\.txt|OC-772/);
  await backup.respond(decline?{action:'hold'}:undefined);
  assert.deepEqual([primary.prompts.length,backup.prompts.length,b.requests.length],[1,1,1]);
  assert.match(backup.prompts[0],/OC-772/);
  assert.doesNotMatch(backup.prompts[0],/OC-521|OC-999|no_excerpt/);
  const answer=f.snapshot().messages.at(-1);
  assert.equal(answer.replyTo,next.id);
  const expected={path:secondSource.path,base:b.config.base,sha256:hash(secondSource.content)};
  assert.deepEqual(JSON.parse(answer.body),decline?{...expected,status:'no_excerpt'}:
    {...expected,start:2,end:2,excerpt:secondSource.content.split('\n')[1]});
  if(decline)await quietHold(f,'no_supporting_excerpt');
  else {
    b.answers.push(repair);
    assert.equal((await b.step()).reason,'changes_requested');
    assert.deepEqual(b.requests[1].reviewEvidence.exchanges,[{question:f.question,answer:answer.body}]);
  }
  assert.equal(f.snapshot().messages.length,4);
  assert.deepEqual(f.snapshot().messages.at(-1).acknowledgedBy,[b.id]);
});

test('revoking the backup closes an expired offer without recruiting a newly approved contact',async t=>{
  const f=await start(t);
  await f.b.revoke(f.backup);
  await f.addExpert('Late');
  f.tick(60000);
  await quietHold(f,'evidence_timeout');
  assert.equal(f.snapshot().messages.length,1);
  const [q]=f.snapshot().messages;
  assert.deepEqual(q.evidenceClosed,{reason:'timeout',at:q.createdAt+60000,next:null});
});

test('a valid alternate quote cannot hide a changed pickup on the earlier refusal',async t=>{
  const f=await start(t,{fallbackPath:'second.txt'});
  await f.primary.respond({action:'hold'});
  waiting(await f.b.step());
  await f.backup.respond();
  const messages=f.snapshot().messages;
  assert.equal(messages.length,4);
  assert.match(messages.at(-1).body,/OC-772/);
  messages[0].evidencePickup.id=randomUUID();
  f.store.revision++;
  const before=structuredClone(f.snapshot());
  f.b.answers.push(approved);
  const result=await f.b.step();
  assert.deepEqual([result.status,result.reason,result.turns],['held','consultation_conflict',1]);
  assert.equal(f.b.requests.length,1);
  assert.deepEqual(f.snapshot(),before);
  assert.deepEqual(messages.at(-1).acknowledgedBy,[]);
});

test('uncertain reroute, pickup and reply writes reconcile without duplicate deliveries or model turns',async t=>{
  const f=await start(t,{v2:false});
  const {b,backup,store}=f;
  f.tick(60000);
  const losses=[];
  store.afterWrite=state=>{
    const next=state.messages[1];
    if(!next)return;
    const effect=state.messages.length===3?'answer':next.evidencePickup?'pickup':'reroute';
    if(losses.includes(effect))return;
    losses.push(effect);
    throw Object.assign(new Error('Lost '+effect+' response'),{uncertain:true});
  };
  await assert.rejects(b.step(),/Lost reroute response/);
  const next=rerouted(f,'timeout');
  const posted=store.revision;
  waiting(await b.step());
  assert.equal(store.revision,posted);
  await assert.rejects(backup.respond(),/Lost answer response/);
  assert.deepEqual(losses,['reroute','pickup','answer']);
  assert.equal((await journal(backup)).turns[0].status,'pending');
  b.answers.push(repair);
  assert.equal((await b.step()).reason,'changes_requested');
  const verdict=store.revision;
  await backup.respond();
  assert.equal(store.revision,verdict);
  assert.deepEqual([backup.prompts.length,b.requests.length],[1,2]);
  assert.equal(f.snapshot().messages.length,3);
  const [turn]=(await journal(backup)).turns;
  const answer=f.snapshot().messages.at(-1);
  assert.deepEqual([turn.status,turn.answerId,answer.replyTo],['sent',answer.id,next.id]);
});
