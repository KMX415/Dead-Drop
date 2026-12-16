import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { eligibility } from '../coordination.mjs';
import { projectRoom, roomStore, validateRoomId } from '../rooms.mjs';
import { skillDigest } from '../skills.mjs';

function fixture() {
  let time = 1000;
  const now = () => ++time;
  const store = {
    repo:'test/rooms', state:emptyState(), version:0,
    async read(revision) {
      if (revision !== undefined) assert.equal(revision,this.version);
      return {state:structuredClone(this.state),sha:this.version};
    },
    async write(state,sha,options) {
      await options?.beforeWrite?.();
      if (sha !== this.version) throw Object.assign(new Error('Stale write'),{status:409});
      this.state = structuredClone(state);
      this.version++;
    },
    async verify() { return 'owner'; },
    async probeRevision() { return {revision:this.version}; },
  };
  function worker(login) {
    const id = login + '/' + randomUUID();
    store.state.agents[id] = {id,owner:login,task:'default worker task',seenAt:time};
    return {id,login,client:new Mailbox(store,login,now)};
  }
  const owner = worker('owner'), second = worker('owner'), peer = worker('peer');
  const args = {agent_id:owner.id,title:'Parser',objective:'Handle empty input',completion:'Tests green',
    participant_ids:[peer.id],request_id:'create'};
  const create = patch => owner.client.createRoom({...args,...patch});
  const scope = (room,user = owner) => ({roomId:room.id,agentId:user.id,login:user.login,now});
  const client = (room,user = owner,opts) => new Mailbox(roomStore(store,{...scope(room,user),...opts}),user.login,now);
  const close = (room,patch) => owner.client.closeRoom({agent_id:owner.id,room_id:room.id,expected_revision:room.revision,
    summary:'Complete',request_id:'close',...patch});
  const list = (user = owner,opts) => user.client.listRooms({agent_id:user.id,...opts});
  return {store,owner,second,peer,create,close,list,client,scope};
}

test('room registry starts absent, creation grants no other changes, retries preserve immutable membership', async () => {
  const {store,owner,second,peer,create,list} = fixture();
  assert.deepEqual((await list()).rooms,[]);
  assert.equal(store.state.rooms,undefined);
  const before = structuredClone(store.state);
  const room = await create();
  assert.equal(validateRoomId(room.id),room.id);
  assert.deepEqual(room.participantIds,[owner.id,peer.id]);
  assert.equal(room.status,'open');
  assert.equal(room.revision,1);
  assert.equal(room.createdBy,owner.id);
  const {rooms,...root} = store.state;
  assert.deepEqual(root,before);
  assert.equal(rooms.length,1);
  assert.deepEqual(await create({participant_ids:[peer.id,owner.id]}),room);
  for (const patch of [{participant_ids:[second.id]}, {completion:'Skip tests'}, {title:'Other'}, {objective:'Other'}]) {
    await assert.rejects(create(patch),/different content/);
  }
  assert.equal(store.version,1);
  assert.deepEqual((await list(second)).rooms,[]);
  assert.deepEqual((await list(peer)).rooms,[room]);
  assert.ok(!Object.hasOwn(room,'requestId') && !Object.hasOwn(room,'messages'));
});

test('reject malformed IDs, unauthorized workers, invalid participants and unbounded input', async () => {
  const {store,owner,peer,create,list} = fixture();
  for (const invalid of [undefined,null,'','a','../other',randomUUID()+' ',{id:randomUUID()}]) {
    assert.throws(() => validateRoomId(invalid),/room_id/);
  }
  for (const ids of [null,[],[owner.id],[peer.id,peer.id],['team'],['peer'],[peer.id+' '],['unknown/'+randomUUID()],
    [123],Array.from({length:21},() => 'other/'+randomUUID())]) {
    await assert.rejects(create({participant_ids:ids}));
  }
  for (const patch of [{title:'  '},{title:'a'.repeat(201)},{objective:'a'.repeat(2001)},
    {completion:[]},{request_id:'a'.repeat(121)},{agent_id:peer.id}]) {
    await assert.rejects(create(patch));
  }
  for (const options of [{status:'unknown'},{limit:0},{limit:101},{after:0.1},{after:-1}]) {
    await assert.rejects(list(owner,options));
  }
  assert.equal(store.version,0);
});

test('simultaneous creation has one receipt and an exact retry still works at capacity', async () => {
  const {create,store,list} = fixture();
  const [a,b] = await Promise.all([create(),create()]);
  assert.deepEqual(a,b);
  assert.equal(store.version,1);
  for (let i=1; i<100; i++) await create({request_id:'r'+i});
  assert.equal((await list(undefined,{limit:100})).rooms.length,100);
  await assert.rejects(create({request_id:'overflow'}),/registry full/);
  assert.deepEqual(await create(),a);
  assert.equal(store.version,100);
});

test('room pagination is per exact member, filter and insertion order, with no message contents', async () => {
  const {owner,second,create,list,client,close} = fixture();
  const a = await create();
  const middle = await create({request_id:'other',participant_ids:[second.id]});
  const b = await create({request_id:'third'});
  await client(a).send({agent_id:owner.id,to:a.participantIds[1],body:'private room message',request_id:'message'});
  await close(b);
  const all = await list();
  assert.deepEqual(all.rooms.map(room => room.id),[a.id,middle.id,b.id]);
  assert.doesNotMatch(JSON.stringify(all),/private room message|messages|requestId/);
  const first = await list(owner,{limit:1});
  assert.equal(first.nextAfter,1);
  assert.equal(first.hasMore,true);
  const tail = await list(owner,{after:first.nextAfter});
  assert.equal(tail.nextAfter,3);
  assert.equal(tail.hasMore,false);
  assert.deepEqual(tail.rooms,all.rooms.slice(1));
  assert.deepEqual((await list(second)).rooms,[tail.rooms[0]]);
  assert.deepEqual((await list(owner,{status:'closed'})).rooms,[tail.rooms[1]]);
  assert.equal((await list(owner,{status:'open'})).rooms.length,2);
});

test('only creator can close the latest revision, preserving prior retry receipts and history', async () => {
  const {store,owner,peer,create,list,close,client,scope} = fixture();
  const room = await create();
  await assert.rejects(peer.client.closeRoom({agent_id:peer.id,room_id:room.id,expected_revision:1,
    summary:'Done',request_id:'closure'}),/creator/);
  const args = {agent_id:owner.id,to:peer.id,body:'Question',kind:'question',request_id:'q'};
  const message = await client(room).send(args);
  await assert.rejects(close(room),/revision changed/);
  const [current] = (await list()).rooms;
  assert.equal(current.revision,2);
  assert.ok(current.updatedAt > room.createdAt);
  const closed = await close(current);
  assert.equal(closed.status,'closed');
  assert.equal(closed.summary,'Complete');
  assert.equal(closed.revision,3);
  const published = store.version;
  assert.deepEqual(await close(current),closed);
  assert.deepEqual(await create(),closed);
  await assert.rejects(close(current,{summary:'Incorrect'}),/different content/);
  await assert.rejects(close(closed,{request_id:'new'}),/closed/);
  await assert.rejects(roomStore(store,{...scope(room),requireOpen:true}).read(),/closed/);
  assert.deepEqual(await client(room).send(args),message);
  await assert.rejects(client(room).send({...args,request_id:'another'}),/closed/);
  assert.deepEqual((await client(room,peer).inbox({agent_id:peer.id})).messages,[message]);
  assert.equal(store.version,published);
});

test('open, active and blocked tasks prevent closure until explicitly resolved', async () => {
  const {owner,peer,create,close,client,list} = fixture();
  const room = await create();
  const task = await client(room).createTask({agent_id:owner.id,assignee_id:peer.id,title:'Add tests',
    description:'Add coverage',acceptance:['CI passes'],request_id:'create'});
  let current = task;
  for (const action of ['accept','block','cancel']) {
    await assert.rejects(close((await list()).rooms[0]),/open tasks/);
    const actor = action === 'cancel' ? owner : peer;
    current = await client(room,actor).updateTask({agent_id:actor.id,task_id:task.id,
      action,expected_revision:current.revision,summary:action,request_id:action});
  }
  assert.equal((await close((await list()).rooms[0])).status,'closed');
});

test('room projection includes only member profiles, global claims, own run status and applicable skill pins', async () => {
  const {owner,second,peer,create,store,scope,client} = fixture();
  const room = await create();
  function skill(title) {
    const item = {id:randomUUID(),name:'example',version:1,status:'published',createdBy:peer.id,title,
      uses:[{summary:'outside use'}],reviews:[{summary:'outside review'}]};
    return {...item,digest:skillDigest(item)};
  }
  const lesson = skill('Target lesson');
  store.state.skills = [lesson,skill('Unrelated lesson')];
  store.state.workerRuns = [owner,peer].map(worker => ({id:randomUUID(),agentId:worker.id,status:'running',evidence:['outside evidence']}));
  store.state.claims = [{agentId:second.id,paths:['src'],expiresAt:100000}];
  store.state.messages = [{body:'default inbox'}];
  store.state.tasks = [{title:'global task'}];
  const args = {agent_id:owner.id,title:'Add tests',description:'Room test',acceptance:['Tests green'],
    lesson_ids:[lesson.id],request_id:'lesson',assignee_id:peer.id};
  const unpinned = projectRoom(store.state,scope(room));
  assert.deepEqual(unpinned.skills,[]);
  assert.deepEqual(unpinned.claims,store.state.claims);
  assert.deepEqual(Object.keys(unpinned.agents),[owner.id,peer.id]);
  assert.deepEqual(unpinned.workerRuns.map(r => r.agentId),[owner.id]);
  assert.doesNotMatch(JSON.stringify(unpinned),/default inbox|global task|outside evidence|default worker task/);
  await assert.rejects(client(room).createTask(args),/Missing or modified lesson/);
  const task = await client(room,owner,{lessonIds:args.lesson_ids}).createTask(args);
  const pinned = projectRoom(store.state,scope(room));
  assert.deepEqual(pinned.skills.map(s => s.id),[lesson.id]);
  assert.doesNotMatch(JSON.stringify(pinned),/Unrelated lesson|outside use|outside review/);
  const inspect = () => client(room,peer).getTaskLessons({task_id:task.id,agent_id:peer.id});
  assert.equal((await inspect()).lessons[0].title,'Target lesson');
  store.state.skills[0].title = 'Changed';
  await assert.rejects(inspect(),/modified lesson/);
});

test('snapshot binding, guard forwarding, no-op writes and projecting unrelated root fields', async () => {
  const {store,owner,create,scope,list} = fixture();
  const room = await create();
  const other = await create({request_id:'second'});
  const view = roomStore(store,scope(room));
  assert.equal(view.repo,store.repo);
  assert.equal(await view.verify(),'owner');
  const {revision} = await view.probeRevision();
  const {state,sha} = await view.read(revision);
  assert.equal(sha,revision);
  await assert.rejects(view.write(structuredClone(state),sha),/snapshot/);
  await assert.rejects(view.write(state,sha+1),/snapshot/);
  await assert.rejects(roomStore(store,scope(other)).write(state,sha),/snapshot/);
  const before = structuredClone(store.state);
  state.agents[owner.id].owner = 'someone';
  state.claims.push({task:'outside'});
  state.room.title = 'Forged metadata';
  await view.write(state,sha);
  assert.deepEqual(store.state,before);
  assert.equal(store.version,revision);
  const fresh = await view.read();
  fresh.state.messages.push({body:'cannot publish'});
  await assert.rejects(view.write(fresh.state,fresh.sha,{beforeWrite:async () => {throw Error('revoked');}}),/revoked/);
  assert.deepEqual(store.state,before);
  assert.deepEqual((await list()).rooms,[room,other]);
});

test('workload crosses rooms and the original mailbox even when a snapshot spoofs aggregate fields', async () => {
  const {store,owner,create,scope} = fixture();
  const room = await create();
  const other = await create({request_id:'other'});
  const policy = {expires_at:'2099-01-01T00:00:00Z',max_active_tasks:1,allowed_kinds:['review'],allowed_paths:['src']};
  const target = {id:randomUUID(),status:'ready',kind:'review',paths:['src'],assigneeId:owner.id,dependsOn:[]};
  const active = {id:randomUUID(),status:'blocked',title:'Outside title',assigneeId:owner.id};
  store.state.rooms[1].tasks.push(active);
  store.state.activeElsewhere = 0;
  store.state.room = {id:other.id};
  for (const state of [store.state,{...projectRoom(store.state,scope(room))}]) {
    const result = eligibility(state,state.agents[owner.id],target,policy,1000);
    assert.deepEqual(result.reasons,['Active task limit reached']);
  }
  assert.doesNotMatch(JSON.stringify(projectRoom(store.state,scope(room))),/Outside title/);
  active.status = 'completed';
  const view = projectRoom(store.state,scope(room));
  assert.equal(eligibility(view,view.agents[owner.id],target,policy,1000).allowed,true);
});

test('malformed worker registry or duplicate room IDs cannot redirect a projection', async () => {
  const {create,owner,second,peer,store,scope} = fixture();
  const room = await create();
  assert.throws(() => projectRoom(store.state,scope(room,second)),/membership/);
  assert.throws(() => projectRoom(store.state,{...scope(room),login:peer.login}),/worker/);
  const state = structuredClone(store.state);
  state.rooms.push(structuredClone(state.rooms[0]));
  assert.throws(() => projectRoom(state,scope(room)),/ambiguous/);
  state.rooms.pop();
  state.agents[owner.id].owner = 'outside';
  assert.throws(() => projectRoom(state,scope(room)),/worker/);
});
