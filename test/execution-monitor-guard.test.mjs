import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import {join} from 'node:path';
import {mkdir,rename,writeFile} from 'node:fs/promises';
import {acquireListener,readJSON,writeJSON} from '../listener-state.mjs';
import {executionStep,executionTarget,executionStatus,startExecution,stopExecution} from '../execution.mjs';
import {inspectPlan} from '../execution-plan.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const folder = a=>join(a.directory,'execution','monitor');
const step = (a,lock,extra={})=>executionStep({...a.options,monitorRun:lock.name,...extra});

test('a monitor sees only an exact validated local execution target',async t=>{
  const {a,b}=await fixture(t,{auto:false});
  assert.equal(await executionTarget(a.directory),undefined);
  await a.authorize();
  const file=join(a.directory,'execution','active.json');
  const pointer=await readJSON(file);
  assert.deepEqual(await executionTarget(a.directory),{config:a.config,login:a.login,binding:pointer.binding});
  await writeJSON(file,{...pointer,binding:'wrong'});
  await assert.rejects(executionTarget(a.directory),/authorization changed/i);
  await writeJSON(file,pointer);
  await writeJSON(join(a.directory,'mailbox-worker.json'),await readJSON(join(b.directory,'mailbox-worker.json')));
  await assert.rejects(executionTarget(a.directory),/saved worker/i);
});

test('only the live monitor can step and the existing watch stays bound to its initial plan',async t=>{
  const {a,store}=await fixture(t);
  const prior=store.revision;
  const lock=await acquireListener(folder(a));
  const target=await executionTarget(a.directory);
  await assert.rejects(a.step(),/execution monitor/i);
  await assert.rejects(executionStep({...a.options,watch:{}}),/execution monitor/i);
  await assert.rejects(step(a,{name:'another monitor'}),/ownership changed/i);
  assert.deepEqual(await step(a,lock,{watch:{target:'other'}}),{status:'stopped',reason:'plan_changed'});
  assert.equal(store.revision,prior);
  const watch={target:target.binding};
  assert.equal((await step(a,lock,{watch})).reason,'accepted');
  assert.deepEqual(await executionTarget(a.directory),target);
  await lock.release();
  await assert.rejects(step(a,lock,{watch}),/ownership changed/i);
  const second=await acquireListener(folder(a));
  await assert.rejects(step(a,lock,{watch}),/ownership changed/i);
  assert.equal(a.requests.length,0);
  await second.release();
});

test('another process cannot use a matching monitor lock name',async t=>{
  const {a,store}=await fixture(t);
  const prior=store.revision;
  const lock=await acquireListener(folder(a));
  const marker=name=>join(folder(a),'listener.lock',name);
  const name=process.ppid+lock.name.slice(lock.name.indexOf('-'));
  await rename(marker(lock.name),marker(name));
  try {
    await assert.rejects(step(a,{name}),/ownership changed/i);
    assert.equal(store.revision,prior);
  } finally {
    await rename(marker(name),marker(lock.name));
    await lock.release();
  }
});

test('stop and idempotent authorization still work but a replacement must wait for monitor release',async t=>{
  const {a}=await fixture(t,{room:false});
  const plan=await inspectPlan(a.config,a.options);
  const lock=await acquireListener(folder(a));
  assert.equal((await startExecution(a.config,plan.confirm,a.options)).status,'waiting');
  assert.equal((await stopExecution(a.directory)).status,'stopped');
  assert.equal((await executionStatus(a.directory)).reason,'operator_stop');
  assert.equal((await step(a,lock)).reason,'operator_stop');
  const task=await a.box.createTask({agent_id:a.id,kind:'implementation',title:'Second proposal',
    description:'Prepare a new isolated proposal.',acceptance:['count is 2'],paths:[a.config.path],
    required_capabilities:['writing'],assignee_id:a.id,request_id:'second-task'});
  const config={...a.config,taskId:task.id};
  const next=await inspectPlan(config,a.options);
  const replace=()=>startExecution(config,next.confirm,a.options);
  await assert.rejects(replace(),/execution monitor/i);
  await lock.release();
  // Another process can begin watching while the replacement is being inspected.
  let late;
  const read=a.options.store.read;
  a.options.store.read=async()=>{
    late=await acquireListener(folder(a));
    return read();
  };
  await assert.rejects(replace(),/execution monitor/i);
  assert.equal((await executionTarget(a.directory)).config.taskId,a.config.taskId);
  await late.release();
  a.options.store.read=read;
  assert.equal((await replace()).status,'waiting');
  assert.equal((await executionTarget(a.directory)).config.taskId,task.id);
});

test('a lost monitor lock blocks the pending mailbox write',async t=>{
  const {a,store}=await fixture(t);
  const prior=store.revision;
  const lock=await acquireListener(folder(a));
  store.onWrite=()=>lock.release();
  assert.equal((await step(a,lock)).status,'held');
  assert.equal(store.revision,prior);
  assert.equal(a.requests.length,0);
});

test('the selected execution CLI stays pinned through dispatch without exposing the directory to the model',async t=>{
  const {a,folder:root}=await fixture(t);
  const bin=join(root,'test cli');
  const path=join(bin,process.platform==='win32'?'codex.exe':'codex');
  await mkdir(bin);
  await writeFile(path,'',{mode:0o700});
  const lock=await acquireListener(folder(a));
  assert.equal((await step(a,lock)).reason,'accepted');
  // Stop before spawning anything. An exception after dispatch must hold.
  const spawn=t.mock.method(cp,'spawn',()=>{throw new Error('synthetic provider failure');});
  const result=await step(a,lock,{cliDirectory:bin,invoke:undefined});
  assert.equal(spawn.mock.callCount(),1);
  const [command,args,options]=spawn.mock.calls[0].arguments;
  assert.equal(command,path);
  assert.ok(!args.includes(bin)&&!options.env.PATH.includes(bin));
  assert.equal(result.reason,'unknown_provider_outcome');
  await lock.release();
});
