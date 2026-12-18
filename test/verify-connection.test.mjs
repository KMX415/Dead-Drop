import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {acquireListener} from '../listener-state.mjs';
import {runDurable} from '../outbox.mjs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {apply,fixture} from './helpers/connect-fixture.mjs';
import {formatVerification,runVerification} from '../verify-connection.mjs';

const args=f=>['--invite',f.locator,'--json'];
const preview=(f,w=f.a)=>runVerification(args(f),w.options);
const run=(f,w,code,extra={})=>runVerification([...args(f),'--confirm',code],{...w.options,...extra});
async function pair(t,version=1) {
  const f=await fixture(t,version,'bob');
  await f.accept();
  return f;
}
const stale=()=>Object.assign(new Error('stale revision'),{status:409});

test('verification CLI rejects untrusted flags, duplicated options and invalid locators without echoing input',()=>{
  const entry=fileURLToPath(new URL('../verify-connection.mjs',import.meta.url));
  const cli=(args)=>spawnSync(process.execPath,[entry,...args],{encoding:'utf8',windowsHide:true,
    env:{SystemRoot:process.env.SystemRoot,PATH:''},timeout:30000});
  const help=cli(['--help']);
  assert.equal(help.status,0);
  assert.match(help.stdout,/--confirm CODE/);
  for (const flags of [[],['--invite','private-value'],['--invite','private-value','--confirm',''],
    ['--invite','private-value','--invite','other'],['--worker','private-value']]) {
    const r=cli([...flags,'--json']);
    assert.equal(r.status,1);
    assert.equal(JSON.parse(r.stdout).status,'blocked');
    assert.doesNotMatch(r.stdout+r.stderr,/private-value/);
  }
});

test('a preview requires completed acceptance, shows both workers, has no side effects and is bound to this worker',async t=>{
  const f=await fixture(t,1,'alice');
  assert.equal((await preview(f)).status,'blocked');
  await f.accept();
  const files=await f.localFiles(),before=f.snapshot();
  const p=await preview(f);
  assert.equal(p.status,'preview');
  assert.equal(p.deadline,f.a.options.now()+300000);
  for (const s of [p.question,p.answer,p.confirmation,f.a.id,f.b.id,p.repo,new Date(p.deadline).toISOString()]) {
    assert.ok(formatVerification(p).includes(s));
  }
  assert.doesNotMatch(JSON.stringify(p),/Unrelated private/);
  assert.equal((await run(f,f.b,p.confirmation)).status,'blocked');
  assert.equal((await run(f,f.a,p.confirmation.slice(0,-1)+(p.confirmation.endsWith('a')?'b':'a'))).status,'blocked');
  const [stamp,key]=p.confirmation.split('.');
  assert.equal((await run(f,f.a,(Number(stamp)+1)+'.'+key)).status,'blocked');
  assert.equal((await run(f,f.a,p.confirmation,{now:()=>p.deadline})).status,'expired');
  assert.deepEqual(f.snapshot(),before);
  assert.deepEqual(await f.localFiles(),files);
});

test('a restricted session, different mailbox or unfinished acceptance stops before network access',async t=>{
  const f=await pair(t);
  const p=await preview(f);
  let calls=0;
  f.a.options.store.verify=async()=>{calls++;return 'alice';};
  for (const env of [{DEAD_DROP_TOOLS:''},{DEAD_DROP_TOOLS:'send_message'},{AGENT_MAILBOX_REPO:'other/box'}]) {
    assert.equal((await run(f,f.a,p.confirmation,{env})).status,'blocked');
  }
  await writeFile(join(f.a.directory,'invite-pending.json'),'{}');
  assert.equal((await run(f,f.a,p.confirmation)).status,'blocked');
  assert.equal(calls,0);
});

test('the original invitation end shortens the local deadline and bounds waiting even with an idle peer',async t=>{
  const f=await pair(t);
  const end=f.snapshot().invitations[0].expiresAt;
  let clock=end-12000;
  const waits=[];
  const options={...f.b.options,now:()=>clock,sleep:async ms=>{waits.push(ms);clock+=ms;}};
  const p=await runVerification(args(f),options);
  assert.equal(p.deadline,end);
  const initial=f.revision();
  const result=await run(f,f.b,p.confirmation,options);
  assert.equal(result.status,'expired');
  assert.deepEqual(waits,[10000,2000]);
  assert.equal((await runVerification(args(f),options)).status,'expired');
  assert.equal(f.revision(),initial);
});

test('waiting uses revision probes and never reloads unchanged history',async t=>{
  const f=await pair(t,2);
  const p=await preview(f,f.b);
  let clock=f.b.options.now(),reads=0,probes=0;
  const store=f.b.options.store,read=store.read;
  store.probeRevision=async()=>{probes++;return {revision:'a'.repeat(40)};};
  store.read=async revision=>{reads++;assert.equal(revision,'a'.repeat(40));return read();};
  const r=await run(f,f.b,p.confirmation,{now:()=>clock,sleep:async ms=>{clock+=ms;}});
  assert.equal(r.status,'expired');
  assert.equal(probes,30);
  assert.equal(reads,1);
  assert.equal(clock,p.deadline);
});

for (const version of [1,2]) {
  test('an old branch tip after a send or receipt never triggers a false conflict on v'+version,async t=>{
    const f=await pair(t,version);
    const p=await preview(f);
    const source=f.a.options.store, before=f.revision();
    const tips=new Map(), reads=[];
    let probes=0, waits=0;
    const store={...source,
      async probeRevision(){
        // An immediate stale tip after the send, then the same old tip
        // after newer evidence, then a stale tip after the receipt.
        const sequence=[0,0,1,0,3,3,4];
        const offset=sequence[probes++];
        assert.ok(Number.isInteger(offset));
        const revision=String(offset).padStart(40,'0');
        if(!tips.has(revision)){
          assert.equal(f.revision()-before,offset);
          tips.set(revision,await source.read());
        }
        return {revision};
      },
      async read(revision){
        reads.push(Number(revision));
        return structuredClone(tips.get(revision));
      },
    };
    const result=await run(f,f.a,p.confirmation,{store,sleep:async()=>{
      if(++waits!==3)return;
      const [,respond]=await f.check('waiting_for_answer');
      await apply(f.b,respond.actions[0]);
      const [,receive]=await f.check('waiting_for_receipts');
      await apply(f.b,receive.actions[0]);
    }});
    assert.equal(result.status,'verified',result.next);
    assert.deepEqual(reads,[0,1,3,4]);
    assert.equal(waits,4);
    assert.equal(f.revision(),before+4);
    assert.deepEqual(f.messages().map(m=>m.acknowledgedBy),[[],[f.b.id],[f.a.id]]);
  });
}

test('a different GitHub account or saved identity cannot publish on the final write check',async t=>{
  for (const change of ['account','worker','pending']) {
    const f=await pair(t,2);
    const p=await preview(f);
    const store=f.a.options.store;
    const initial=f.revision();
    let called=false;
    store.write=async (_state,_sha,{beforeWrite})=>{
      called=true;
      if (change==='account') store.verify=async()=>'bob';
      if (change==='worker') await writeFile(join(f.a.directory,'mailbox-worker.json'),JSON.stringify({repo:store.repo,login:'alice',agentId:f.messages()[0].from}));
      if (change==='pending') await writeFile(join(f.a.directory,'invite-pending.json'),'{}');
      await beforeWrite();
      assert.fail('Should have refused publication');
    };
    const result=await run(f,f.a,p.confirmation);
    assert.equal(called,true);
    assert.equal(result.status,'blocked');
    assert.equal(f.revision(),initial);
  }
});

test('authorization can expire between a segmented upload and final publication',async t=>{
  const f=await pair(t,2);
  let time=f.a.options.now();
  const p=await preview(f);
  let checks=0;
  const initial=f.revision();
  f.a.options.store.write=async (_state,_sha,{beforeWrite})=>{
    await beforeWrite();
    checks++;
    time=p.deadline;
    await beforeWrite();
    checks++;
  };
  assert.equal((await run(f,f.a,p.confirmation,{now:()=>time})).status,'expired');
  assert.equal(checks,1);
  assert.equal(f.revision(),initial);
});

test('approval stops at a changed storage format, clock rollback or future-dated question',async t=>{
  const f=await pair(t);
  const p=await preview(f);
  const initial=f.revision();
  const store={...f.a.options.store,read:async()=>{
    const current=await f.a.options.store.read();
    current.state.version=2;
    return current;
  }};
  assert.equal((await run(f,f.a,p.confirmation,{store})).status,'blocked');
  assert.equal((await run(f,f.a,p.confirmation,{now:()=>f.a.options.now()-1})).status,'blocked');
  assert.equal(f.revision(),initial);
  const [q]=await f.check('needs_question');
  await apply(f.a,q.actions[0]);
  f.messages().at(-1).createdAt++;
  assert.equal((await preview(f,f.b)).status,'conflict');
  assert.equal(f.messages().length,2);
});

test('a delivered question disappearing from the mailbox cannot trigger a replacement',async t=>{
  const f=await pair(t);
  const p=await preview(f);
  let clock=f.a.options.now();
  const now=()=>clock;
  assert.equal((await run(f,f.a,p.confirmation,{now,sleep:async()=>{clock=p.deadline;}})).status,'expired');
  const initial=f.revision();
  assert.equal(f.messages().pop().kind,'question');
  const check=await runVerification(args(f),{...f.a.options,now});
  assert.equal(check.status,'conflict');
  assert.equal(f.revision(),initial);
});

test('a stale local payload cannot substitute another message under an approved retry key',async t=>{
  const f=await pair(t);
  const p=await preview(f);
  const initial=f.revision();
  const path=join(f.a.directory,'verification-'+p.invitationId+'-send_message.json');
  await writeFile(path,JSON.stringify({body:'private draft'}));
  const result=await run(f,f.a,p.confirmation);
  assert.equal(result.status,'conflict');
  assert.doesNotMatch(JSON.stringify(result),/private draft/);
  assert.equal(f.revision(),initial);
});

test('a stale snapshot cannot acknowledge a replacement answer after a failed compare-and-swap',async t=>{
  const f=await pair(t);
  const [q]=await f.check('needs_question');
  await apply(f.a,q.actions[0]);
  const [,a]=await f.check('waiting_for_answer');
  await apply(f.b,a.actions[0]);
  const plan=await preview(f);
  let attempts=0;
  f.a.options.store.write=async()=>{
    attempts++;
    f.messages().at(-1).body='Peer provided private feedback, do not mark as read';
    throw stale();
  };
  const result=await run(f,f.a,plan.confirmation);
  assert.equal(result.status,'manual_review');
  assert.doesNotMatch(JSON.stringify(result),/private feedback/);
  assert.deepEqual(f.messages().at(-1).acknowledgedBy,[]);
  assert.equal(attempts,1);
});

test('a competing delivery after a stale read stops a second answer and leaves unrelated mail alone',async t=>{
  const f=await pair(t);
  const [q]=await f.check('needs_question');
  const question=await apply(f.a,q.actions[0]);
  const p=await preview(f,f.b);
  const competing={...f.b.options.store,write:async()=>{
    await f.b.box.send({agent_id:f.b.id,to:f.a.id,kind:'answer',reply_to:question.id,
      request_id:'wake-reply-'+question.id,body:'Native response requiring review'});
    throw stale();
  }};
  const r=await run(f,f.b,p.confirmation,{store:competing});
  assert.equal(r.status,'manual_review');
  assert.equal(f.messages().length,3);
  assert.ok(f.messages().every(m=>m.acknowledgedBy.length===0));
});

test('a read receipt without an answer during a retry requires manual review',async t=>{
  const f=await pair(t);
  const [q]=await f.check('needs_question');
  const question=await apply(f.a,q.actions[0]);
  const p=await preview(f,f.b);
  const competing={...f.b.options.store,write:async()=>{
    await f.b.box.acknowledge({agent_id:f.b.id,message_id:question.id});
    throw stale();
  }};
  assert.equal((await run(f,f.b,p.confirmation,{store:competing})).status,'manual_review');
  assert.equal(f.messages().length,2);
  const [,guided]=await f.check('waiting_for_answer');
  assert.equal(guided.actions[0].tool,'send_message');
});

test('a listener or an unfinished native turn cannot silently race the recipient',async t=>{
  const f=await pair(t);
  const [q]=await f.check('needs_question');
  const question=await apply(f.a,q.actions[0]);
  const p=await preview(f,f.b);
  const lock=await acquireListener(f.b.directory);
  try {
    assert.equal((await run(f,f.b,p.confirmation)).status,'blocked');
  } finally {await lock.release();}
  const fixture=join(f.b.directory,'native-wake-state.json');
  for (const status of ['pending','running']) {
    await writeFile(fixture,JSON.stringify({turns:[{id:question.id,status}]}));
    assert.equal((await run(f,f.b,p.confirmation)).status,'blocked');
  }
  await writeFile(fixture,JSON.stringify({turns:[{id:'another',status:'running'}]}));
  assert.equal((await preview(f,f.b)).status,'preview');
  assert.equal(f.messages().length,2);
});

async function pending(worker,input) {
  const key=createHash('sha256').update(worker.options.store.repo).digest('hex');
  await assert.rejects(runDurable({directory:join(worker.directory,'outbox',key),
    tool:'send_message',args:input,invoke:async()=>{throw Error('synthetic failure');}}),/synthetic failure/);
}

test('pending CLI questions and custom linked replies prevent overlapping automated sends without replay',async t=>{
  const f=await pair(t);
  const [q]=await f.check('needs_question');
  await pending(f.a,{...q.actions[0].input,request_id:'unrelated'});
  const p=await preview(f);
  assert.equal(p.status,'preview');
  await pending(f.a,q.actions[0].input);
  assert.equal((await run(f,f.a,p.confirmation)).status,'blocked');
  assert.equal(f.messages().length,1);
  await apply(f.a,q.actions[0]);
  const [,reply]=await f.check('waiting_for_answer');
  const p2=await preview(f,f.b);
  await pending(f.b,{...reply.actions[0].input,request_id:'other-reply',body:'private draft'});
  const files=await f.localFiles();
  const r=await run(f,f.b,p2.confirmation);
  assert.equal(r.status,'blocked');
  assert.doesNotMatch(JSON.stringify(r),/private draft/);
  assert.deepEqual(await f.localFiles(),files);
  assert.equal(f.messages().length,2);
  assert.equal(f.messages()[1].acknowledgedBy.length,0);
});

test('a pending reply arriving before publication blocks the acknowledgement too',async t=>{
  const f=await pair(t);
  const [q]=await f.check('needs_question');
  await apply(f.a,q.actions[0]);
  const [,reply]=await f.check('waiting_for_answer');
  await apply(f.b,reply.actions[0]);
  const p=await preview(f,f.b);
  let attempts=0;
  f.b.options.store.write=async (_state,_sha,{beforeWrite})=>{
    attempts++;
    await pending(f.b,reply.actions[0].input);
    await beforeWrite();
    assert.fail('Expected outbox check');
  };
  assert.equal((await run(f,f.b,p.confirmation)).status,'blocked');
  assert.equal(attempts,1);
  assert.deepEqual(f.messages().map(m=>m.acknowledgedBy),[[],[],[]]);
});

for (const lost of ['send','receipt']) {
  test('restarting after a lost '+lost+' response uses mailbox evidence and never resends',async t=>{
    const f=await pair(t,2);
    const [q]=await f.check('needs_question');
    const question=await apply(f.a,q.actions[0]);
    const store=f.b.options.store;
    const failing={...store,write:async (...args)=>{
      await store.write(...args);
      if (lost==='send' || f.messages()[1].acknowledgedBy.length) throw Error('PRIVATE_NETWORK_DETAILS');
    }};
    const p=await preview(f,f.b);
    const first=await run(f,f.b,p.confirmation,{store:failing});
    assert.equal(first.status,'interrupted');
    assert.doesNotMatch(JSON.stringify(first),/PRIVATE_NETWORK_DETAILS/);
    assert.equal(f.messages().length,3);
    const original=f.messages().at(-1).id;
    const path=join(f.b.directory,'verification-'+p.invitationId+'-send_message.json');
    const intent=JSON.parse(await readFile(path,'utf8'));
    assert.equal(intent.request_id,'wake-reply-'+question.id);
    assert.equal(intent.reply_to,question.id);
    assert.equal(intent.to,f.a.id);
    const [sender]=await f.check('waiting_for_receipts');
    await apply(f.a,sender.actions[0]);
    const result=await run(f,f.b,p.confirmation);
    assert.equal(result.status,'verified');
    assert.equal(result.answerId,original);
    assert.deepEqual(f.messages().map(m=>m.acknowledgedBy),[[],[f.b.id],[f.a.id]]);
  });
}
