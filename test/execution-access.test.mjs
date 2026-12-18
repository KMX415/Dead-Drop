import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { call } from '../tools.mjs';
import { projectRoom } from '../rooms.mjs';
import { authorizeExecution } from '../execution-access.mjs';

const repo = 'example/isolated', path = 'src/file.txt';
async function fixture() {
  let time = 100000, nonce = 0;
  const now = () => time, key = () => 'k'+(++nonce);
  const store = {
    repo,state:emptyState(), revision:0,
    async read() { return {state:structuredClone(this.state),sha:this.revision}; },
    async write(state,sha) { assert.equal(sha,this.revision++); this.state=structuredClone(state); },
  };
  const books = new Map();
  const policy = login => ({version:1,repo,owner:login,allowed_paths:['src'],
    allowed_kinds:['implementation','testing','documentation','review'],allow_unassigned:false,
    max_active_tasks:2,max_chain_depth:2,max_handoffs:4,max_task_minutes:5,
    expires_at:new Date(900000).toISOString()});
  const box = login => new Mailbox(store,login,now,async()=>policy(login),undefined,id=>books.get(id));
  const team = box('team'), other = box('other');
  async function worker(label, capabilities, client=team) {
    const {id} = await client.join({label,task:'Synthetic test'});
    await client.updateAgent({agent_id:id,expected_revision:0,provider:'test',capabilities,paths:['src'],lease_minutes:20});
    books.set(id,{contacts:[]});
    return id;
  }
  const builder = await worker('Builder',['write']);
  const reviewer = await worker('Reviewer',['review']);
  const sender = await worker('Sender',['write']);
  const external = await worker('Peer',['review','write'],other);
  const client = id => id === external ? other : team;
  function grant(id, peerId, kinds, extra={}) {
    const entry = {peerId,kinds,paths:['src'],expiresAt:850000,delegate:false,wake:true,...extra};
    books.get(id).contacts.push(entry);
    return entry;
  }
  const delegate = grant(builder,reviewer,['review'],{delegate:true,wake:false});
  const inbound = grant(reviewer,builder,['review_submission']);
  const create = ({assignee_id=builder,...patch}={}) => call(client(patch.agent_id),'create_task',{
    agent_id:builder,title:'Improve clarity',description:'Edit fixture',acceptance:['Clear text'],
    ...(assignee_id && {assignee_id}),paths:[path],required_capabilities:['write'],request_id:key(),...patch,
  });
  const update = (task,action,patch={}) => call(client(task.assigneeId),'update_task',{
    agent_id:task.assigneeId,task_id:task.id,expected_revision:task.revision,action,summary:'Test change',
    request_id:key(),...patch,
  });
  const route = (task,patch={}) => call(client(task.createdBy),'route_task',{
    agent_id:task.createdBy,task_id:task.id,expected_revision:task.revision,request_id:key(),
    summary:'Test assignment',next_steps:['Edit file'],trusted_only:true,timeout_minutes:1,...patch,
  });
  const agree = (id,patch={}) => call(client(id),'set_collaboration_agreement',{
    agent_id:id,peer_owner:id===external?'team':'other',allowed_kinds:['review'],allowed_paths:['src'],
    expires_at:new Date(800000).toISOString(),request_id:key(),...patch,
  });
  const run = (task,patch={}) => {
    const actorId = patch.actorId ?? builder;
    const login = client(actorId).login;
    return authorizeExecution({state:store.state,task,actorId,login,policy:policy(login),book:books.get(actorId),
      now:now(),role:'builder',path,...patch});
  };
  const review = (task,patch={}) => run(task,{role:'reviewer',actorId:reviewer,peerId:builder,...patch});
  return {store,books,team,builder,reviewer,sender,external,grant,delegate,inbound,create,update,route,agree,
    run,review,policy,now,tick:ms=>time+=ms};
}

test('builder finds a trusted independent reviewer for each supported task, without shared writes',async()=>{
  const {store,reviewer,create,run} = await fixture();
  for (const kind of ['implementation','testing','documentation']) {
    const task = await create({kind});
    const before = structuredClone(store.state);
    assert.deepEqual(run(task),{reviewerId:reviewer});
    assert.deepEqual(run(task,{peerId:reviewer}),{reviewerId:reviewer});
    assert.deepEqual(store.state,before);
  }
});

test('the consultation peer cannot double as reviewer even with a separate review grant',async()=>{
  const {builder,reviewer,external,create,run,agree,grant}=await fixture();
  const task=await create();
  const consultantId=reviewer;
  assert.deepEqual(run(task,{consultantId}),{reviewerId:null});
  assert.throws(()=>run(task,{consultantId,peerId:reviewer}),/consultation peer/);
  grant(builder,external,['review'],{delegate:true});
  await agree(builder);
  await agree(external);
  assert.deepEqual(run(task,{consultantId}),{reviewerId:external});
});

test('reject stale, ambiguous, unassigned, unsupported and expanded task scopes',async()=>{
  const {store,create,run,update} = await fixture();
  const task = await create();
  for (const path of ['src','src/other.txt','src/../file.txt','src/file.txt/','/src/file.txt']) {
    assert.throws(()=>run(task,{path}),/path|single/);
  }
  for (const patch of [{paths:['src']},{paths:[path,'src/other.txt']},{kind:'review'},{kind:'research'},
    {assignee_id:null}]) {
    const changed = await create(patch);
    assert.throws(()=>run(changed),/assigned|single/);
  }
  const active = await update(task,'accept');
  assert.throws(()=>run(task),/current task/);
  const blocked = await update(active,'block');
  assert.throws(()=>run(blocked),/in-progress/);
  store.state.tasks.push(blocked);
  assert.throws(()=>run(blocked),/current task/);
});

test('linked workflow features and pending decisions cannot be bypassed',async()=>{
  const {store,create,run} = await fixture();
  const task = await create();
  for (const key of ['contractId','contractDigest','goalId','negotiationId','lessonIds','lessons',
    'decisionReceipts','lessonDecisions','lessonRetryReceipts']) {
    store.state.tasks[0][key] = ['link'];
    assert.throws(()=>run(store.state.tasks[0]),/plain tasks/);
    delete store.state.tasks[0][key];
  }
  store.state.decisions = [{blockedTaskIds:[task.id]}];
  assert.throws(()=>run(task),/plain tasks/);
});

test('both roles enforce exact registered account, policy, capabilities, paths and lease',async()=>{
  const {store,builder,reviewer,create,run,review,policy,now} = await fixture();
  const task = await create();
  for (const [check,id] of [[run,builder],[review,reviewer]]) {
    for (const patch of [{policy:null},{policy:policy('wrong')},{login:'wrong'},{role:'admin'},
      {policy:{...policy('team'),expires_at:new Date(now()).toISOString()}},
      {policy:{...policy('team'),allowed_paths:['src-other']}},
      {policy:{...policy('team'),allowed_kinds:['implementation']}}]) {
      assert.throws(()=>check(task,patch));
    }
    const actor = store.state.agents[id], original = actor.profile;
    for (const patch of [{capabilities:[]},{paths:['src-other']},{availability:'busy'},{availableUntil:now()}]) {
      actor.profile = {...original,...patch};
      assert.throws(()=>check(task),/capabilities|available worker/);
    }
    actor.profile = original;
    delete store.state.agents[id];
    assert.throws(()=>check(task),/registered/);
    store.state.agents[id] = actor;
  }
  assert.throws(()=>run(task,{policy:{...policy('team'),allowed_kinds:['review']}}),/category/);
  assert.deepEqual(review(task,{policy:{...policy('team'),allowed_kinds:['review']}}),{reviewerId:reviewer});
});

test('active budget, dependencies and task deadline are mandatory at each check',async()=>{
  const {create,update,run,review,tick,policy} = await fixture();
  const active = await update(await create(),'accept');
  const next = await create();
  const single = {...policy('team'),max_active_tasks:1};
  assert.throws(()=>run(next,{policy:single}),/Active task limit/);
  assert.throws(()=>run({...next,id:'missing'}),/current task/);
  const dependent = await create({depends_on:[active.id]});
  assert.throws(()=>run(dependent),/Dependencies/);
  tick(300000);
  assert.throws(()=>run(active),/time budget/);
  assert.throws(()=>review(active),/time budget/);
});

test('no reviewer may wait only on initial selection, and a pin cannot switch to a newly eligible peer',async()=>{
  const {store,create,run,reviewer,builder,sender,delegate,grant,now} = await fixture();
  const task = await create();
  assert.deepEqual(run(task,{book:null}),{reviewerId:null});
  for (const patch of [{delegate:false},{kinds:['testing']},{paths:['src-other']},{revokedAt:now()},{expiresAt:now()}]) {
    const book = {contacts:[{...delegate,...patch}]};
    assert.deepEqual(run(task,{book}),{reviewerId:null});
    assert.throws(()=>run(task,{book,peerId:reviewer}),/no longer eligible/);
  }
  store.state.agents[sender].profile.capabilities.push('review');
  grant(builder,sender,['review'],{delegate:true});
  store.state.agents[reviewer].profile.availableUntil = now();
  assert.deepEqual(run(task),{reviewerId:sender});
  assert.throws(()=>run(task,{peerId:reviewer}),/no longer eligible/);
  assert.throws(()=>run(task,{peerId:null}),/pinned/);
});

test('later rounds require the original pinned reviewer even when another contact qualifies',async()=>{
  const {team,store,builder,reviewer,sender,create,update,run,grant} = await fixture();
  const task = await update(await create(),'accept');
  await team.startReviewCycle({agent_id:builder,task_id:task.id,reviewer_id:reviewer,
    expected_task_revision:task.revision,request_id:'start',summary:'Check result',artifacts:['hash']});
  store.state.agents[sender].profile.capabilities.push('review');
  grant(builder,sender,['review'],{delegate:true});
  assert.throws(()=>run(task),/original pinned reviewer/);
  assert.throws(()=>run(task,{peerId:sender}),/original pinned reviewer/);
  assert.deepEqual(run(task,{peerId:reviewer}),{reviewerId:reviewer});
});

test('reviewers only need inbound review_submission approval of the independent builder, never a delegation grant',async()=>{
  const {create,update,review,builder,reviewer,sender,inbound,now} = await fixture();
  const task = await update(await create(),'accept');
  assert.equal(inbound.delegate,false);
  assert.deepEqual(review(task),{reviewerId:reviewer});
  for (const patch of [{peerId:sender},{paths:['src-other']},{kinds:['review']},{wake:false},
    {delegate:true,wake:false},{revokedAt:now()},{expiresAt:now()}]) {
    assert.throws(()=>review(task,{book:{contacts:[{...inbound,...patch}]}}),/wake/);
  }
  assert.throws(()=>review(task,{peerId:sender}),/exact independent/);
  assert.throws(()=>review(task,{actorId:builder}),/capabilities|independent/);
});

test('incoming creator assignment needs a current scoped wake grant on every transition',async()=>{
  const {builder,sender,grant,create,update,run,now} = await fixture();
  const task = await create({agent_id:sender});
  assert.throws(()=>run(task),/accept_task/);
  const permission = grant(builder,sender,['accept_task']);
  assert.ok(run(task).reviewerId);
  const active = await update(task,'accept');
  assert.ok(run(active).reviewerId);
  permission.revokedAt = now();
  assert.throws(()=>run(active),/accept_task/);
});

test('trusted routing preserves the original creator after acceptance deletes task.routing',async()=>{
  const {builder,sender,reviewer,grant,create,route,run,update} = await fixture();
  grant(sender,builder,['implementation'],{delegate:true,wake:false});
  grant(builder,sender,['accept_task']);
  const {task} = await route(await create({agent_id:sender,assignee_id:null}));
  assert.equal(task.routing.trustedOnly,true);
  assert.deepEqual(run(task),{reviewerId:reviewer});
  const active = await update(task,'accept');
  assert.equal(active.routing,undefined);
  const progress = await update(active,'progress');
  assert.deepEqual(run(progress,{peerId:reviewer}),{reviewerId:reviewer});
});

test('profile-only, expired or malformed routes fail closed',async()=>{
  const {store,builder,sender,grant,create,route,run,update,tick} = await fixture();
  grant(sender,builder,['implementation'],{delegate:true,wake:false});
  grant(builder,sender,['accept_task']);
  const {task} = await route(await create({agent_id:sender,assignee_id:null}));
  const current = store.state.tasks[0];
  current.routing.trustedOnly = false;
  assert.throws(()=>run(current),/trusted route/);
  current.routing.trustedOnly = true;
  tick(60000);
  assert.throws(()=>run(task),/trusted route/);
  await update(task,'accept');
  const history = store.state.tasks[0].history;
  delete history[0].trustedOnly;
  history[0].fingerprint = JSON.stringify({action:'route'});
  assert.throws(()=>run(store.state.tasks[0]),/trusted route receipt/);
});

test('a third-party handoff cannot masquerade as trusted creator work after acceptance and progress',async()=>{
  const {sender,builder,reviewer,create,update,run,grant} = await fixture();
  grant(builder,sender,['accept_task']);
  const source = await update(await create({agent_id:sender,assignee_id:reviewer,required_capabilities:[]}),'accept');
  const next = await update(source,'handoff',{assignee_id:builder,next_steps:['Check result']});
  assert.throws(()=>run(next),/original creator/);
  const active = await update(next,'accept');
  const progress = await update(active,'progress');
  assert.throws(()=>run(progress),/original creator/);
});

test('independent contributors need bilateral task or review scope with live grants',async()=>{
  const {builder,external,grant,delegate,create,run,review,agree,tick} = await fixture();
  const inbound = await create({agent_id:external});
  grant(builder,external,['accept_task','review'],{delegate:true});
  grant(external,builder,['review_submission']);
  delegate.delegate = false;
  assert.throws(()=>run(inbound),/Bilateral task/);
  await agree(builder,{allowed_kinds:['review','implementation']});
  const self = await create();
  assert.deepEqual(run(self),{reviewerId:null});
  assert.throws(()=>review(self,{actorId:external}),/Bilateral review/);
  await agree(external,{expires_at:new Date(120000).toISOString()});
  assert.deepEqual(run(self),{reviewerId:external});
  assert.deepEqual(review(self,{actorId:external}),{reviewerId:external});
  assert.throws(()=>run(inbound),/Bilateral task/);
  tick(20000);
  assert.throws(()=>review(self,{actorId:external}),/Bilateral review/);
  assert.throws(()=>run(self,{peerId:external}),/eligible/);
  await agree(external,{allowed_kinds:['review','implementation']});
  assert.deepEqual(run(inbound),{reviewerId:external});
});

test('room authorization needs an intact open projection for this actor and cannot use outside peers',async()=>{
  const {store,team,builder,external,reviewer,grant,create,run,review,agree} = await fixture();
  const room = await team.createRoom({agent_id:builder,participant_ids:[external],title:'Edit',
    objective:'Scope file',completion:'Reviewed',request_id:'room'});
  const task = await create({room_id:room.id});
  const project = (id,login) => projectRoom(store.state,{roomId:room.id,agentId:id,login});
  assert.deepEqual(run(task,{state:project(builder,'team')}),{reviewerId:null});
  assert.throws(()=>run(task,{state:project(builder,'team'),peerId:reviewer}),/eligible/);
  assert.throws(()=>run(task),/current task/);
  grant(builder,external,['review'],{delegate:true});
  grant(external,builder,['review_submission']);
  await agree(builder); await agree(external);
  const state = project(builder,'team');
  assert.deepEqual(run(task,{state}),{reviewerId:external});
  assert.throws(()=>run(task,{state:{...state}}),/room/);
  assert.throws(()=>review(task,{state,actorId:external}),/room/);
  assert.deepEqual(review(task,{state:project(external,'other'),actorId:external}),{reviewerId:external});
  store.state.rooms[0].status = 'closed';
  assert.throws(()=>run(task,{state:project(builder,'team')}),/closed/);
});
