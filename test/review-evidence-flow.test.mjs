import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {manageContacts} from '../contacts.mjs';
import {runDecisions} from '../decision-inbox.mjs';
import {manageExecution} from '../execute.mjs';
import {stopExecution} from '../execution.mjs';
import {call} from '../tools.mjs';
import {fixture,proposal,approved,change,fixed} from './helpers/execution-fixture.mjs';

const ask={action:'ask',summary:'What is the reference count for the demo profile?'};
const fact='The reference count is 2.';
const blocked={action:'hold',summary:'The private record is insufficient.'};
const brief=async p=>JSON.parse(await runDecisions(['brief','--json'],p.options));

async function ready(t,{room=false,turns=3,rounds=2}={}) {
  const f=await fixture(t,{room,v2:room,crossOwner:true,auto:false,consultant:true,turns,rounds});
  const {a,b,consultant:c}=f;
  await manageContacts(['approve','--peer',c.id,'--alias','Reference','--kind','question',
    '--path',b.config.path,'--delegate','false','--wake','true','--expires-at',b.config.expiresAt],b.options);
  b.config.evidencePeer=c.id;
  await a.authorize();
  await b.authorize();
  a.answers.push(proposal(fixed));
  assert.equal((await b.step()).reason,'awaiting_submission');
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  const reply=(body=fact,id=f.snapshot().messages.at(-1).id)=>call(c.box,'send_message',{
    agent_id:c.id,to:b.id,kind:'answer',body,request_id:randomUUID(),reply_to:id,
    ...(room && {room_id:b.config.roomId})});
  return {...f,reply};
}
async function waiting(t,options) {
  const f=await ready(t,options);
  f.b.answers.push(ask);
  const status=await f.b.step();
  assert.equal(status.reason,'awaiting_answer');
  assert.deepEqual([status.questions,status.maxQuestions,status.turns,status.round],[1,1,1,0]);
  return f;
}
function loseResponse(store,when) {
  store.afterWrite=state=>{
    if(when(state)) {
      delete store.afterWrite;
      throw Object.assign(new Error('Lost response'),{uncertain:true});
    }
  };
}

test('a reviewer can decide immediately without asking or spending a second turn',async t=>{
  const {a,b,snapshot}=await ready(t);
  b.answers.push(approved);
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).reason,'proposal_approved');
  assert.deepEqual(b.requests[0].reviewEvidence,{canAsk:true,exchanges:[]});
  assert.equal(b.requests.length,1);
  assert.equal(snapshot().messages.length,0);
});

test('one linked fact survives lost question and approval responses without another send, model call or verdict',async t=>{
  const {a,b,consultant:c,store,snapshot,reply,cycle}=await ready(t);
  const original=structuredClone(cycle());
  b.answers.push(ask,approved);
  loseResponse(store,s=>s.messages.length===1);
  await assert.rejects(b.step(),/Lost response/);
  const revision=store.revision;
  assert.equal((await b.step()).reason,'awaiting_answer');
  assert.equal(store.revision,revision);
  const [q]=snapshot().messages;
  assert.deepEqual([q.from,q.to,q.body,q.kind,q.replyTo],[b.id,c.id,ask.summary,'question',null]);
  const other=await b.box.send({agent_id:b.id,to:c.id,kind:'question',body:'Different topic?',request_id:'another'});
  await reply('Unrelated fact',other.id);
  const before=structuredClone(snapshot());
  for(let i=0;i<2;i++) {
    assert.equal((await b.step()).reason,'awaiting_answer');
    assert.equal((await a.step()).reason,'awaiting_verdict');
    assert.equal((await brief(a)).pending[0].reviewerReportedHold,undefined);
  }
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(cycle(),original);
  assert.equal(b.requests.length,1);
  const linked=await reply(fact,q.id);
  loseResponse(store,s=>s.reviewCycles[0].phase==='approved');
  await assert.rejects(b.step(),/Lost response/);
  assert.equal((await a.step()).reason,'proposal_approved');
  const finished=store.revision;
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal(store.revision,finished);
  assert.deepEqual(b.requests[1].reviewEvidence,{canAsk:false,exchanges:[{question:q.body,answer:fact}]});
  assert.equal(b.requests[1].candidate,fixed);
  assert.equal(b.requests[1].consultation,undefined);
  assert.doesNotMatch(JSON.stringify(b.requests),/Unrelated fact/);
  assert.equal(cycle().history.length,2);
  assert.equal(snapshot().messages.length,4);
  assert.deepEqual(snapshot().messages.at(-1).acknowledgedBy,[b.id]);
  assert.equal(snapshot().messages.at(-1).id,linked.id);
  assert.deepEqual(snapshot().messages[2].acknowledgedBy,[]);
  assert.deepEqual([a.requests.length,b.requests.length,store.state.workerRuns.length],[1,2,3]);
});

test('an unhelpful answer can still leave a quiet, visible hold on the exact proposal',async t=>{
  const {a,b,reply,cycle,store}=await waiting(t,{room:true,turns:2});
  await reply('No reference data is available.');
  b.answers.push(blocked);
  assert.equal((await b.step()).reason,'provider_requested_decision');
  assert.equal(cycle().phase,'awaiting_review');
  assert.equal((await a.step()).reason,'awaiting_verdict');
  const report=await brief(a);
  assert.equal(report.pending[0].reviewerReportedHold,true);
  assert.deepEqual(report.decisions,[]);
  assert.doesNotMatch(JSON.stringify(report),/reference|private|insufficient/i);
  assert.deepEqual(await manageExecution(['alerts'],b.options),{desktop:false,status:'none'});
  assert.equal((await manageExecution(['decision'],b.options)).untrustedSummary,blocked.summary);
  assert.equal(store.state.messages.length,0);
  assert.equal(store.state.claims.length,0);
});

test('a change request spends the question for the entire job and keeps it out of the revised review',async t=>{
  const {a,b,reply,cycle,snapshot}=await waiting(t,{turns:4});
  await reply();
  b.answers.push(change,approved);
  assert.equal((await b.step()).reason,'changes_requested');
  a.answers.push(proposal('{"label":"demo","count":2}\n'));
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal(cycle().round,2);
  assert.deepEqual(b.requests[2].reviewEvidence,{canAsk:false,exchanges:[]});
  assert.equal(b.requests[2].previousReview.summary,change.summary);
  assert.ok(!JSON.stringify(b.requests[2]).includes(fact));
  assert.equal(snapshot().messages.length,2);
  assert.equal((await a.step()).reason,'proposal_approved');
});

test('a consumed fact stays retired across three review rounds',async t=>{
  const {a,b,reply,cycle,snapshot}=await waiting(t,{turns:4,rounds:3});
  await reply();
  b.answers.push(change,change,approved);
  a.answers.push(proposal('{"label":"demo","count":2}\n'),proposal('{"count": 2, "label": "demo"}\n'));
  for(let round=1;round<=2;round++){
    assert.equal((await b.step()).reason,'changes_requested');
    assert.equal((await a.step()).reason,'review_requested');
  }
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).reason,'proposal_approved');
  assert.equal(cycle().round,3);
  assert.equal(snapshot().messages.length,2);
  for(const request of b.requests.slice(2))assert.deepEqual(request.reviewEvidence,{canAsk:false,exchanges:[]});
});

test('a second question is held locally, even with spare turns',async t=>{
  const {a,b,reply,cycle,snapshot}=await waiting(t,{turns:5});
  await reply();
  b.answers.push({action:'ask',summary:'What other information is there?'});
  assert.equal((await b.step()).reason,'question_budget');
  assert.equal(snapshot().messages.length,2);
  assert.deepEqual(snapshot().messages[1].acknowledgedBy,[b.id]);
  assert.equal(cycle().phase,'awaiting_review');
  assert.equal((await a.step()).reason,'awaiting_verdict');
  assert.equal((await brief(a)).pending[0].reviewerReportedHold,true);
});

test('a reviewer may use the question in a later round if it was never spent',async t=>{
  const {a,b,reply,cycle}=await ready(t,{turns:3,room:true});
  b.answers.push(change,ask,approved);
  assert.equal((await b.step()).reason,'changes_requested');
  a.answers.push(proposal('{"label":"demo","count":2}\n'));
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'awaiting_answer');
  await reply();
  assert.equal((await b.step()).reason,'review_approved');
  assert.deepEqual(b.requests[2].reviewEvidence,{canAsk:false,exchanges:[{question:ask.summary,answer:fact}]});
  assert.equal(b.requests[2].candidate,'{"label":"demo","count":2}\n');
  assert.equal(cycle().round,2);
  assert.equal((await a.step()).reason,'proposal_approved');
});

for(const [name,mutate,reason] of [
  ['revoked contact',f=>f.b.revoke(f.consultant),'operator_review_required'],
  ['changed submission',f=>{f.cycle().history[0].artifacts[1]+='a';},'consultation_conflict'],
  ['altered question',f=>{f.snapshot().messages[0].body='Different question';},'consultation_conflict'],
  ['competing reply',f=>{
    const m=f.snapshot().messages[1];
    f.snapshot().messages.push({...m,sequence:m.sequence+1,id:randomUUID(),requestId:randomUUID()});
  },'consultation_conflict'],
  ['wrong sender',f=>{f.snapshot().messages[1].from=f.a.id;},'consultation_conflict'],
  ['answer consumed elsewhere',f=>{f.snapshot().messages[1].acknowledgedBy=[f.b.id];},'consultation_conflict'],
  ['deadline',f=>f.tick(3600001),'deadline'],
  ['stopped reviewer',f=>stopExecution(f.b.directory),'operator_stop'],
])test('a linked answer does not restart the reviewer after '+name,async t=>{
  const f=await waiting(t);
  await f.reply();
  await mutate(f);
  const before=structuredClone(f.snapshot());
  assert.equal((await f.b.step()).reason,reason);
  assert.deepEqual(f.snapshot(),before);
  assert.equal(f.b.requests.length,1);
  assert.equal(f.cycle().phase,'awaiting_review');
});
