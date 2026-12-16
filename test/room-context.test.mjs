import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Mailbox } from '../mailbox.mjs';
import { handoffDigest } from '../handoffs.mjs';
import { skillDigest } from '../skills.mjs';
import { bindRoomWorkload } from '../coordination.mjs';

function fixture() {
  const now = Date.parse('2026-01-02T12:00:00Z');
  const worker = owner => ({id:owner+'/'+randomUUID(),owner});
  const me = worker('local'), peer = worker('peer'), third = worker('third');
  const members = [me,peer,third];
  const self = me.id, other = peer.id, outside = third.id;
  const room = {id:randomUUID(),title:'Header sorting',objective:'Fix order',completion:'All checks pass',
    participantIds:members.map(m=>m.id),createdBy:other,revision:8,status:'open',updatedAt:now};
  const state = {room,agents:Object.fromEntries(members.map(m=>[m.id,m])),messages:[],
    tasks:[],skills:[],handoffs:[],reviewCycles:[],checkpoints:[],workerRuns:[],claims:[]};
  const store = {reads:0,repo:'owner/project',async read(){this.reads++;return {state};},
    async write(){assert.fail('room context attempted a write');}};
  const policy = {version:1,repo:store.repo,owner:me.owner,allowed_kinds:['implementation','review'],
    allowed_paths:['src'],allow_unassigned:true,max_active_tasks:3,max_handoffs:2,max_chain_depth:3,
    max_task_minutes:20,expires_at:new Date(now+3600000).toISOString()};
  const mailbox = new Mailbox(store,me.owner,()=>now,async()=>policy);
  const read = args=>mailbox.getRoomContext({agent_id:self,room_id:room.id,...args});
  const message = (from, to, body, extra = {}) => state.messages.push({
    id:randomUUID(),sequence:state.messages.length+1,from,to,kind:'question',body,createdAt:now,acknowledgedBy:[],...extra
  });
  const task = (fields = {}) => {
    const record = {id:randomUUID(),title:'Check sort order',assigneeId:self,createdBy:other,status:'in_progress',
      updatedAt:now,revision:2,kind:'implementation',paths:['src'],requiredCapabilities:[],dependsOn:[],history:[],...fields};
    state.tasks.push(record);
    return record;
  };
  return {self,other,outside,room,policy,state,mailbox,store,read,message,task,now};
}

test('context requires one projected room, authenticated owner and exact worker membership',async()=>{
  const f=fixture();
  await assert.rejects(f.read({room_id:randomUUID()}),/exact room/);
  await assert.rejects(f.read({agent_id:f.other}),/authenticated/);
  f.room.participantIds = [f.other,f.outside];
  await assert.rejects(f.read(),/participating/);
  delete f.state.room;
  await assert.rejects(f.read(),/exact room/);
});

test('snapshot includes only two-way exact exchanges, preserves unread state and omits unrelated data',async()=>{
  const f=fixture();
  f.message(f.other,f.self,'What should be sorted?',{requestId:'unrelated-1',acknowledgedBy:[f.self]});
  f.message(f.self,f.other,'Headers',{kind:'answer',replyTo:f.state.messages[0].id});
  f.message(f.other,f.outside,'unrelated-2');
  f.message(f.other,'team','unrelated-3');
  f.message(f.other,'local','unrelated-4');
  f.message('unknown',f.self,'unrelated-5');
  f.message(f.self,f.self,'unrelated-6');
  f.message(f.other,f.self,'Which keys?');
  f.task({title:'unrelated-7',assigneeId:f.outside});
  f.task({title:'unrelated-8',assigneeId:null,status:'ready'});
  f.state.workerRuns.push({agentId:f.self,status:'running',id:'unrelated-9',leaseUntil:f.now-1});
  f.state.claims.push({task:'unrelated-10'});
  f.state.skills.push({id:'unrelated-11',createdBy:f.self});
  const before=structuredClone(f.state);
  const result=await f.read();
  assert.deepEqual(result.messages.map(m=>m.body),['Which keys?','Headers','What should be sorted?']);
  assert.equal(result.messages[2].acknowledged,true);
  assert.equal(result.messages[1].replyTo,result.messages[2].id);
  assert.equal(result.unfinishedRun,true);
  assert.equal(result.actions.length,1);
  assert.deepEqual(result.actions[0].inspect.args,{agent_id:f.self,room_id:f.room.id,unread_only:true,after:7,limit:1});
  assert.doesNotMatch(JSON.stringify(result),/unrelated/);
  assert.equal(f.store.reads,1);
  assert.deepEqual(f.state,before);
});

test('recover checkpoint, next steps, latest review and exact lesson metadata without history or skill contents',async()=>{
  const f=fixture();
  const skill={id:randomUUID(),version:2,title:'Check duplicates',status:'published',steps:['private-steps']};
  skill.digest=skillDigest(skill);
  f.state.skills.push(skill);
  const t=f.task({lessons:[{id:skill.id,digest:skill.digest,version:skill.version}],
    lessonDecisions:[{actorId:f.self,id:skill.id,action:'adopt',reason:'private-reason'}],
    history:[{summary:'Sorted headers',nextSteps:['Check duplicates'],fingerprint:'private-retry'}]});
  f.state.checkpoints.push({taskId:t.id,agentId:f.self,revision:3,taskRevision:t.revision,taskStatus:t.status,
    summary:'Local checkpoint',nextSteps:['Check tests'],updatedAt:f.now,history:[{summary:'private-history'}]},
    {taskId:t.id,agentId:f.other,summary:'private-peer'});
  f.state.reviewCycles.push({id:randomUUID(),taskId:t.id,builderId:f.self,reviewerId:f.other,revision:2,round:1,
    maxRounds:3,phase:'changes_requested',submittedTaskRevision:t.revision,updatedAt:f.now,
    history:[{summary:'private-earlier'},{summary:'Handle uppercase too',fingerprint:'private-retry'}]});
  const result=await f.read();
  assert.deepEqual(result.tasks[0].nextSteps,['Check duplicates']);
  assert.equal(result.checkpoints.length,1);
  assert.equal(result.checkpoints[0].needsRevalidation,false);
  assert.deepEqual(result.checkpoints[0].nextSteps,['Check tests']);
  assert.equal(result.reviewCycles[0].summary,'Handle uppercase too');
  assert.equal(result.reviewCycles[0].needsRevalidation,false);
  assert.deepEqual(result.tasks[0].lessons,[{id:skill.id,version:2,digest:skill.digest,title:skill.title,
    status:'published',decision:'adopt'}]);
  assert.deepEqual(result.actions.map(a=>a.kind),['recover_checkpoint','revise_submission']);
  assert.ok(result.actions.every(a=>a.inspect.args.room_id===f.room.id));
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  t.revision++;
  skill.title='Modified skill';
  const changed=await f.read();
  assert.equal(changed.reviewCycles[0].needsRevalidation,true);
  assert.equal(changed.checkpoints[0].needsRevalidation,true);
  assert.equal(changed.tasks[0].lessons[0].status,'unverified');
  assert.doesNotMatch(JSON.stringify(changed),/Modified skill/);
  t.status='completed';
  const completed=await f.read();
  assert.deepEqual(completed.tasks,[]);
  assert.equal(completed.checkpoints[0].needsRevalidation,true);
  assert.deepEqual(completed.actions,[]);
});

test('reviewers and handoff recipients see their active work and stale evidence never looks accepted',async()=>{
  const f=fixture();
  const work=f.task({assigneeId:f.other,createdBy:f.other});
  f.state.agents[f.self].profile={capabilities:['review']};
  f.state.reviewCycles.push({id:randomUUID(),taskId:work.id,builderId:f.other,reviewerId:f.self,revision:1,round:1,
    maxRounds:3,phase:'awaiting_review',submittedTaskRevision:2,updatedAt:f.now,history:[{summary:'Check my changes'}]});
  const h={id:randomUUID(),taskId:work.id,taskRevision:work.revision,senderId:f.other,recipientId:f.self,
    repository:'owner/project',commitSha:'a'.repeat(40),createdAt:f.now,artifacts:[],testEvidence:['private-evidence']};
  h.digest=handoffDigest(h);
  h.receipt={actorId:f.self,taskRevision:work.revision,manifestDigest:h.digest,verdict:'accepted'};
  f.state.handoffs.push(h);
  const result=await f.read();
  assert.equal(result.tasks[0].id,work.id);
  assert.equal(result.handoffs[0].verdict,'accepted');
  assert.equal(result.reviewCycles[0].summary,'Check my changes');
  assert.ok(result.actions.some(a=>a.kind==='review_submission'&&a.status==='actionable'));
  assert.doesNotMatch(JSON.stringify(result),/private-evidence/);
  h.receipt.actorId=f.outside;
  assert.equal((await f.read()).handoffs[0].verdict,null);
  h.receipt.actorId=f.self;
  work.revision++;
  assert.equal((await f.read()).handoffs[0].needsRevalidation,true);
  assert.equal((await f.read()).handoffs[0].verdict,null);
});

test('preserve local policy blocks and cross-room workload, suppress closed-room suggestions',async()=>{
  const f=fixture();
  f.task({status:'ready'});
  const ready=await f.read();
  assert.equal(ready.actions[0].status,'actionable');
  assert.equal(ready.actions[0].inspect.args.room_id,f.room.id);
  f.policy.max_active_tasks=1;
  bindRoomWorkload(f.state,{tasks:[{assigneeId:f.self,status:'in_progress',title:'hidden elsewhere'}]},f.room,f.self);
  const busy=await f.read();
  assert.equal(busy.actions[0].status,'blocked');
  assert.match(JSON.stringify(busy),/Active task limit/);
  assert.doesNotMatch(JSON.stringify(busy),/hidden elsewhere/);
  f.policy.expires_at=new Date(f.now).toISOString();
  assert.equal((await f.read()).policyExpired,true);
  f.mailbox.readPolicy=async()=>null;
  assert.equal((await f.read()).actions[0].status,'blocked');
  f.mailbox.readPolicy=async()=>{throw Error('sensitive failure details');};
  const broken=await f.read();
  assert.equal(broken.policyError,true);
  assert.equal(broken.actions[0].status,'blocked');
  assert.doesNotMatch(JSON.stringify(broken),/sensitive failure details/);
  f.room.status='closed';
  assert.deepEqual((await f.read()).actions,[]);
});

test('one offset pages each section independently so a busy inbox cannot crowd out tasks',async()=>{
  const f=fixture();
  for(let i=0;i<60;i++)f.message(f.other,f.self,'x'.repeat(4000));
  for(let i=0;i<3;i++)f.task({title:'Work '+i,updatedAt:f.now+i});
  for(const args of [{after:-1},{limit:0},{after:'1'},{limit:26},{limit:1.5}]) {
    await assert.rejects(f.read(args),/pagination/);
  }
  const first=await f.read({limit:2});
  assert.equal(first.messages[0].body.length,500);
  assert.equal(first.messages[0].sequence,60);
  assert.equal(first.counts.messages,60);
  assert.deepEqual(first.tasks.map(t=>t.title),['Work 2','Work 1']);
  const second=await f.read({limit:2,after:first.nextAfter});
  assert.equal(second.messages[0].sequence,58);
  assert.deepEqual(second.tasks.map(t=>t.title),['Work 0']);
  const end=await f.read({limit:25,after:50});
  assert.equal(end.messages.length,10);
  assert.equal(end.actions.length,13);
  assert.equal(end.hasMore,false);
  assert.equal(end.nextAfter,63);
});
