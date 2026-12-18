import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageContacts} from '../contacts.mjs';
import {manageConsultation} from '../consultation.mjs';
import {runListener} from '../listener.mjs';
import {listenerStatus,readJSON} from '../listener-state.mjs';
import {openNative} from '../native-wake.mjs';
import {runVerification} from '../verify-connection.mjs';
import {apply,fixture} from './helpers/connect-fixture.mjs';

// Follow the connection planner's actual actions through both receipts.
async function manual(f) {
  const [question]=await f.check('needs_question');
  await apply(f.a,question.actions[0]);
  const [,answer]=await f.check('waiting_for_answer');
  answer.actions[0].input.body='Reviewed the connection manually.';
  await apply(f.b,answer.actions[0]);
  const [a,b]=await f.check('waiting_for_receipts');
  await apply(f.a,a.actions[0]);
  await apply(f.b,b.actions[0]);
}

// Interleave the two foreground checks at their polling boundaries. The
// inviter resumes from its saved question after the recipient has answered.
async function automatic(f) {
  const args=['--invite',f.locator];
  const confirm=async worker=>{
    const preview=await runVerification(args,worker.options);
    assert.equal(preview.status,'preview');
    return sleep=>runVerification([...args,'--confirm',preview.confirmation],{...worker.options,sleep});
  };
  const ask=await confirm(f.a),answer=await confirm(f.b);
  const results=[];
  results.push(await ask(async()=>{
    results.push(await answer(async()=>{
      results.push(await ask(()=>assert.fail('unexpected poll')));
    }));
  }));
  assert.deepEqual(results.map(r=>r.status),['verified','verified','verified']);
}

for (const version of [1,2]) for (const reply of [false,true]) {
  const account=version===1?'alice':'bob';
  const mode=reply?'recipient reply':'inviter local note';
  test('verified peer to one native consultation on v'+version+' with '+mode,async t=>{
    const f=await fixture(t,version,account);
    await f.accept();
    if (version===1) await manual(f);
    else await automatic(f);
    await f.check('verified');
    f.advance();
    const [worker,peer]=reply?[f.b,f.a]:[f.a,f.b];
    const {directory,store,now}=worker.options;
    // The real foreground listener uses Date.now for the mailbox clock.
    t.mock.method(Date,'now',now);
    store.probeRevision=async()=>({revision:String(f.revision())});
    const options={...worker.options,env:{AGENT_MAILBOX_REPO:store.repo},availability:async()=>'available'};
    const other=await peer.box.join({label:'Other worker on peer account',task:'Separate work'});
    const send=(body,from=peer.id,kind='question')=>peer.box.send({
      agent_id:from,to:worker.id,kind,body,request_id:randomUUID(),
    });
    let deadline=f.snapshot().invitations[0].expiresAt;
    if (version===2) {
      deadline=now()+60000;
      await manageContacts(['approve','--peer',peer.id,'--alias','Reviewer','--kind','question',
        '--delegate','false','--wake','true','--expires-at',new Date(deadline).toISOString()],options);
    }
    const args=['--invite',f.locator,'--provider','codex',...(reply?['--reply']:[])];
    const files=await f.localFiles(),revision=f.revision();
    const preview=await manageConsultation('plan',args,options);
    assert.equal(preview.status,'preview');
    assert.equal(preview.workerId,worker.id);
    assert.equal(preview.peerId,peer.id);
    assert.equal(preview.reply,reply);
    assert.equal(preview.maxTurns,1);
    assert.equal(preview.modelCalled,false);
    assert.deepEqual(await f.localFiles(),files);
    assert.equal(f.revision(),revision);

    f.advance();
    await send('Queued before approval');
    f.advance();
    // Timestamps alone cannot tell this question apart from new arrivals.
    const queued=await send('Already present in the approval millisecond');
    const before=f.revision();
    const result=await manageConsultation('configure',[...args,'--confirm',preview.confirmation],options);
    assert.equal(result.status,'configured');
    assert.equal(result.modelCalled,false);
    assert.equal(result.monitoring,false);
    assert.equal(f.revision(),before);
    assert.equal((await listenerStatus(directory)).status,'stopped');
    const config=await readJSON(join(directory,'native-wake.json'));
    assert.deepEqual(config.peers,[peer.id]);
    assert.deepEqual(config.kinds,['question']);
    assert.equal(config.maxTurns,1);
    assert.equal(config.reply,reply);
    assert.equal(config.consultation.afterSequence,queued.sequence);
    assert.equal(config.consultation.requiresContacts,version===2);
    assert.equal(Date.parse(config.startsAt),now());
    assert.equal(Date.parse(config.expiresAt),deadline);
    const turns=async()=>(await readJSON(join(directory,'native-wake-state.json'))).turns;
    assert.deepEqual(await turns(),[]);

    const prompts=[];
    const invoke=async({provider,prompt,cwd})=>{
      t.after(()=>rmdir(cwd));
      assert.equal(provider,'codex');
      prompts.push(prompt);
      return {sessionId:randomUUID(),text:JSON.stringify({action:reply?'answer':'note',text:'Check the units.'})};
    };
    const once=(side=options)=>runListener({...side,once:true,emit:()=>{},
      openConsumer:context=>openNative(context,{invoke,now})});
    f.advance();
    await send('Another worker',other.id);
    await send('Unapproved kind',peer.id,'review_request');
    const untouched=f.snapshot();
    assert.equal((await once()).status,'checked');
    assert.deepEqual(prompts,[]);
    assert.deepEqual(f.snapshot(),untouched);

    // A fresh reply-enabled wake in the other direction must ignore the
    // linked answer even though that side still has its full turn budget.
    const opposite={...options,directory:peer.directory,store:peer.options.store};
    if (reply) {
      opposite.store.probeRevision=store.probeRevision;
      const plan=await manageConsultation('plan',args,opposite);
      await manageConsultation('configure',[...args,'--confirm',plan.confirmation],opposite);
    }
    f.advance();
    const q=await send('What should I check first?');
    await send('Second question');
    const expected=f.snapshot(),start=f.revision();
    assert.equal((await once()).status,'checked');
    await assert.rejects(once(),/exhausted/);
    if (reply) {
      assert.equal((await once(opposite)).status,'checked');
      assert.deepEqual((await readJSON(join(peer.directory,'native-wake-state.json'))).turns,[]);
    }
    assert.equal(prompts.length,1);
    assert.deepEqual(JSON.parse(prompts[0].split('\n').at(-1)),{kind:'question',context:{body:q.body}});
    assert.doesNotMatch(prompts[0],/Queued before approval|Already present|Another worker|Unapproved kind|Second question/);
    const journal=await turns();
    assert.equal(journal.length,1);
    assert.equal(journal[0].id,q.id);
    const inbox=await peer.box.inbox({agent_id:peer.id});
    const delivered=inbox.messages.filter(m=>m.replyTo===q.id);
    const after=f.snapshot();
    if (reply) {
      const answer=after.messages.pop();
      assert.deepEqual(delivered,[answer]);
      assert.equal(journal[0].status,'sent');
      assert.equal(journal[0].answerId,answer.id);
      assert.deepEqual([answer.from,answer.to,answer.kind,answer.body,answer.replyTo,answer.requestId],
        [worker.id,peer.id,'answer','Check the units.',q.id,'wake-reply-'+q.id]);
      expected.messages.find(m=>m.id===q.id).acknowledgedBy=[worker.id];
      expected.agents[worker.id].seenAt=now();
    } else {
      assert.deepEqual(delivered,[]);
      assert.equal(journal[0].status,'note');
      assert.equal(journal[0].text,'Check the units.');
    }
    assert.equal(f.revision(),start+Number(reply));
    assert.deepEqual(after,expected,'only a linked answer and its question receipt may change the mailbox');
  });
}
