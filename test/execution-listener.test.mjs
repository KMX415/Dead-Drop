import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {parseExecutionArgs} from '../execution-input.mjs';
import {manageExecution} from '../execute.mjs';
import {listenExecution} from '../execution-listener.mjs';
import {rename} from 'node:fs/promises';
import {runListener,requestStop} from '../listener.mjs';
import {acquireListener,listenerOwner,readJSON,writeJSON} from '../listener-state.mjs';
import {inspectHosts} from '../host-status.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const revision=n=>({revision:n.toString(16).padStart(40,'0')});
const hosts=p=>inspectHosts(p.directory,{},p.options.now(),async()=>'available');
const command=(p,action)=>manageExecution([action],p.options);
async function reviewer(t) {
  const f=await fixture(t,{room:false});
  const p=f.b;
  p.options.store.probeRevision=async()=>revision(f.store.revision);
  return {f,p,scope:p.directory,monitor:join(p.directory,'execution','monitor')};
}

test('execution listener requires explicit independent mode and an exact, unrestricted authorization',async t=>{
  for(const args of [['start'],['listen','--independent'],['start','--independent','--room','other'],['listen','--input','other']])
    assert.throws(()=>parseExecutionArgs(args));
  const {p,scope,monitor}=await reviewer(t);
  await assert.rejects(listenExecution({...p.options,expectedBinding:'0'.repeat(64)}),/approved/);
  await assert.rejects(listenExecution({...p.options,env:{DEAD_DROP_TOOLS:'check_inbox'}}),/Restricted/);
  const other=await acquireListener(scope);
  try {
    await assert.rejects(command(p,'listen'),/already running/);
    assert.equal(await listenerOwner(monitor),null);
    assert.equal((await listenerOwner(scope)).name,other.name);
  } finally {await other.release();}
  assert.equal(p.requests.length,0);
});

test('unchanged heads skip task reads, a new revision and the safety refresh each recheck once',async t=>{
  const {p,f}=await reviewer(t);
  const {store,now}=p.options;
  const start=now(),reads=[];
  let probes=0;
  store.probeRevision=async()=>revision(++probes>=3?2:1);
  store.read=async()=>{reads.push(now()-start);return f.store.read();};
  await writeJSON(join(p.directory,'listener.json'),{activeSeconds:10,idleSeconds:60});
  p.options.sleep=async ms=>{
    assert.ok(now()-start<=321000);
    if(reads.length===3)await command(p,'stop');
    f.tick(ms);
  };
  assert.equal((await command(p,'listen')).reason,'operator_stop');
  assert.deepEqual(reads,[0,20000,320000]);
  assert.ok(probes>3 && probes<33);
  assert.equal(p.requests.length,0);
});

test('inbox and execution status agree about live, stale, invalid, detached and stopping listeners',async t=>{
  const {p,scope,monitor}=await reviewer(t);
  let stop;
  p.options.sleep=async()=>{
    const file=join(scope,'listener-state.json'),data=await readJSON(file);
    assert.equal((await command(p,'status')).monitoring,true);
    assert.equal((await hosts(p)).inbox.mode,'execution');
    await assert.rejects(command(p,'once'),/already running/);
    await assert.rejects(command(p,'listen'),/already running/);
    for(const [fields,expected] of [
      [{observedAt:p.options.now()-90000,nextCheckAt:p.options.now()-61000},'stale'],
      [{nextCheckAt:'PRIVATE VALUE'},'invalid_state'],
      [{monitorRun:'previous-run'},'different_scope'],
      [{executionBinding:'0'.repeat(64)},'different_scope'],
    ]) {
      await writeJSON(file,{...data,...fields});
      const result=await command(p,'status');
      assert.equal(result.listener,expected);
      assert.equal(result.monitoring,false);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE VALUE/);
      assert.equal((await hosts(p)).inbox.mode,'paused');
    }
    await writeJSON(file,data);
    stop=join(scope,data.run+'.stop');
    assert.equal((await requestStop(scope)).status,'stopping');
    assert.equal((await command(p,'status')).listener,'stopping');
    assert.equal((await command(p,'status')).monitoring,false);
  };
  assert.equal((await command(p,'listen')).reason,'listener_stop');
  assert.equal(await readJSON(stop),undefined);
  assert.equal(await listenerOwner(scope),null);
  assert.equal(await listenerOwner(monitor),null);
  const after=await command(p,'status');
  assert.equal(after.listener,'stopped');
  assert.equal(after.status,'waiting');
});

test('a rate limited probe backs off without running work and stop still takes effect offline',async t=>{
  const {p}=await reviewer(t);
  let probes=0;
  p.options.store.probeRevision=async()=>{
    probes++;
    throw Object.assign(new Error('PRIVATE VALUE'),{status:429,retryAfterMs:200000});
  };
  p.options.sleep=async ms=>{
    assert.ok(ms<=1000);
    const status=await command(p,'status');
    assert.equal(status.listener,'backoff');
    assert.equal(status.nextCheckAt,p.options.now()+200000);
    assert.equal(status.monitoring,false);
    assert.doesNotMatch(JSON.stringify(status),/PRIVATE VALUE/);
    await command(p,'stop');
    assert.equal((await command(p,'status')).monitoring,undefined);
  };
  assert.equal((await command(p,'listen')).reason,'operator_stop');
  assert.equal(probes,1);
  assert.equal(p.requests.length,0);
});

test('transient observation recovers and local expiration prevents a late probe',async t=>{
  const {p,f}=await reviewer(t);
  const start=p.options.now();
  let probes=0;
  p.options.store.probeRevision=async()=>{
    if(++probes===1)throw Object.assign(new Error('unavailable'),{status:503,retryAfterMs:65000});
    assert.equal(p.options.now()-start,65000);
    return revision(1);
  };
  p.options.sleep=async ms=>{f.tick(probes===1?ms:3600000);};
  const result=await command(p,'listen');
  assert.equal(result.reason,'deadline');
  assert.equal(probes,2);
  assert.equal(p.requests.length,0);
});

test('lost task read and denied mailbox access stop with a bounded offline diagnostic',async t=>{
  const {p,monitor,scope}=await reviewer(t);
  for(const op of ['read','probeRevision']) {
    let attempts=0;
    p.options.store[op]=async()=>{
      attempts++;
      throw Object.assign(new Error('PRIVATE VALUE'),{status:op==='read'?503:403});
    };
    await assert.rejects(command(p,'listen'),/PRIVATE VALUE/);
    assert.equal(attempts,1);
    const status=await command(p,'status');
    assert.equal(status.listener,'needs_attention');
    assert.equal(status.monitoring,false);
    assert.doesNotMatch(JSON.stringify(status),/PRIVATE VALUE/);
    assert.equal(await listenerOwner(monitor),null);
    assert.equal(await listenerOwner(scope),null);
  }
});

test('channel stop after a builder starts reading prevents provider dispatch',async t=>{
  const {a,store}=await fixture(t,{room:false});
  a.options.store.probeRevision=async()=>revision(1);
  a.options.store.read=async()=>{
    await requestStop(a.directory);
    return store.read();
  };
  const before=store.revision;
  const result=await command(a,'listen');
  assert.equal(result.status,'held');
  assert.equal(a.requests.length,0);
  assert.equal(store.revision,before);
});

test('only one consumer can use an inbox during a step or while a fixed watch sleeps',async t=>{
  const {p,scope}=await reviewer(t);
  const other=await acquireListener(scope);
  try {
    for (const mode of ['watch','once']) await assert.rejects(command(p,mode),/already running/);
  } finally {await other.release();}
  let waits=0;
  p.options.sleep=async ms=>{
    assert.equal(ms,15000);
    assert.equal(++waits,1);
    assert.equal((await hosts(p)).inbox.listener,'executing');
    await assert.rejects(command(p,'listen'),/already running/);
    await assert.rejects(acquireListener(scope),/already running/);
    await command(p,'stop');
  };
  assert.equal((await command(p,'watch')).reason,'operator_stop');
  assert.equal(waits,1);
  assert.equal(await listenerOwner(scope),null);
});

for (const mode of ['consultation','execution']) {
  test(mode+' cannot dispatch or overwrite the new owner after losing a channel during a probe',async t=>{
    const {p,scope,monitor}=await reviewer(t);
    const file=join(scope,'listener-state.json');
    let next,calls=0;
    const store=p.options.store;
    store.probeRevision=async()=>{
      await rename(join(scope,'listener.lock'),join(scope,'previous.lock'));
      next=await acquireListener(scope);
      await writeJSON(file,{run:next.name});
      return revision(1);
    };
    const run=()=>mode==='execution'?command(p,'listen'):runListener({
      directory:scope,store,env:{},readRepo:()=>store.repo,once:true,
      openConsumer:async()=>({expired:()=>false,consume:async()=>{calls++;}}),
    });
    await assert.rejects(run(),/ownership changed/);
    assert.deepEqual(await readJSON(file),{run:next.name});
    assert.equal((await listenerOwner(scope)).name,next.name);
    assert.equal(await listenerOwner(monitor),null);
    assert.equal(calls,0);
    assert.equal(p.requests.length,0);
    await next.release();
  });
}
