import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageContacts} from '../contacts.mjs';
import {manageExecution} from '../execute.mjs';
import {runListener} from '../listener.mjs';
import {openNative} from '../native-wake.mjs';
import {manageNative} from '../wake.mjs';
import {fixture,source,fixed,proposal,approved} from './helpers/execution-fixture.mjs';

test('a reviewer listener waits for one native peer reply and independently approves in a cross-owner v2 room',
  {timeout:60000},async t=>{
  const f=await fixture(t,{room:true,crossOwner:true,v2:true,auto:false,consultant:true,turns:2});
  const {a:builder,b:reviewer,consultant:peer,store}=f;
  const {now}=reviewer.options;
  t.mock.method(Date,'now',now);
  for(const [worker,other] of [[reviewer,peer],[peer,reviewer]]) {
    await manageContacts(['approve','--peer',other.id,'--alias','Evidence','--kind','question',
      '--path',reviewer.config.path,'--delegate','false','--wake','true',
      '--expires-at',reviewer.config.expiresAt],worker.options);
  }
  reviewer.config.evidencePeer=peer.id;
  await builder.authorize();
  await reviewer.authorize();
  // The same recipient has an outstanding question outside this room.
  await reviewer.box.send({agent_id:reviewer.id,to:peer.id,kind:'question',
    body:'Unrelated root discussion?',request_id:'root-question'});
  const original=structuredClone(store.state.messages);
  const question='What is the reference count for the example?',answer='The reference count is two.';
  builder.answers.push(proposal(fixed));
  reviewer.answers.push({action:'ask',summary:question},approved);

  const revision=async()=>({revision:store.revision.toString(16).padStart(40,'0')});
  let notices=0, probes=0, idleRevision;
  for(const worker of [builder,reviewer,peer]) {
    worker.options.desktopNotify=async()=>{notices++;return false;};
    worker.options.store.probeRevision=revision;
  }
  reviewer.options.store.probeRevision=async()=>{
    if(f.snapshot().messages.at(-1)?.kind==='question') {
      idleRevision??=store.revision;
      assert.equal(store.revision,idleRevision);
      probes++;
    }
    return revision();
  };
  const options={...peer.options,roomId:reviewer.config.roomId,env:{AGENT_MAILBOX_REPO:store.repo}};
  await manageNative('configure',['--provider','claude','--peer',reviewer.id,'--hours','1','--max-turns','1','--reply'],options);
  const requests=[];
  const invoke=async({sessionId,cwd,prompt})=>{
    t.after(()=>rmdir(cwd));
    assert.equal(sessionId,undefined);
    requests.push(JSON.parse(prompt.split('\n').at(-1)));
    return {text:JSON.stringify({action:'answer',text:answer}),sessionId:randomUUID()};
  };
  const started=now();
  const advance=ms=>{
    f.tick(ms);
    assert.ok(now()-started<240000,'listeners did not resume on the changed mailbox');
  };
  const waitForAnswer=async ms=>{
    advance(ms);
    if(probes<3 || f.snapshot().messages.at(-1)?.kind!=='question')return;
    assert.equal((await manageExecution(['status'],reviewer.options)).reason,'awaiting_answer');
    assert.deepEqual([builder.requests.length,reviewer.requests.length,requests.length],[1,1,0]);
    assert.equal(f.cycle().phase,'awaiting_review');
    const result=await runListener({...options,once:true,emit:()=>{},
      openConsumer:context=>openNative(context,{now,invoke})});
    assert.equal(result.status,'checked');
    // Even a delivered answer leaves the verdict to the independent reviewer.
    assert.equal(f.cycle().phase,'awaiting_review');
    assert.equal(f.snapshot().messages.at(-1).kind,'answer');
  };
  const result=await manageExecution(['listen'],{...builder.options,sleep:async ms=>{
    advance(ms);
    if(f.cycle()?.phase!=='awaiting_review')return;
    const review=await manageExecution(['listen'],{...reviewer.options,sleep:waitForAnswer});
    assert.deepEqual([review.reason,review.turns],['review_approved',2]);
  }});
  assert.deepEqual([result.reason,result.turns],['proposal_approved',1]);
  assert.equal(notices,0);
  for(const worker of [builder,reviewer]) {
    assert.equal((await manageExecution(['alerts'],worker.options)).status,'none');
  }
  assert.ok(probes>=3);
  assert.deepEqual(requests,[{kind:'question',context:{body:question}}]);
  assert.deepEqual(reviewer.requests.map(r=>r.reviewEvidence),[
    {canAsk:true,exchanges:[]},{canAsk:false,exchanges:[{question,answer}]},
  ]);
  assert.ok(reviewer.requests.every(r=>r.source===source && r.candidate===fixed));
  assert.equal(builder.requests.length,1);
  assert.equal(builder.requests[0].reviewEvidence,undefined);
  assert.equal(f.task().status,'completed');
  assert.deepEqual(f.cycle().history.map(h=>[h.actorId,h.action]),[[builder.id,'submit'],[reviewer.id,'approve']]);
  assert.equal(store.state.version,2);
  assert.deepEqual(store.state.messages,original);
  assert.equal(store.state.claims.length,0);
  assert.equal(f.snapshot().messages.length,2);
  const [q,a]=f.snapshot().messages;
  assert.deepEqual([q.from,q.to,q.body,q.replyTo,q.acknowledgedBy],[reviewer.id,peer.id,question,null,[peer.id]]);
  assert.deepEqual([a.from,a.to,a.body,a.replyTo,a.acknowledgedBy],[peer.id,reviewer.id,answer,q.id,[reviewer.id]]);
  const journal=await f.record(builder);
  const output=JSON.parse(await readFile(join(builder.directory,'execution',journal.id+'.approved.json'),'utf8'));
  assert.equal(output.content,fixed);
  assert.equal(f.git('status','--porcelain'),'');
});
