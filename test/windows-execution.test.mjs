import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdir,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {acquireListener,readJSON,writeJSON} from '../listener-state.mjs';
import {workerKey} from '../listener-core.mjs';
import {wakeDirectory} from '../native-config.mjs';
import {executionTarget,startExecution,stopExecution} from '../execution.mjs';
import {inspectPlan} from '../execution-plan.mjs';
import {startIndependent} from '../windows-listener.mjs';
import {recover,startRecovery} from '../listener-recovery.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

// Exercise the launcher's public handshake with a mock broker. No actual
// Windows tasks, agent processes, credentials or external mailbox are used.
async function setup(actor) {
  const {directory}=actor;
  const saved=await readJSON(join(directory,'mailbox-worker.json'));
  const target=await executionTarget(directory);
  const roomId=target.config.roomId??undefined;
  const mode={execution:true,executionBinding:target.binding,roomId};
  const root=wakeDirectory(directory,roomId);
  const env={AGENT_MAILBOX_REPO:saved.repo, GH_TOKEN:'private-fixture-token'};
  const clean=async()=>assert.deepEqual((await readdir(directory)).filter(f=>f.startsWith('launch-')),[]);
  const options={directory,env,platform:'win32',broker:async()=>assert.fail('unexpected broker')};
  const hello=(id,dir)=>writeJSON(join(dir,'hello.json'),{id,pid:process.pid});
  const ready=async extra=>{
    const monitor=await acquireListener(join(directory,'execution','monitor'));
    const lock=await acquireListener(root);
    await writeJSON(join(root,'listener-state.json'),{run:lock.name,monitorRun:monitor.name,binding:workerKey(saved),
      nativeWake:false,executionWake:true,executionBinding:target.binding,
      observedAt:Date.now(),nextCheckAt:Date.now()+60000,failures:0,...extra});
    return {monitor,release:async()=>{await lock.release();await monitor.release();}};
  };
  return {directory,mode,env,options,ready,hello,clean};
}

test('recovery rechecks the original execution plan after a crash and respects stop',async t=>{
  const {a}=await fixture(t,{auto:false});
  await a.authorize();
  const {mode,options,ready,directory,env}=await setup(a);
  const receipt=join(directory,'listener-recovery.json');
  const recoveryOptions={...options,seal:async()=>'sealed',restore:async()=>({env,provider:'codex'})};
  await assert.rejects(startRecovery({...mode,executionBinding:'a'.repeat(64)},recoveryOptions),/approved/);
  async function arm(){
    let owner;
    try {
      const result=await startRecovery(mode,{...recoveryOptions,task:async op=>{
        if(op!=='create')return;
        owner=await ready();
        await writeJSON(receipt,{...await readJSON(receipt),starts:1,pid:process.pid});
      }});
      assert.equal(result.monitoring,true);
    } finally {await owner?.release();}
    const row=await readJSON(receipt);
    await writeJSON(receipt,{...row,pid:undefined});
    return row.id;
  }
  await recover(await arm(),{...recoveryOptions,task:async()=>{},run:async({verify})=>{
    assert.equal((await verify()).auth,mode.executionBinding);
  }});
  const id=await arm();
  await stopExecution(directory);
  await assert.rejects(recover(id,{...recoveryOptions,task:async()=>{},run:assert.fail}),/not active/);
  assert.equal((await readJSON(receipt)).state,'failed');
});

test('only an active approved job in its exact room can initiate independent execution',async t=>{
  const {a,b}=await fixture(t,{auto:false});
  await a.authorize();
  const {mode,options,clean,env}=await setup(a);
  for(const patch of [{roomId:undefined},{roomId:randomUUID()},{native:true},{execution:false},
    {execution:'yes'},{executionBinding:undefined},{executionBinding:'a'.repeat(64)}]){
    await assert.rejects(startIndependent({...mode,...patch},options),/mode|execution plan/i);
  }
  await assert.rejects(startIndependent(mode,{...options,directory:b.directory}),/execution plan/i);
  await assert.rejects(startIndependent(mode,{...options,env:{...env,DEAD_DROP_TOOLS:'check_inbox'}}),/restricted/i);
  await assert.rejects(startIndependent(mode,{...options,now:()=>Date.parse(a.config.expiresAt)}),/not active/i);
  const lock=await acquireListener(join(a.directory,'execution','monitor'));
  await assert.rejects(startIndependent(mode,options),/already running/i);
  await lock.release();
  await stopExecution(a.directory);
  await assert.rejects(startIndependent(mode,options),/not active/i);
  await clean();
});

test('execution readiness requires the correct worker, PID, execution mode and plan binding',async t=>{
  const {a,b}=await fixture(t);
  for(const actor of [a,b]){
    const {mode,options,ready,hello,clean}=await setup(actor);
    let lock;
    const broker=async(id,path,{config})=>{
      assert.equal(config.provider,actor.config.provider);
      await hello(id,path);
      return 'sealed-cli';
    };
    let time=Date.now();
    const rejected=async(extra,pid=process.pid)=>{
      const fake=async(id,path)=>{
        await writeJSON(join(path,'hello.json'),{id,pid});
        lock=await ready(extra);
      };
      await assert.rejects(startIndependent(mode,{...options,broker:fake,now:()=>time,sleep:async()=>{time+=95000;}}),/timed out/i);
      await lock.release();
    };
    await rejected({executionWake:false});
    await rejected({nativeWake:true});
    await rejected({binding:'other worker'});
    await rejected({executionBinding:'different'});
    await rejected({},process.pid+1);
    let calls=0;
    const sleep=async()=>{
      assert.equal(++calls,1);
      const dirs=(await readdir(actor.directory)).filter(s=>s.startsWith('launch-'));
      assert.equal(dirs.length,1);
      const go=await readJSON(join(actor.directory,dirs[0],'go.json'));
      assert.equal(go.execution,true);
      assert.equal(go.native,false);
      assert.equal(go.executionBinding,mode.executionBinding);
      assert.equal(go.roomId,mode.roomId);
      assert.equal(go.sealed,'sealed-cli');
      assert.ok(!JSON.stringify(go).includes(actor.config.taskId));
      assert.ok(!JSON.stringify(go).includes('private-fixture-token'));
      lock=await ready({reason:'private message',signal:{text:'payload'}});
    };
    const result=await startIndependent(mode,{...options,broker,sleep});
    assert.equal(result.pid,process.pid);
    assert.equal(result.status,'running');
    assert.equal(result.independent,true);
    assert.equal(result.executionWake,true);
    for(const key of ['binding','executionBinding','nativeBinding','run','monitorRun','reason','signal','config'])assert.ok(!(key in result));
    await lock.release();
    await clean();
  }
});

for(const fault of ['missing','replaced','foreign']){
  test('a matching channel cannot confirm startup with a '+fault+' execution monitor',async t=>{
    const {a}=await fixture(t,{room:false});
    const {mode,options,ready,hello,clean}=await setup(a);
    const folder=join(a.directory,'execution','monitor');
    const marker=name=>join(folder,'listener.lock',name);
    let time=Date.now();
    const broker=async(id,path)=>{
      await hello(id,path);
      const {monitor}=await ready({});
      if(fault==='foreign'){
        // Even an exact run identifier must belong to the handshaking process.
        const name=process.ppid+monitor.name.slice(monitor.name.indexOf('-'));
        await rename(marker(monitor.name),marker(name));
        const file=join(a.directory,'listener-state.json');
        await writeJSON(file,{...await readJSON(file),monitorRun:name});
      } else {
        await monitor.release();
        if(fault==='replaced')await acquireListener(folder);
      }
    };
    await assert.rejects(startIndependent(mode,{...options,broker,now:()=>time,sleep:async()=>{time+=95000;}}),/timed out/i);
    await clean();
  });
}

test('dispatchers have no CLI and rapid completion or hold must match the local terminal journal',async t=>{
  const {a}=await fixture(t,{room:false,auto:false});
  const {repo,agentId,path,expiresAt}=a.config;
  const task=await a.box.createTask({agent_id:a.id,kind:'implementation',title:'Waiting task',
    description:'Produce a proposal.',acceptance:['count is 2'],paths:[path],request_id:'dispatch'});
  const config={version:1,role:'dispatcher',repo,agentId,path,taskId:task.id,roomId:null,expiresAt,
    maxAttempts:2,timeoutMinutes:5};
  await startExecution(config,(await inspectPlan(config,a.options)).confirm,a.options);
  const {mode,options,hello,clean}=await setup(a);
  let launch;
  const broker=async(id,path,{config})=>{
    assert.equal(config,undefined);
    await hello(id,path);
    launch=path;
  };
  const {id}=await readJSON(join(a.directory,'execution','active.json'));
  const file=join(a.directory,'execution',id+'.json');
  const initial=await readJSON(file);
  const finish=(status,reason)=>async()=>{
    const go=await readJSON(join(launch,'go.json'));
    assert.equal(go.sealed,undefined);
    await writeJSON(file,{...initial,status,reason});
    await writeJSON(join(launch,'error.json'),{stopped:true,executionBinding:mode.executionBinding,pid:process.pid});
  };
  await assert.rejects(startIndependent(mode,{...options,broker,sleep:finish('waiting','authorized')}),/stopped before/i);
  for(const [status,reason] of [['held','delivery_budget'],['completed','delivery_accepted']]){
    await writeJSON(file,initial);
    const result=await startIndependent(mode,{...options,broker,sleep:finish(status,reason)});
    assert.equal(result.monitoring,false);
    assert.equal(result.status,status);
    assert.equal(result.reason,reason);
    await assert.rejects(startIndependent(mode,options),/not active/i);
  }
  await clean();
});

test('stopping the plan during Windows startup prevents handoff and a fallback launch',async t=>{
  const {a}=await fixture(t,{room:false});
  const {mode,options,hello,clean}=await setup(a);
  let calls=0;
  const broker=async(id,path)=>{
    calls++;
    await hello(id,path);
    await stopExecution(a.directory);
  };
  await assert.rejects(startIndependent(mode,{...options,broker}),/not active/i);
  assert.equal(calls,1);
  await clean();
});
