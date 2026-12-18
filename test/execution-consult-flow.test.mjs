import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageExecution} from '../execute.mjs';
import {runListener} from '../listener.mjs';
import {openNative} from '../native-wake.mjs';
import {SEGMENT_BYTES} from '../segmented-storage.mjs';
import {manageNative} from '../wake.mjs';
import {fixture,source,fixed,proposal,approved,change} from './helpers/execution-fixture.mjs';

const exchanges=[
  {question:'Should the new count be numeric?',answer:'Yes, use a number.'},
  {question:'Which existing label should be preserved?',answer:'Keep demo.'},
];
async function setup(t,room,maxQuestions,{v2=false}={}) {
  const f=await fixture(t,{room,crossOwner:room,auto:false,consultant:true,turns:maxQuestions+1,v2});
  const {a,b,consultant}=f;
  a.config.consultation={peerId:consultant.id,maxQuestions};
  await a.authorize();
  await b.authorize();
  for(const {question} of exchanges.slice(0,maxQuestions))a.answers.push({action:'ask',summary:question});
  a.answers.push(proposal(fixed));
  b.answers.push(approved);
  return f;
}

function waiting(f,n) {
  assert.equal(f.a.requests.length,n);
  assert.equal(f.b.requests.length,0);
  assert.equal(f.task().status,'in_progress');
  assert.equal(f.cycle(),undefined);
  assert.equal(f.store.state.claims.length,0);
  assert.ok(!f.store.state.workerRuns.some(r=>r.status==='running'));
}

async function completed(f,result,n) {
  const {a,b}=f;
  assert.equal(result.status,'completed',result.reason);
  assert.equal(result.reason,'proposal_approved');
  assert.equal(result.turns,n+1);
  assert.equal(a.requests.length,n+1);
  for(let i=0;i<=n;i++) {
    const request=a.requests[i];
    assert.equal(request.consultation.canAsk,i<n);
    assert.deepEqual(request.consultation.exchanges,exchanges.slice(0,i));
    assert.deepEqual(request.task,a.requests[0].task);
    assert.equal(request.path,a.config.path);
    assert.equal(request.source,source);
    assert.deepEqual(request.checks,a.config.checks);
  }
  assert.equal(b.requests.length,1);
  assert.equal(b.requests[0].candidate,fixed);
  assert.equal(b.requests[0].consultation,undefined);
  assert.equal(f.cycle().reviewerId,b.id);
  assert.equal(f.task().status,'completed');
  assert.equal(f.store.state.claims.length,0);
  const record=await f.record(a);
  const output=JSON.parse(await readFile(join(a.directory,'execution',record.id+'.approved.json'),'utf8'));
  assert.equal(output.content,fixed);
  assert.equal(f.git('status','--porcelain'),'');
  const revision=f.store.revision;
  assert.equal((await a.step()).status,'completed');
  assert.equal(f.store.revision,revision);
  assert.equal(a.requests.length,n+1);
}

test('a restarted builder consumes just the linked answer and leaves another discussion with the same peer untouched',async t=>{
  const f=await setup(t,false,1);
  const {a,b,consultant:c}=f;
  const once=()=>manageExecution(['once'],a.options);
  assert.equal((await once()).reason,'accepted');
  assert.equal((await once()).reason,'awaiting_answer');
  waiting(f,1);
  const [q]=f.snapshot().messages;
  assert.deepEqual([q.kind,q.from,q.to,q.body],['question',a.id,c.id,exchanges[0].question]);
  const other=await a.box.send({agent_id:a.id,to:c.id,kind:'question',body:'Another topic?',request_id:'unrelated'});
  const answer=(id,body)=>c.box.send({agent_id:c.id,to:a.id,kind:'answer',body,
    request_id:'wake-reply-'+id,reply_to:id});
  await answer(other.id,'Unrelated private answer.');
  const snapshot=structuredClone(f.snapshot());
  for(let i=0;i<2;i++) {
    f.tick(15000);
    assert.equal((await once()).reason,'awaiting_answer');
    waiting(f,1);
  }
  assert.deepEqual(f.snapshot(),snapshot);
  const linked=await answer(q.id,exchanges[0].answer);
  await c.box.acknowledge({agent_id:c.id,message_id:q.id});
  assert.equal((await once()).reason,'review_requested');
  assert.deepEqual(f.snapshot().messages.slice(1,3),snapshot.messages.slice(1,3));
  assert.deepEqual(f.snapshot().messages.find(m=>m.id===linked.id).acknowledgedBy,[a.id]);
  assert.doesNotMatch(JSON.stringify(a.requests),/Another topic|Unrelated private/);
  assert.equal((await b.step()).reason,'review_approved');
  await completed(f,await once(),1);
});

test('a requested revision keeps the answer and reviewer feedback but closes consultation despite spare budget',async t=>{
  const f=await fixture(t,{room:false,auto:false,consultant:true,turns:4});
  const {a,b,consultant:c}=f;
  a.config.consultation={peerId:c.id,maxQuestions:2};
  await a.authorize();
  await b.authorize();
  const [exchange]=exchanges;
  a.answers.push({action:'ask',summary:exchange.question},proposal('{"count":2}\n'),proposal(fixed));
  b.answers.push(change,approved);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'awaiting_answer');
  const [q]=f.snapshot().messages;
  await c.box.send({agent_id:c.id,to:a.id,kind:'answer',body:exchange.answer,request_id:'advice',reply_to:q.id});
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(a.requests[1].consultation.canAsk,true);
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal((await a.step()).reason,'review_requested');
  assert.deepEqual(a.requests[2].consultation,{canAsk:false,exchanges:[exchange]});
  assert.equal(a.requests[2].feedback,change.summary);
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).reason,'proposal_approved');
  assert.equal(f.snapshot().messages.length,2);
  assert.equal(f.cycle().round,2);
  assert.ok(b.requests.every(r=>!Object.hasOwn(r,'consultation')));
});

test('a cross-account v2 room listener resumes twice after native answers and advances to independent review',
  {timeout:60000},async t=>{
  const f=await setup(t,true,2,{v2:true});
  const {a,b,consultant:c}=f;
  // Make the v2 encoder split the mailbox while keeping this room empty.
  for(let i=0;i<64;i++)await a.box.send({agent_id:a.id,to:b.id,kind:'question',
    body:'Unrelated discussion '+i+' '+ 'x'.repeat(3900),request_id:'other-'+i});
  const unrelated=structuredClone(f.store.state.messages);
  assert.ok(Buffer.byteLength(JSON.stringify(unrelated))>SEGMENT_BYTES);
  assert.deepEqual(f.snapshot().messages,[]);
  const {now}=a.options;
  t.mock.method(Date,'now',now);
  const roomId=a.config.roomId;
  const revision=async()=>({revision:f.store.revision.toString(16).padStart(40,'0')});
  c.options.store.probeRevision=revision;
  const options={...c.options,roomId,env:{AGENT_MAILBOX_REPO:f.store.repo}};
  await manageNative('configure',['--provider','claude','--peer',a.id,'--hours','1','--max-turns','2','--reply'],options);
  const replies=[], session=randomUUID();
  const invoke=async({sessionId,cwd,prompt})=>{
    if(!sessionId)t.after(()=>rmdir(cwd));
    assert.equal(sessionId,replies.length?session:undefined);
    const request=JSON.parse(prompt.split('\n').at(-1));
    const {question,answer}=exchanges[replies.length];
    assert.deepEqual(request,{kind:'question',context:{body:question}});
    replies.push(answer);
    return {text:JSON.stringify({action:'answer',text:answer}),sessionId:session};
  };
  const respond=()=>runListener({...options,once:true,emit:()=>{},
    openConsumer:context=>openNative(context,{now,invoke})});
  // Leave each question unanswered across repeated listener probes. The
  // builder must remain idle, then resume on the peer's next revision.
  let idleProbes=0;
  const start=now();
  a.options.store.probeRevision=async()=>{
    if(f.snapshot().messages.at(-1)?.kind==='question')idleProbes++;
    return revision();
  };
  const sleep=async ms=>{
    f.tick(ms);
    assert.ok(now()-start<240000,'listener did not resume on the changed revision');
    const question=f.snapshot().messages.at(-1);
    if(question?.kind==='question' && idleProbes>=2) {
      waiting(f,replies.length+1);
      assert.equal((await manageExecution(['status'],a.options)).reason,'awaiting_answer');
      assert.equal((await respond()).status,'checked');
      assert.equal(f.snapshot().messages.at(-1).replyTo,question.id);
      idleProbes=0;
    }
    if(f.cycle()?.phase==='awaiting_review')assert.equal((await b.step()).reason,'review_approved');
  };
  const result=await manageExecution(['listen'],{...a.options,sleep});
  await completed(f,result,2);
  assert.deepEqual(replies,exchanges.map(e=>e.answer));
  assert.equal(f.store.state.version,2);
  assert.deepEqual(f.store.state.messages,unrelated);
  const messages=f.snapshot().messages;
  assert.equal(messages.length,4);
  for(const [i,m] of messages.entries()) {
    const outgoing=i%2===0;
    assert.equal(m.kind,outgoing?'question':'answer');
    assert.equal(m.from,outgoing?a.id:c.id);
    assert.equal(m.to,outgoing?c.id:a.id);
    assert.equal(m.replyTo,i?messages[i-1].id:null);
    assert.equal(m.depth,i);
    assert.deepEqual(m.acknowledgedBy,[m.to]);
  }
});
