import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {manageExecution} from '../execute.mjs';
import {fixture,fixed,proposal,approved} from './helpers/execution-fixture.mjs';

const ask=(summary='What number should count contain?')=>({action:'ask',summary});
const lost=()=>Object.assign(new Error('Lost response'),{status:503});

async function ready(t,maxQuestions=1) {
  const f=await fixture(t,{consultant:true,auto:false,room:false,crossOwner:true,turns:4});
  const {a,b,consultant}=f;
  a.config.consultation={peerId:consultant.id,maxQuestions};
  await a.authorize();
  await b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push(ask());
  return f;
}
async function waiting(t,maxQuestions) {
  const f=await ready(t,maxQuestions);
  assert.equal((await f.a.step()).reason,'awaiting_answer');
  assert.equal(f.store.state.claims.length,0);
  return f;
}
async function respond(f,body='Keep the label. Set count to 2.',peer=f.consultant) {
  const q=f.snapshot().messages.findLast(m=>m.kind==='question');
  return peer.box.send({agent_id:peer.id,to:f.a.id,kind:'answer',body,request_id:randomUUID(),reply_to:q.id});
}
function interrupt(f,predicate) {
  f.store.afterWrite=state=>{
    if(predicate(state)) {
      delete f.store.afterWrite;
      throw lost();
    }
  };
}

test('lost question and proposal receipts resume exactly once, including claim release and answer receipt',async t=>{
  const f=await ready(t);
  const {a,b,store}=f;
  interrupt(f,s=>s.messages.length===1);
  await assert.rejects(a.step(),/Lost response/);
  const afterQuestion=store.revision;
  assert.equal((await a.step()).reason,'awaiting_answer');
  assert.equal(store.revision,afterQuestion);
  assert.equal(a.requests.length,1);
  assert.equal(store.state.claims.length,0);
  const linked=await respond(f);
  a.answers.push(proposal(fixed));
  interrupt(f,s=>s.reviewCycles?.length);
  await assert.rejects(a.step(),/Lost response/);
  assert.equal(store.state.claims.length,0);
  const afterProposal=store.revision;
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(store.revision,afterProposal);
  assert.equal(a.requests.length,2);
  assert.equal(f.snapshot().messages.length,2);
  assert.equal(f.snapshot().messages[1].id,linked.id);
  assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[a.id]);
  b.answers.push(approved);
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).status,'completed');
});

test('a lost send with a changed question receipt is held rather than trusted or resent',async t=>{
  const f=await ready(t);
  interrupt(f,s=>s.messages.length===1);
  await assert.rejects(f.a.step(),/Lost response/);
  f.store.state.workerRuns.at(-1).resultEvidence[1]='a'.repeat(64);
  const before=structuredClone(f.snapshot());
  assert.equal((await f.a.step()).reason,'consultation_conflict');
  assert.equal(f.a.requests.length,1);
  assert.deepEqual(f.snapshot(),before);
});

test('repair keeps the peer answer, failed candidate and validation feedback in the original budget',async t=>{
  const f=await waiting(t,2);
  const reply=await respond(f);
  const bad='{"count":3,"label":"demo"}\n';
  f.a.answers.push(proposal(bad),ask('Which type?'));
  assert.equal((await f.a.step()).reason,'repair_validation');
  assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[f.a.id]);
  assert.equal((await f.a.step()).reason,'awaiting_answer');
  assert.equal(f.snapshot().messages[2].replyTo,reply.id);
  await respond(f,'Numeric.');
  f.a.answers.push(proposal(fixed));
  assert.equal((await f.a.step()).reason,'review_requested');
  const last=f.a.requests.at(-1);
  assert.equal(last.candidate,bad);
  assert.ok(last.feedback);
  assert.equal(last.consultation.canAsk,false);
  assert.deepEqual(last.consultation.exchanges.map(e=>e.answer),[reply.body,'Numeric.']);
  assert.equal(f.a.requests.length,4);
  assert.equal(f.snapshot().messages.length,4);
});

test('a mismatched proposal run status cannot prove delivery after a lost response',async t=>{
  const f=await waiting(t);
  await respond(f);
  f.a.answers.push(proposal(fixed));
  interrupt(f,s=>s.reviewCycles?.length);
  await assert.rejects(f.a.step(),/Lost response/);
  f.store.state.workerRuns.at(-1).status='failed';
  const before=structuredClone(f.snapshot());
  assert.equal((await f.a.step()).status,'held');
  assert.equal(f.a.requests.length,2);
  assert.deepEqual(f.snapshot(),before);
});

test('a slightly ahead peer clock waits without spending a turn, then permits a full multibyte answer',async t=>{
  const f=await waiting(t);
  const text='語'.repeat(4000);
  await respond(f,text);
  f.snapshot().messages[1].createdAt+=2000;
  const before=f.store.revision;
  assert.equal((await f.a.step()).reason,'awaiting_answer');
  assert.equal(f.store.revision,before);
  assert.equal(f.a.requests.length,1);
  f.tick(2000);
  f.a.answers.push(proposal(fixed));
  assert.equal((await f.a.step()).reason,'review_requested');
  assert.equal(f.a.requests[1].consultation.exchanges[0].answer,text);
});

test('a conflict while delivering a follow-up retries just the write and consumes only the matching reply',async t=>{
  const f=await waiting(t,2);
  const {a,store}=f;
  const first=await respond(f);
  let collisions=0;
  store.onWrite=state=>{
    if (state.messages.length===3 && !collisions++) store.revision++;
  };
  a.answers.push(ask('Must count be a number or a string?'));
  assert.equal((await a.step()).reason,'awaiting_answer');
  assert.equal(collisions,2);
  assert.equal(a.requests.length,2);
  assert.equal(store.state.messages.length,3);
  assert.equal(store.state.messages[2].replyTo,first.id);
  assert.deepEqual(store.state.messages[1].acknowledgedBy,[a.id]);
  assert.equal(store.state.claims.length,0);
  const before=store.revision;
  assert.equal((await a.step()).reason,'awaiting_answer');
  assert.equal(store.revision,before);
  await respond(f,'Numeric.');
  a.answers.push(proposal(fixed));
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(a.requests.length,3);
});

for(const [name,disturb] of Object.entries({
  'wrong worker': async f=>{
    await assert.rejects(respond(f,'Answer from another worker',f.b),/Reply target/);
    await respond(f);
    f.snapshot().messages.at(-1).from=f.b.id;
  },
  'existing follow-up': async f=>{
    const reply=await respond(f);
    await f.a.box.send({agent_id:f.a.id,to:f.consultant.id,kind:'question',body:'Which type?',
      request_id:'manual-follow-up',reply_to:reply.id});
  },
  'ambiguous replies': async f=>{await respond(f);await respond(f);},
  'future-dated answer': async f=>{await respond(f);f.snapshot().messages[1].createdAt+=30001;},
  'changed question': f=>{f.snapshot().messages[0].body='Different question';},
  'secret-like answer': f=>respond(f,'password=synthetic-test-data'),
  'unrelated receipt': async f=>{const m=await respond(f);await f.a.box.acknowledge({agent_id:f.a.id,message_id:m.id});},
  'stale task': async f=>{
    await f.a.box.updateTask({agent_id:f.a.id,task_id:f.task().id,action:'progress',expected_revision:f.task().revision,
      request_id:'unrelated-progress',summary:'Concurrent task edit'});
    await respond(f);
  },
})) {
  test(name+' prevents resumption and leaves the mailbox unchanged',async t=>{
    const f=await waiting(t);
    await disturb(f);
    const before=structuredClone(f.snapshot());
    const status=await f.a.step();
    assert.equal(status.status,'held');
    assert.equal(status.reason,'consultation_conflict');
    assert.equal(f.a.requests.length,1);
    assert.deepEqual(f.snapshot(),before);
  });
}

test('expired authority and revocation both stop a waiting worker before sharing the answer',async t=>{
  for(const revoked of [true,false]) {
    const f=await waiting(t);
    await respond(f);
    if(revoked)await f.a.revoke(f.consultant);
    else f.tick(3600001);
    const status=await f.a.step();
    assert.equal(status.status,revoked?'held':'expired');
    const detail=await manageExecution(['decision'],f.a.options);
    assert.ok(detail.next);
    assert.equal(detail.untrustedSummary,undefined);
    assert.equal(f.a.requests.length,1);
    assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[]);
  }
});

test('a changed answer between reservation and dispatch cannot reach the provider',async t=>{
  const f=await waiting(t);
  await respond(f);
  f.store.afterWrite=state=>{
    if(state.claims.length) {
      delete f.store.afterWrite;
      f.snapshot().messages.at(-1).body='Different answer';
      f.store.revision++;
    }
  };
  f.a.answers.push(proposal(fixed));
  const status=await f.a.step();
  assert.equal(status.status,'held');
  assert.equal(status.reason,'consultation_conflict');
  assert.equal(f.a.requests.length,1);
  assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[]);
  assert.equal(f.cycle(),undefined);
});

test('a second consumer winning the follow-up race prevents a retry from posting a duplicate',async t=>{
  const f=await waiting(t,2);
  const reply=await respond(f);
  f.store.onWrite=async state=>{
    if(state.messages.length!==3)return;
    delete f.store.onWrite;
    await f.a.box.send({agent_id:f.a.id,to:f.consultant.id,kind:'question',body:'Which type?',
      request_id:'other-consumer',reply_to:reply.id});
  };
  f.a.answers.push(ask('Which type?'));
  assert.equal((await f.a.step()).reason,'consultation_conflict');
  assert.equal(f.a.requests.length,2);
  assert.equal(f.snapshot().messages.length,3);
  assert.equal(f.snapshot().messages[2].requestId,'other-consumer');
  assert.deepEqual(f.snapshot().messages[1].acknowledgedBy,[]);
});

test('a lost follow-up receipt is reconciled without sending another question',async t=>{
  const f=await waiting(t,2);
  await respond(f);
  f.a.answers.push(ask('Which type?'));
  interrupt(f,s=>s.messages.length===3);
  await assert.rejects(f.a.step(),/Lost response/);
  const before=f.store.revision;
  assert.equal((await f.a.step()).reason,'awaiting_answer');
  assert.equal(f.store.revision,before);
  assert.equal(f.a.requests.length,2);
  assert.equal(f.snapshot().messages.length,3);
  await respond(f,'Numeric.');
  f.a.answers.push(proposal(fixed));
  assert.equal((await f.a.step()).reason,'review_requested');
});

for(const [limit,next,reason] of [[1,ask('Which type?'),'question_budget'],
  [2,ask('WHAT number   should count contain?'),'repeated_question'],
  [2,{action:'hold',summary:'Need the operator to choose the units.'},'provider_requested_decision']]) {
  test(reason+' escalates once, releases the claim, and never posts an extra question',async t=>{
    const f=await waiting(t,limit);
    await respond(f);
    f.a.answers.push(next);
    const status=await f.a.step();
    assert.equal(status.status,'held');
    assert.equal(status.reason,reason);
    assert.equal(status.questions,1);
    const summary=await manageExecution(['status'],f.a.options);
    assert.equal(summary.questions,1);
    assert.equal(summary.maxQuestions,limit);
    assert.ok(!JSON.stringify(summary).includes(next.summary));
    assert.equal((await f.record(f.a)).decision,next.summary);
    const offline={...f.a.options,store:{repo:f.store.repo}};
    const before=f.store.revision;
    const detail=await manageExecution(['decision'],offline);
    assert.equal(detail.reason,reason);
    assert.equal(detail.untrustedSummary,next.summary);
    assert.ok(detail.next);
    assert.equal(f.store.revision,before);
    assert.equal(f.snapshot().messages.length,2);
    assert.equal(f.store.state.claims.length,0);
    assert.equal((await f.a.step()).status,'held');
    assert.equal(f.a.requests.length,2);
  });
}

test('private decision inspection rejects restricted callers and hides altered or out-of-scope text',async t=>{
  const f=await waiting(t);
  const {a}=f;
  assert.equal((await manageExecution(['decision'],a.options)).untrustedSummary,undefined);
  await respond(f);
  a.answers.push({action:'hold',summary:'Need help choosing units.'});
  assert.equal((await a.step()).status,'held');
  await assert.rejects(manageExecution(['decision'],{...a.options,env:{DEAD_DROP_TOOLS:'restricted'}}),/restricted/);
  await assert.rejects(manageExecution(['decision','--max-questions','2'],a.options));
  const journal=await f.record(a);
  const file=join(a.directory,'execution',journal.id+'.json');
  for(const decision of ['password=synthetic-test-data','\u001b[2J', 'x'.repeat(501)]) {
    await writeFile(file,JSON.stringify({...journal,decision}));
    assert.equal((await manageExecution(['decision'],a.options)).untrustedSummary,undefined);
  }
  await writeFile(file,JSON.stringify(journal));
  await writeFile(join(a.directory,'mailbox-worker.json'),JSON.stringify({
    agentId:f.b.id,login:f.b.login,repo:f.store.repo}));
  assert.deepEqual(await manageExecution(['decision'],a.options),{status:'different_scope'});
});
