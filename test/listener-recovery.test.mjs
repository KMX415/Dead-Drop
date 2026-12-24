import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquireListener,readJSON,writeJSON} from '../listener-state.mjs';
import {configureNative,wakeDirectory} from '../native-config.mjs';
import {readNative} from '../native-wake.mjs';
import {workerKey} from '../listener-core.mjs';
import {parseExecutionArgs} from '../execution-input.mjs';
import {startRecovery,recover,cancelRecovery,recoveryStatus} from '../listener-recovery.mjs';

async function fixture(t,native=false) {
  const directory=await mkdtemp(join(tmpdir(),'dd-recover-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'listener-recovery.json');
  const saved={login:'test',agentId:'test/'+randomUUID(),repo:'test/isolated'};
  const env={AGENT_MAILBOX_REPO:saved.repo,GH_TOKEN:'synthetic-test-only'};
  await writeJSON(join(directory,'mailbox-worker.json'),saved);
  const roomId=native?randomUUID():undefined;
  const channel=wakeDirectory(directory,roomId);
  let grant;
  if(native) {
    await configureNative(channel,saved,['--peer','peer/'+randomUUID(),'--provider','codex','--hours','1'],{roomId});
    grant=await readNative(channel,saved,{roomId,initialize:true});
  }
  const events=[];
  let now=Date.now();
  const read=()=>readJSON(file);
  const update=async fields=>writeJSON(file,{...await read(),...fields});
  const task=async (op,id)=>{events.push([op,id]);};
  const options={directory,env,platform:'win32',now:()=>now,sleep:async()=>{now+=100000;},task,
    seal:async()=> 'opaque',restore:async()=>({env,provider:'codex'})};
  const start=overrides=>startRecovery({native,roomId},{...options,...overrides});
  // Simulate a verified initial process, then lose it without finalization.
  async function arm() {
    let owner;
    try {
      const status=await start({task:async(op,id)=>{
        await task(op,id);
        if(op!=='create')return;
        owner=await acquireListener(channel);
        await update({starts:1,pid:process.pid});
        await writeJSON(join(channel,'listener-state.json'),{run:owner.name,binding:workerKey(saved),
          nativeWake:native,nativeBinding:grant?.journal.binding,observedAt:now,nextCheckAt:now+15000});
      }});
      assert.equal(status.status,'running');
      assert.equal(status.recovery.restarts,0);
      assert.ok(!JSON.stringify(status).includes('opaque'));
    } finally {await owner?.release();}
    await update({pid:undefined});
    return (await read()).id;
  }
  return {directory,read,update,grant,events,task,options,arm,start,roomId,expire:()=>{now+=86400001;}};
}

test('recovery is explicit, Windows only and cannot be combined with independent start',async t=>{
  const f=await fixture(t);
  assert.deepEqual(parseExecutionArgs(['start','--recover']),{action:'start',recover:true});
  assert.throws(()=>parseExecutionArgs(['start','--recover','--independent']));
  await assert.rejects(f.start({platform:'linux'}),/Windows/);
  const lock=await acquireListener(f.directory);
  try {await assert.rejects(f.start(),/already running/);} finally {await lock.release();}
  assert.deepEqual(f.events,[]);
  assert.equal(await f.read(),undefined);
});

test('restart reuses original deadline and binding, reserves before run, then disarms on normal exit',async t=>{
  const f=await fixture(t,true);
  const id=await f.arm();
  const first=await f.read();
  await assert.rejects(f.start(),/already enabled/);
  assert.equal(first.until,Date.parse(f.grant.config.expiresAt));
  assert.ok(!JSON.stringify(first).includes('synthetic-test-only'));
  await recover(id,{...f.options,run:async({verify,until})=>{
    assert.equal(until,first.until);
    assert.equal((await f.read()).starts,2);
    assert.equal((await verify()).binding,first.binding);
    await recover(id,{...f.options,run:assert.fail});
  }});
  assert.equal((await f.read()).state,'finished');
  assert.equal((await f.read()).sealed,undefined);
  assert.deepEqual(f.events,[['create',id],['remove',id]]);
  await recover(id,{...f.options,run:assert.fail});
});

test('stop during downtime is durable, room specific and isolates stale launches',async t=>{
  const f=await fixture(t,true);
  const id=await f.arm();
  await cancelRecovery(f.directory,'wake',randomUUID(),f.task);
  await cancelRecovery(f.directory,'execute',undefined,f.task);
  assert.equal((await f.read()).state,'armed');
  await cancelRecovery(f.directory,'wake',f.roomId,f.task);
  assert.equal((await f.read()).state,'stopped');
  const next=await f.arm();
  await recover(id,{...f.options,run:assert.fail});
  assert.equal((await f.read()).id,next);
  assert.equal((await f.read()).state,'armed');
});

test('a cancellation during launch wins inside the listener lock even when scheduler removal fails',async t=>{
  const f=await fixture(t);
  const id=await f.arm();
  const offline=async()=>{throw new Error('offline');};
  await assert.rejects(recover(id,{...f.options,task:offline,run:async({verify})=>{
    await cancelRecovery(f.directory,'channel',undefined,offline);
    await verify();
  }}),/scope changed/);
  const {recovery}=await recoveryStatus(f.directory,'channel');
  assert.equal(recovery.state,'stopped');
  assert.equal(recovery.cleanupPending,true);
  await cancelRecovery(f.directory,'channel',undefined,f.task);
  assert.equal((await f.read()).cleanupPending,undefined);
});

test('slow restore uses recovery timing, rechecks expiry and records only a safe stage on failure',async t=>{
  const f=await fixture(t,true);
  let restored=false;
  await assert.rejects(recover(await f.arm(),{...f.options,restore:async(sealed,env,id,binding,options)=>{
    restored=options.recovery;
    throw new Error('secret diagnostic');
  },run:assert.fail}),/secret diagnostic/);
  assert.equal(restored,true);
  assert.equal((await f.read()).failedAt,'provider_restore');
  assert.ok(!JSON.stringify(await f.read()).includes('secret diagnostic'));
  await assert.rejects(recover(await f.arm(),{...f.options,restore:async()=>{
    f.expire();
    return {env:f.options.env,provider:'codex'};
  },run:assert.fail}),/scope changed/);
  assert.equal((await f.read()).failedAt,'authorization');
});

for(const reason of ['expired','limit_reached'])test('no provider access when '+reason,async t=>{
  const f=await fixture(t,true);
  const id=await f.arm();
  if(reason==='expired')f.expire();
  else await f.update({starts:4});
  await recover(id,{...f.options,restore:assert.fail,run:assert.fail});
  assert.equal((await f.read()).state,reason);
  assert.equal((await f.read()).sealed,undefined);
  assert.deepEqual(f.events.at(-1),['remove',id]);
});

test('no replay of an uncertain native call after loss of the original process',async t=>{
  const f=await fixture(t,true);
  const id=await f.arm();
  const {journal,file}=f.grant;
  journal.turns.push({status:'running',key:'a'.repeat(64),channel:'b'.repeat(64),kind:'question',id:randomUUID(),at:Date.now()});
  await writeJSON(file,journal);
  await assert.rejects(recover(id,{...f.options,run:assert.fail}),/reconcile interrupted/);
  assert.deepEqual(await readJSON(file),journal);
  assert.equal((await f.read()).state,'failed');
});

test('changed credential context, tampered expiry and mismatched provider fail closed',async t=>{
  const f=await fixture(t);
  const id=await f.arm();
  await assert.rejects(recover(id,{...f.options,env:{...f.options.env,GH_TOKEN:'changed'},run:assert.fail}),/scope changed/);
  const next=await f.arm();
  await f.update({until:(await f.read()).until+5000});
  await assert.rejects(recover(next,{...f.options,run:assert.fail}),/scope changed/);
  const native=await fixture(t,true);
  await assert.rejects(recover(await native.arm(),{...native.options,restore:async()=>({provider:'claude'}),run:assert.fail}),/scope changed/);
});

test('broker rejection or startup timeout revokes the durable receipt with no fallback',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.start({task:async op=>{if(op==='create')throw new Error('denied');}}),/denied/);
  assert.equal((await f.read()).state,'failed');
  await assert.rejects(f.start(),/timed out/);
  assert.equal((await f.read()).state,'failed');
});

test('stop before Windows finishes registration removes the late task too',async t=>{
  const f=await fixture(t);
  const tasks=new Set();
  const task=async(op,id)=>{
    if(op==='remove')return tasks.delete(id);
    await cancelRecovery(f.directory,'channel',undefined,task);
    tasks.add(id);
  };
  await assert.rejects(f.start({task}),/did not start/);
  assert.equal(tasks.size,0);
  assert.equal((await f.read()).state,'stopped');
});

test('a startup timeout stops the exact child still inside its first mailbox probe',async t=>{
  const f=await fixture(t,true);
  const channel=wakeDirectory(f.directory,f.roomId);
  let owner;
  try {
    await assert.rejects(f.start({task:async op=>{
      if(op!=='create')return;
      owner=await acquireListener(channel);
      await f.update({starts:1,pid:process.pid});
    }}),/timed out/);
    assert.equal(await readJSON(join(channel,owner.name+'.stop')),true);
    assert.equal((await f.read()).state,'failed');
    assert.equal((await f.read()).failedAt,'startup');
  } finally {await owner?.release();}
});
