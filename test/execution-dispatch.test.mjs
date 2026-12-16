import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { call } from '../tools.mjs';
import { manageContacts } from '../contacts.mjs';
import { manageExecution } from '../execute.mjs';
import { inspectPlan } from '../execution-plan.mjs';
import { startExecution, executionStep, executionStatus } from '../execution.mjs';

const repo = 'example/dispatch', login = 'owner', path = 'src/file';
const conflict = () => Object.assign(new Error('CAS conflict'),{status:409});
async function fixture(t,{room=false}={}) {
  const directory = await mkdtemp(join(tmpdir(),'dd-dispatch-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const write = (name,data) => writeFile(join(directory,name),JSON.stringify(data));
  let time = Date.parse('2030-01-01T00:00:00Z');
  const now = () => time, iso = ms => new Date(time+ms).toISOString();
  const store = {
    repo,state:emptyState(),revision:0,verifications:0,login,
    async verify() { this.verifications++; return this.login; },
    async read() { return {state:structuredClone(this.state),sha:this.revision}; },
    async write(state,sha,{beforeWrite}={}) {
      const hook = this.beforePublication;
      this.beforePublication = undefined;
      await hook?.();
      await beforeWrite?.();
      if (sha !== this.revision) throw conflict();
      this.state = structuredClone(state);
      this.revision++;
    },
  };
  const options = {directory,store,env:{},now,invoke:()=>assert.fail('Dispatch must never start a provider')};
  const mailbox = new Mailbox(store,login,now);
  async function worker(label) {
    const {id} = await mailbox.join({label,task:'Synthetic dispatch'});
    await mailbox.updateAgent({agent_id:id,expected_revision:0,provider:'fixture',
      capabilities:['writing','implementation','review'],paths:['src'],lease_minutes:60});
    return id;
  }
  const actor = await worker('Dispatcher'), first = await worker('First'), second = await worker('Second');
  await write('config.json',{repo});
  await write('mailbox-worker.json',{repo,login,agentId:actor});
  const policy = patch => write('autonomy.json',{version:1,repo,owner:login,allowed_paths:['src'],
    allowed_kinds:['implementation','review'],allow_unassigned:false,max_active_tasks:2,max_chain_depth:2,
    max_handoffs:2,max_task_minutes:20,expires_at:iso(3600000),...patch});
  await policy();
  async function grant(id,patch={}) {
    await write('grant.json',{peer_id:id,alias:id===first?'First':'Second',kinds:['implementation'],
      paths:['src'],delegate:true,wake:false,expires_at:iso(3600000),...patch});
    return manageContacts(['approve','--input',join(directory,'grant.json')],options);
  }
  const revoke = id => manageContacts(['revoke','--peer',id],options);
  const roomId = room ? (await mailbox.createRoom({agent_id:actor,title:'Private review',
    objective:'Verify isolation',completion:'Builder accepted',participant_ids:[first],request_id:'room'})).id : null;
  const scope = room ? {room_id:roomId} : {};
  const created = await call(mailbox,'create_task',{...scope,agent_id:actor,title:'Small change',
    description:'Improve one file',acceptance:['Clearer text'],paths:[path],kind:'implementation',
    required_capabilities:['writing'],request_id:'task'});
  const task = () => (room ? store.state.rooms[0] : store.state).tasks[0];
  const accept = () => call(mailbox,'update_task',{...scope,agent_id:task().assigneeId,task_id:created.id,
    expected_revision:task().revision,request_id:'accept',action:'accept',summary:'Picked up'});
  const config = {version:1,role:'dispatcher',repo,agentId:actor,path,taskId:created.id,roomId,
    expiresAt:iso(600000),timeoutMinutes:1,maxAttempts:2};
  const start = async () => {
    const {confirm} = await inspectPlan(config,options);
    await startExecution(config,confirm,options);
  };
  const step = async () => (await executionStep(options)).status;
  return {store,options,config,mailbox,actor,first,second,task,grant,revoke,policy,accept,start,step,iso,tick:ms=>time+=ms};
}

test('a sleeping watch cannot take over a newly authorized task after stop',async t=>{
  const {store,options,mailbox,actor,config,first,grant,start,step} = await fixture(t);
  await grant(first);
  await start();
  let polls=0;
  const result=await manageExecution(['watch'],{...options,sleep:async()=>{
    assert.equal(++polls,1);
    const stopped=await manageExecution(['stop'],options);
    assert.equal(stopped.reason,'operator_stop');
    const next=await call(mailbox,'create_task',{agent_id:actor,title:'New proposal',description:'Another change',
      acceptance:['Clearer text'],paths:[path],kind:'implementation',required_capabilities:['writing'],request_id:'second-task'});
    config.taskId=next.id;
    await start();
  }});
  assert.deepEqual(result,{status:'stopped',reason:'plan_changed'});
  assert.equal(store.state.tasks[1].routing,undefined);
  assert.equal((await manageExecution(['status'],options)).reason,'authorized');
  assert.equal(await step(),'progress');
  assert.equal(store.state.tasks[1].assigneeId,first);
});

test('offline status reports elapsed authorization before any new poll',async t=>{
  const {store,options,tick,start}=await fixture(t);
  await start();
  const verified=store.verifications;
  tick(600000);
  const result=await manageExecution(['status'],options);
  assert.equal(result.status,'expired');
  assert.equal(result.reason,'deadline');
  assert.equal(store.verifications,verified);
});

test('one confirmed plan routes exactly once and stops after the assigned builder accepts',async t=>{
  const {store,first,actor,task,grant,start,step,tick,accept} = await fixture(t);
  await grant(first);
  await start();
  const verified = store.verifications;
  assert.equal(await step(),'progress');
  assert.ok(store.verifications > verified);
  assert.equal(task().assigneeId,first);
  assert.equal(task().routing.trustedOnly,true);
  assert.equal(task().routing.requestedBy,actor);
  assert.equal(task().routing.timeoutMinutes,1);
  assert.equal(task().routing.maxAttempts,2);
  const sent = structuredClone(task());
  assert.equal(await step(),'waiting');
  tick(59999);
  assert.equal(await step(),'waiting');
  assert.deepEqual(task(),sent);
  await accept();
  const accepted = structuredClone(task());
  tick(61000);
  assert.equal(await step(),'completed');
  assert.deepEqual(task(),accepted);
  assert.equal(task().status,'in_progress');
  assert.equal(task().history.filter(h=>h.action==='route').length,1);
  assert.equal(store.state.messages.length,0);
});

test('confirmation is scoped to the exact current task, deadline, path, room and bounded retry plan',async t=>{
  const {config,options,task,iso} = await fixture(t);
  const {confirm} = await inspectPlan(config,options);
  await assert.rejects(startExecution({...config,maxAttempts:3},confirm,options),/confirm/);
  for (const patch of [{path:'src/other'},{maxAttempts:11},{timeoutMinutes:0},
    {expiresAt:iso(0)},{roomId:'00000000-0000-4000-8000-000000000000'}]) {
    await assert.rejects(inspectPlan({...config,...patch},options));
  }
  task().description = 'Changed during inspection';
  await assert.rejects(startExecution(config,confirm,options),/confirm/);
  assert.equal(task().assigneeId,null);
});

test('lost acknowledgement after publication reuses the recorded delivery on a later wake',async t=>{
  const {store,first,grant,start,step,task} = await fixture(t);
  await grant(first);
  await start();
  const write = store.write.bind(store);
  store.write = async (...args) => {
    await write(...args);
    throw Object.assign(new Error('Connection lost after publication'),{uncertain:true});
  };
  await assert.rejects(step(),/Connection lost/);
  const sent = structuredClone(task());
  store.write = write;
  assert.equal(sent.assigneeId,first);
  assert.equal(sent.history.length,1);
  assert.equal(await step(),'waiting');
  assert.deepEqual(task(),sent);
});

test('transient transport failures leave the exact journal bytes intact until explicit retry',async t=>{
  const {store,options,first,grant,start,step,task} = await fixture(t);
  await grant(first); await start();
  const folder = join(options.directory,'execution');
  const {id} = JSON.parse(await readFile(join(folder,'active.json'),'utf8'));
  const journal = () => readFile(join(folder,id+'.json'),'utf8');
  const original = await journal(), verify = store.verify;
  for (const sample of [{code:'ENETUNREACH'},{code:'ECONNRESET'},{status:503},{status:429},
    {retryAfterMs:5000},{uncertain:true},{message:'GitHub API unavailable'},{message:'Response lost'},
    {message:'Network interrupted'},{message:'Command timed out'},{message:'Lost receipt'}]) {
    const error = Object.assign(new Error('Transport failure'),sample);
    store.verify = async () => { throw error; };
    await assert.rejects(step(),actual=>actual===error);
    assert.equal(await journal(),original);
    assert.equal(task().assigneeId,null);
  }
  store.verify = verify;
  assert.equal(await step(),'progress');
  assert.equal(task().history.length,1);
});

test('a deterministic failure persists a sanitized hold and cannot silently resume',async t=>{
  const {store,options,first,grant,start,step,task} = await fixture(t);
  await grant(first); await start();
  store.login = 'changed-identity';
  assert.equal(await step(),'held');
  const status = await executionStatus(options.directory);
  assert.equal(status.reason,'operator_review_required');
  assert.doesNotMatch(JSON.stringify(status),/changed-identity|Active GitHub/);
  store.login = login;
  assert.equal(await step(),'held');
  assert.equal(task().assigneeId,null);
});

test('deadline permits one distinct fallback, then holds without resetting the budget',async t=>{
  const {first,second,task,grant,start,step,tick} = await fixture(t);
  await grant(first); await grant(second); await start();
  assert.equal(await step(),'progress');
  const initial = task().assigneeId;
  tick(60000);
  assert.equal(await step(),'progress');
  assert.notEqual(task().assigneeId,initial);
  assert.deepEqual(new Set(task().routing.attempted),new Set([first,second]));
  const last = structuredClone(task());
  tick(60000);
  assert.equal(await step(),'held');
  assert.deepEqual(task(),last);
});

test('a revoked delegate and an unapproved lookalike cannot receive a new dispatch',async t=>{
  const {first,task,grant,revoke,start,step} = await fixture(t);
  await grant(first); await start(); await revoke(first);
  assert.equal(await step(),'waiting');
  assert.equal(task().assigneeId,null);
  assert.equal(task().history.length,0);
});

test('availability and approval are rechecked after the wait, including expiry at the boundary',async t=>{
  const {store,first,second,grant,task,start,step,tick,iso} = await fixture(t);
  await grant(first);
  await grant(second,{expires_at:iso(60000)});
  store.state.agents[second].profile.availability = 'busy';
  await start();
  assert.equal(await step(),'progress');
  assert.equal(task().assigneeId,first);
  store.state.agents[second].profile.availability = 'available';
  tick(60000);
  assert.equal(await step(),'waiting');
  assert.deepEqual(task().routing.attempted,[first]);
});

test('stale execution deadlines and changed task purpose cannot be dispatched',async t=>{
  const expired = await fixture(t);
  await expired.grant(expired.first);
  await expired.start();
  expired.tick(600000);
  assert.equal(await expired.step(),'expired');
  assert.equal(expired.task().assigneeId,null);
  const changed = await fixture(t);
  await changed.grant(changed.first);
  await changed.start();
  changed.task().description = 'Unexpected different request';
  assert.equal(await changed.step(),'held');
  assert.equal(changed.task().assigneeId,null);
});

test('live policy narrows routing, including path, kind, expiry and handoff count',async t=>{
  for (const patch of [{allowed_paths:['src-other']},{allowed_kinds:['review']},
    {max_handoffs:0},{expires_at:'2029-12-31T23:59:59Z'}]) {
    const {first,task,grant,start,step,policy} = await fixture(t);
    await grant(first);
    await start();
    await policy(patch);
    assert.equal(await step(),'held');
    assert.equal(task().assigneeId,null);
    assert.equal(task().history.length,0);
  }
});

test('a room dispatch sees only participants and accepts only inside that room',async t=>{
  const {config,store,first,second,task,grant,start,step,accept} = await fixture(t,{room:true});
  await grant(second);
  await start();
  assert.equal(await step(),'waiting');
  assert.equal(task().assigneeId,null);
  await grant(first);
  assert.equal(await step(),'progress');
  assert.equal(task().assigneeId,first);
  assert.equal(task().routing.trustedOnly,true);
  assert.equal(store.state.rooms[0].id,config.roomId);
  assert.equal(store.state.tasks?.length ?? 0,0);
  await accept();
  assert.equal(await step(),'completed');
  assert.equal(task().assigneeId,first);
});

test('a competing acceptance wins a retry race without transferring work',async t=>{
  const {first,second,task,store,grant,start,step,tick,accept} = await fixture(t);
  await grant(first); await grant(second);
  await start(); await step();
  const chosen = task().assigneeId;
  tick(60000);
  store.beforePublication = accept;
  assert.equal(await step(),'completed');
  assert.equal(task().assigneeId,chosen);
  assert.equal(task().status,'in_progress');
  assert.deepEqual(task().history.map(h=>h.action),['route','accept']);
});

test('an unrelated assignment accepted during a race cannot count as this delivery',async t=>{
  const {actor,first,second,task,store,mailbox,grant,start,step,accept} = await fixture(t);
  await grant(first); await start();
  store.beforePublication = async () => {
    await mailbox.updateTask({agent_id:actor,task_id:task().id,expected_revision:task().revision,
      request_id:'manual-assign',action:'assign',assignee_id:second,summary:'Different operator assignment'});
    await accept();
  };
  assert.equal(await step(),'held');
  assert.equal(task().assigneeId,second);
  assert.deepEqual(task().history.map(h=>h.action),['assign','accept']);
});

test('job expiry between selection and publication prevents sending the staged route',async t=>{
  const {first,task,store,grant,start,step,tick} = await fixture(t);
  await grant(first); await start();
  store.beforePublication = () => tick(600000);
  assert.equal(await step(),'expired');
  assert.equal(task().assigneeId,null);
});

test('revocation at the publication guard stops an already staged room route',async t=>{
  const {first,task,store,grant,revoke,start,step} = await fixture(t,{room:true});
  await grant(first);
  await start();
  store.beforePublication = () => revoke(first);
  assert.equal(await step(),'held');
  assert.equal(task().assigneeId,null);
  assert.equal(task().history.length,0);
});

test('switching GitHub accounts after selection stops the pending dispatch at publication',async t=>{
  const {first,task,store,grant,start,step} = await fixture(t);
  await grant(first);
  await start();
  store.beforePublication = () => { store.login = 'other-account'; };
  assert.equal(await step(),'held');
  assert.equal(task().assigneeId,null);
  assert.equal(task().history.length,0);
});
