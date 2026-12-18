import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {manageContacts} from '../contacts.mjs';
import {manageExecution} from '../execute.mjs';
import {emptyState} from '../github.mjs';
import {Mailbox} from '../mailbox.mjs';

test('an unchanged mailbox still triggers dispatch at each acceptance deadline', {timeout:30000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'dd-listen-dispatch-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const write=(name,value)=>writeFile(join(directory,name),JSON.stringify(value));
  const repo='example/dispatch', login='owner', path='src/example.json';
  const start=Date.parse('2030-01-01T00:00:00Z');
  let elapsed=0, state=emptyState(), revision=0;
  const now=()=>start+elapsed;
  const iso=ms=>new Date(start+ms).toISOString();
  const probes=[];
  const store={
    repo,verify:async()=>login,
    async probeRevision() {
      probes.push({elapsed,revision});
      return {revision:revision.toString(16).padStart(40,'0')};
    },
    async read(){return {state:structuredClone(state),sha:revision};},
    async write(next,sha,{beforeWrite}={}) {
      await beforeWrite?.();
      assert.equal(sha,revision);
      state=structuredClone(next);
      revision++;
    },
  };
  const options={directory,store,env:{},now,invoke:()=>assert.fail('Unexpected provider call'),
    // Advance to the listener's actual next check. Avoid hundreds of real
    // filesystem reads simulating one-second stop checks under CI load.
    sleep:async ms=>{
      const {nextCheckAt}=JSON.parse(await readFile(join(directory,'listener-state.json'),'utf8'));
      assert.ok(ms>0 && nextCheckAt>=now()+ms && nextCheckAt<=start+180000);
      elapsed=nextCheckAt-start;
    }};
  const box=new Mailbox(store,login,now);
  async function worker(label) {
    const {id}=await box.join({label,task:'Synthetic dispatch'});
    await box.updateAgent({agent_id:id,expected_revision:0,provider:'fixture',
      capabilities:['writing','implementation'],paths:[path],lease_minutes:60});
    return id;
  }
  const agentId=await worker('Dispatcher');
  await write('config.json',{repo});
  await write('mailbox-worker.json',{repo,login,agentId});
  await write('autonomy.json',{version:1,repo,owner:login,allowed_paths:[path],
    allowed_kinds:['implementation'],allow_unassigned:false,max_active_tasks:2,max_chain_depth:2,
    max_handoffs:2,max_task_minutes:20,expires_at:iso(3600000)});
  // The regular probes miss both deadlines. The five-minute refresh is too late.
  await write('listener.json',{activeSeconds:23,idleSeconds:300});
  const builders=[];
  for(const name of ['First','Second']) {
    const id=await worker(name);
    builders.push(id);
    await manageContacts(['approve','--peer',id,'--alias',name,'--kind','implementation',
      '--path',path,'--delegate','true','--wake','false','--expires-at',iso(3600000)],options);
  }
  const task=await box.createTask({agent_id:agentId,title:'Small change',kind:'implementation',
    description:'Improve one file',acceptance:['Clearer text'],paths:[path],
    required_capabilities:['writing'],request_id:'task'});
  const flags=['--role','dispatcher','--task',task.id,'--path',path,'--max-attempts','2',
    '--timeout-minutes','1','--expires-at',iso(180000)];
  const {confirm}=await manageExecution(['plan',...flags],options);
  await manageExecution(['authorize',...flags,'--confirm',confirm],options);

  // Both builders stay silent. Only the dispatcher can change the mailbox.
  const initial=revision;
  const result=await manageExecution(['listen'],options);
  const {history,routing}=state.tasks[0];
  assert.deepEqual(history.map(h=>[h.action,h.createdAt-start]),[['route',0],['route',60000]]);
  assert.deepEqual(new Set(routing.attempted),new Set(builders));
  assert.equal(revision,initial+2);
  for(const minute of [0,1]) {
    const waiting=probes.filter(p=>p.elapsed>minute*60000 && p.elapsed<(minute+1)*60000);
    assert.ok(waiting.length>1);
    assert.ok(waiting.every(p=>p.revision===initial+minute+1));
  }
  assert.equal(elapsed,120000);
  assert.equal(result.status,'held');
  assert.equal(result.reason,'delivery_budget');
  assert.equal(result.turns,0);
});
