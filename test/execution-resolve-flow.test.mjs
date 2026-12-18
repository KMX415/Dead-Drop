import assert from 'node:assert/strict';
import {readFile,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageExecution} from '../execute.mjs';
import {call} from '../tools.mjs';
import {fixture,fixed,proposal,change,approved} from './helpers/execution-fixture.mjs';

const advice={question:'What type should count use?',answer:'Use a number.'};
const answer='Keep demo unchanged, per private note Indigo-72.';
const ask=summary=>({action:'ask',summary});
const hold={action:'hold',summary:'Should the original label be preserved?'};
const once=p=>manageExecution(['once'],p.options);
const privateTextAbsent=value=>assert.ok(!JSON.stringify(value).includes('Indigo-72'));

async function paused(t,reason,{room=false,turns=4}={}) {
  const f=await fixture(t,{room,crossOwner:room,v2:room,turns,auto:false,consultant:true});
  const {a,b,consultant:c}=f;
  a.config.consultation={peerId:c.id,maxQuestions:reason==='question_budget'?1:2};
  await a.authorize();
  await b.authorize();
  assert.equal((await once(a)).reason,'accepted');
  if(reason!=='provider_requested_decision') {
    a.answers.push(ask(advice.question));
    assert.equal((await once(a)).reason,'awaiting_answer');
    const [q]=f.snapshot().messages;
    const peer={agent_id:c.id,...(room && {room_id:a.config.roomId})};
    await call(c.box,'send_message',{...peer,to:a.id,kind:'answer',body:advice.answer,
      request_id:'wake-reply-'+q.id,reply_to:q.id});
    await call(c.box,'acknowledge_message',{...peer,message_id:q.id});
  }
  const decision=reason==='provider_requested_decision'?hold:
    ask(reason==='question_budget'?hold.summary:'What TYPE should count use?');
  a.answers.push(decision);
  const result=await once(a);
  assert.equal(result.status,'held');
  assert.equal(result.reason,reason);
  assert.equal(f.store.state.claims.length,0);
  assert.equal(f.cycle(),undefined);
  const file=join(a.directory,'clarification.json');
  await writeFile(file,JSON.stringify({answer}));
  return {...f,file,question:decision.summary,resolve:['resolve','--input',file]};
}

async function recordAnswer(f) {
  const {a,b,store,resolve}=f;
  const held=await f.record(a);
  const before=structuredClone(store.state), revision=store.revision;
  const preview=await manageExecution(resolve,a.options);
  assert.match(preview.confirm,/^[a-f0-9]{64}$/);
  assert.equal(preview.untrustedSummary,f.question);
  assert.equal(preview.answer,answer);
  assert.equal(preview.remainingTurns,held.config.maxTurns-held.turns);
  assert.equal(preview.reviewerId,b.id);
  for(const field of ['repo','taskId','roomId','path','base','provider','expiresAt']) {
    assert.equal(preview[field],held.config[field]);
  }
  assert.deepEqual(await f.record(a),held);
  const recorded=await manageExecution([...resolve,'--confirm',preview.confirm],a.options);
  assert.equal(recorded.status,'waiting');
  assert.equal(recorded.reason,'decision_recorded');
  privateTextAbsent(recorded);
  const status=await manageExecution(['status'],a.options);
  privateTextAbsent(status);
  assert.equal(status.turns,held.turns);
  assert.equal(status.maxTurns,held.config.maxTurns);
  assert.equal(status.questions,held.questions?.length??0);
  const job=await f.record(a);
  assert.equal(job.id,held.id);
  assert.equal(job.reviewerId,b.id);
  assert.deepEqual(job.config,held.config);
  assert.deepEqual(job.questions,held.questions);
  assert.equal(store.revision,revision);
  assert.deepEqual(store.state,before);
  assert.equal(a.requests.length,held.turns);
  assert.equal(b.requests.length,0);
  return preview.confirm;
}

test('a restarted room listener uses the clarification, preserves advice and finishes the original review',async t=>{
  const f=await paused(t,'question_budget',{room:true});
  const {a,b,store}=f;
  const messages=structuredClone(f.snapshot().messages);
  assert.equal(store.state.version,2);
  assert.notEqual(a.login,b.login);
  assert.equal(messages.length,2);
  assert.deepEqual(messages[1].acknowledgedBy,[a.id]);
  await recordAnswer(f);
  await unlink(f.file); // Only the confirmed local record survives the restart.
  f.tick(30000);
  a.answers.push(proposal('{"count":2}\n'),proposal(fixed));
  b.answers.push(change,approved);
  const probeRevision=async()=>({revision:store.revision.toString(16).padStart(40,'0')});
  const started=a.options.now();
  const sleep=async ms=>{
    f.tick(ms);
    assert.ok(a.options.now()-started<120000,'listener did not complete');
    if(f.cycle()?.phase==='awaiting_review')await once(b);
  };
  const result=await manageExecution(['listen'],{...a.options,store:{...a.options.store,probeRevision},sleep});
  assert.equal(result.reason,'proposal_approved');
  assert.equal(result.turns,4);
  assert.equal(result.round,2);
  assert.equal(a.requests.length,4);
  assert.deepEqual(a.requests[2].operatorDecision,{question:f.question,answer});
  assert.deepEqual(a.requests[2].consultation,{canAsk:false,exchanges:[advice]});
  assert.deepEqual(a.requests[2].task,a.requests[0].task);
  assert.equal(a.requests[3].feedback,change.summary);
  assert.equal(a.requests[3].operatorDecision,undefined);
  privateTextAbsent(a.requests[3]);
  assert.equal(b.requests.length,2);
  assert.ok(b.requests.every(request=>!Object.hasOwn(request,'operatorDecision')));
  privateTextAbsent(b.requests);
  privateTextAbsent(store.state);
  privateTextAbsent(await manageExecution(['status'],a.options));
  assert.equal(f.cycle().reviewerId,b.id);
  assert.deepEqual(f.cycle().history.map(h=>h.action),['submit','request_changes','resubmit','approve']);
  assert.deepEqual(f.snapshot().messages,messages);
  assert.deepEqual(store.state.messages,[]);
  assert.equal(store.state.claims.length,0);
  assert.equal(f.task().status,'completed');
  const output=JSON.parse(await readFile(join(a.directory,result.output.slice('runtime/'.length)),'utf8'));
  assert.equal(output.content,fixed);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a direct request for a decision can resume without contacting a peer or skipping review',async t=>{
  const f=await paused(t,'provider_requested_decision');
  const {a,b}=f;
  await recordAnswer(f);
  a.answers.push(proposal(fixed));
  b.answers.push(approved);
  assert.equal((await once(a)).reason,'review_requested');
  assert.equal(f.task().status,'in_progress');
  assert.deepEqual(a.requests[1].operatorDecision,{question:hold.summary,answer});
  assert.deepEqual(a.requests[1].consultation,{canAsk:false,exchanges:[]});
  assert.equal((await once(b)).reason,'review_approved');
  assert.equal((await once(a)).reason,'proposal_approved');
  assert.equal(a.requests.length,2);
  assert.equal(f.snapshot().messages.length,0);
  privateTextAbsent(f.store.state);
  privateTextAbsent(b.requests);
});

for(const next of [hold,ask('Should the label be capitalized?')]) {
  test('one clarification closes further escalation after a repeated question, even with spare turns: '+next.action,async t=>{
    const f=await paused(t,'repeated_question',{turns:5});
    const {a,store,resolve}=f;
    const confirm=await recordAnswer(f);
    a.answers.push(next);
    const status=await once(a);
    assert.equal(status.status,'held');
    assert.equal(status.turns,3);
    assert.equal(a.requests[2].consultation.canAsk,false);
    assert.deepEqual(a.requests[2].operatorDecision,{question:f.question,answer});
    const revision=store.revision;
    await assert.rejects(manageExecution(resolve,a.options),/cannot be resumed/);
    await assert.rejects(manageExecution([...resolve,'--confirm',confirm],a.options),/cannot be resumed|decision changed/);
    assert.equal((await once(a)).status,'held');
    assert.equal(a.requests.length,3);
    assert.equal(store.revision,revision);
    assert.equal(store.state.messages.length,2);
    assert.equal(store.state.claims.length,0);
    privateTextAbsent(store.state);
  });
}

test('an exhausted builder cannot use a decision to gain another model turn',async t=>{
  const f=await paused(t,'question_budget',{turns:2});
  const revision=f.store.revision;
  await assert.rejects(manageExecution(f.resolve,f.a.options),/cannot be resumed/);
  assert.equal((await once(f.a)).status,'held');
  assert.equal(f.a.requests.length,2);
  assert.equal(f.store.revision,revision);
});
