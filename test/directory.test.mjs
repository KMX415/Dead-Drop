import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { call } from '../tools.mjs';
import { projectRoom } from '../rooms.mjs';

async function fixture() {
  let time = 100000;
  const now = () => time;
  const store = {
    state:emptyState(),revision:0,
    async read() { return {state:structuredClone(this.state),sha:this.revision}; },
    async write(state,sha) {
      if (sha !== this.revision) throw Object.assign(new Error('Conflict'),{status:409});
      this.state = structuredClone(state);
      this.revision++;
    },
  };
  const mine = new Mailbox(store,'team',now), other = new Mailbox(store,'partner',now);
  async function register(client, label) {
    const {id} = await client.join({label,task:'Private project notes'});
    await client.updateAgent({agent_id:id,expected_revision:0,provider:'test',capabilities:['review','testing'],
      paths:['src','docs'],lease_minutes:120});
    return id;
  }
  const a = await register(mine,'Sender');
  const b = await register(mine,'Peer');
  const c = await register(mine,'Peer');
  const d = await register(other,'External');
  const book = {contacts:[]};
  mine.readContacts = id => {
    assert.equal(id,a);
    return structuredClone(book);
  };
  const grant = (id,extra={}) => {
    const entry = {peerId:id,alias:'Private alias '+book.contacts.length,kinds:['implementation','review'],paths:['src'],
      expiresAt:time+300000,delegate:true,wake:false,...extra};
    book.contacts.push(entry);
    return entry;
  };
  const list = (patch={}) => call(mine,'list_contacts',{agent_id:a,...patch});
  const suggest = (patch={}) => call(mine,'recommend_agents',{agent_id:a,paths:['src/file'],...patch});
  const create = (patch={}) => call(mine,'create_task',{agent_id:a,title:'Verify source',description:'Review changes',
    paths:['src/file'],acceptance:['Checks pass'],required_capabilities:['testing'],request_id:'create',...patch});
  const forTask = (task,patch={}) => call(mine,'recommend_agents',{agent_id:a,task_id:task.id,...patch});
  const route = (task,patch={}) => call(mine,'route_task',{agent_id:a,task_id:task.id,expected_revision:task.revision,
    request_id:'route-'+task.revision,summary:'Verify',next_steps:['Inspect source'],timeout_minutes:1,max_attempts:2,...patch});
  const agree = (reverse=false,patch={}) => (reverse ? other : mine).setCollaborationAgreement({
    agent_id:reverse ? d : a,peer_owner:reverse ? 'team' : 'partner',allowed_paths:['src'],
    allowed_kinds:['implementation','review'],expires_at:new Date(time+200000).toISOString(),request_id:'agree',...patch});
  const room = (...ids) => mine.createRoom({agent_id:a,title:'Review',objective:'Check results',completion:'Reviewed',
    participant_ids:ids,request_id:'room'});
  return {store,mine,other,a,b,c,d,book,grant,list,suggest,create,forTask,route,agree,room,now,register,tick:(ms=60001)=>time+=ms};
}
const ids = page => page.agents.map(a => a.id);

test('six workers select a reviewer by identity, trust, lease, agreements and active review load', async () => {
  const {store,mine,a,b,c,d,register,grant,suggest,agree,create,now,tick} = await fixture();
  const wrongScope = await register(mine,'Adjacent project');
  const expired = await register(mine,'Short lease');
  assert.equal(Object.keys(store.state.agents).length,6);
  assert.equal(store.state.agents[c].label,store.state.agents[b].label);
  const local = grant(b);
  const partner = grant(d);
  grant(wrongScope,{paths:['src-other']});
  grant(expired);
  const profile = {provider:'test',capabilities:['review'],paths:['src'],lease_minutes:1};
  await mine.updateAgent({agent_id:expired,expected_revision:1,...profile});
  tick();
  await agree();
  // c looks just like b but has no grant. d has only a one-sided agreement.
  assert.deepEqual(ids(await suggest()),[b]);
  const task = await create({assignee_id:a});
  const active = await mine.updateTask({agent_id:a,task_id:task.id,expected_revision:task.revision,
    request_id:'accept',action:'accept',summary:'Started'});
  await mine.startReviewCycle({agent_id:a,task_id:task.id,reviewer_id:b,expected_task_revision:active.revision,
    artifacts:['fixture.diff'],request_id:'review',summary:'Check change'});
  await agree(true);
  const ranked = await suggest();
  assert.deepEqual(ids(ranked),[d,b]);
  assert.deepEqual(ranked.agents.map(row => row.workload),[0,1]);
  partner.revokedAt = now();
  assert.deepEqual(ids(await suggest()),[b]);
  local.revokedAt = now();
  assert.deepEqual(ids(await suggest()),[]);
  await mine.updateAgent({agent_id:expired,expected_revision:2,...profile});
  assert.deepEqual(ids(await suggest()),[expired]);
  assert.equal(store.state.reviewCycles[0].reviewerId,b);
});

test('directory separates discoverable profiles from local trust, distinguishes exact workers and pages without writes', async () => {
  const {store,a,b,c,d,grant,list,suggest,now,tick} = await fixture();
  const before = structuredClone(store.state);
  grant(b,{expiresAt:now()+1});
  grant(d,{revokedAt:now()});
  const first = await list({limit:1});
  assert.equal(first.contacts[0].id,b);
  assert.equal(first.contacts[0].trust,'trusted');
  assert.equal(first.contacts[0].alias,'Private alias 0');
  assert.equal(first.contacts[0].profile.provider,'test');
  assert.equal(first.hasMore,true);
  const rest = await list({after:first.nextAfter});
  assert.equal(rest.contacts.find(row => row.id === c).trust,'unknown');
  assert.equal(rest.contacts.find(row => row.id === d).trust,'revoked');
  assert.equal(rest.hasMore,false);
  assert.equal(JSON.stringify([first,rest]).includes('Private project notes'),false);
  assert.equal(rest.contacts.some(row => row.id === a),false);
  assert.deepEqual(ids(await suggest()),[b]);
  tick(1);
  const expired = (await list()).contacts.find(row => row.id === b);
  assert.equal(expired.trust,'expired');
  assert.equal(expired.delegate,false);
  assert.deepEqual(ids(await suggest()),[]);
  assert.deepEqual(store.state,before);
  await assert.rejects(list({agent_id:d}),/identity/);
  await assert.rejects(list({limit:101}),/pagination/);
  await assert.rejects(suggest({after:-1}),/pagination/);
});

test('recommendations require all capabilities, available leases, local delegation and every exact path', async () => {
  const {store,b,c,grant,suggest,now} = await fixture();
  const contact = grant(b);
  grant(c,{delegate:false,wake:true,kinds:['review_request','review']});
  assert.deepEqual(ids(await suggest({paths:['SRC\\File'],required_capabilities:['TESTING']})),[b]);
  for (const patch of [{paths:['src-other']},{paths:['src/file','docs']},{required_capabilities:['python']},{kind:'testing'}]) {
    assert.deepEqual(ids(await suggest(patch)),[]);
  }
  contact.paths = ['src/file'];
  assert.deepEqual(ids(await suggest({paths:['src']})),[]);
  const profile = store.state.agents[b].profile;
  const original = structuredClone(profile);
  for (const patch of [{availability:'busy'},{availability:'offline'},{availableUntil:now()},{capabilities:['testing']},{paths:['src-other']}]) {
    Object.assign(profile,original,patch);
    assert.deepEqual(ids(await suggest()),[]);
  }
  await assert.rejects(suggest({paths:[]}),/paths/);
  await assert.rejects(suggest({paths:['src/../docs']}),/path/);
  await assert.rejects(suggest({kind:'invalid'}),/kind/);
});

test('recommendations rank matching reviewed skills and prior collaborations after workload, without double-counting unrelated skills', async () => {
  const {store,mine,a,b,c,grant,suggest,create,forTask,route} = await fixture();
  grant(b); grant(c);
  const [first,second] = [b,c].sort((a,b) => a.localeCompare(b));
  assert.deepEqual(ids(await suggest()),[first,second]);
  const past = await create({assignee_id:first,request_id:'past'});
  for (const [index,action] of ['accept','complete'].entries()) {
    await mine.updateTask({agent_id:first,task_id:past.id,expected_revision:past.revision+index,action,
      summary:'Checked',request_id:action});
  }
  assert.equal((await suggest()).agents[0].priorCollaborations,1);
  const draft = await mine.createSkill({agent_id:second,name:'verify',title:'Verify',description:'Check changes',
    when_to_use:'Before review',steps:['Check diff'],validation:['Pass'],limitations:['Local only'],
    tags:['review','testing'],evidence:['Example checks'],request_id:'draft'});
  assert.equal((await suggest()).agents[0].id,first);
  const reviewed = await mine.reviewSkill({agent_id:a,skill_id:draft.id,expected_revision:draft.revision,request_id:'approve',
    verdict:'approve',summary:'Verified',evidence:['Fixture']});
  await mine.updateSkill({agent_id:second,skill_id:draft.id,expected_revision:reviewed.revision,
    request_id:'publish',action:'publish',summary:'Verified'});
  const one = await suggest({limit:1});
  assert.equal(one.agents[0].id,second);
  assert.equal(one.agents[0].matchingSkills,1);
  assert.deepEqual(ids(await suggest({after:one.nextAfter})),[first]);
  assert.deepEqual(ids(await suggest({kind:'implementation'})),[first,second]);
  const task = await create();
  assert.equal((await forTask(task)).agents[0].id,second);
  assert.equal((await route(task)).task.assigneeId,second);
  assert.deepEqual(ids(await suggest()),[first,second]);
  assert.equal((await suggest()).agents[1].workload,1);
  store.state.skills[0].title = 'Tampered';
  assert.equal((await suggest()).agents[1].matchingSkills,0);
});

test('task recommendations retain requirements, support peer review, honor local policy and do not downgrade to a different category', async () => {
  const {store,mine,b,c,grant,create,forTask,suggest,route,now} = await fixture();
  grant(b); grant(c,{kinds:['review']});
  store.state.agents[b].profile.capabilities = ['testing'];
  store.state.agents[c].profile.capabilities = ['review'];
  const task = await create();
  assert.deepEqual(ids(await forTask(task)),[b]);
  assert.deepEqual(ids(await forTask(task,{kind:'review'})),[c]);
  assert.deepEqual(ids(await forTask(task,{required_capabilities:['python']})),[]);
  await assert.rejects(forTask(task,{paths:['src']}),/task paths/);
  await assert.rejects(forTask(task,{kind:'testing'}),/task kind/);
  await assert.rejects(forTask({id:'missing'}),/not found/);
  mine.readPolicy = async () => ({allowed_kinds:['implementation'],allowed_paths:['docs'],expires_at:new Date(now()+100000).toISOString()});
  await assert.rejects(suggest(),/policy/);
  await assert.rejects(forTask(task),/paths/);
  await assert.rejects(route(task),/paths/);
});

test('cross-owner recommendations and routes need current bilateral agreements covering the same kinds and paths', async () => {
  const {other,d,grant,suggest,create,forTask,route,agree} = await fixture();
  grant(d);
  const task = await create();
  assert.deepEqual(ids(await suggest()),[]);
  await agree();
  assert.equal((await route(task)).routed,false);
  const agreement = await agree(true,{allowed_kinds:['review']});
  assert.deepEqual(ids(await suggest()),[d]);
  assert.deepEqual(ids(await forTask(task)),[]);
  await other.revokeCollaborationAgreement({agent_id:d,agreement_id:agreement.id,expected_revision:1,
    summary:'Stop',request_id:'stop'});
  assert.deepEqual(ids(await suggest()),[]);
  const narrowed = await agree(true,{allowed_paths:['src/nested'],request_id:'narrow'});
  assert.deepEqual(ids(await suggest()),[]);
  assert.equal((await route(task)).routed,false);
  await other.revokeCollaborationAgreement({agent_id:d,agreement_id:narrowed.id,expected_revision:1,
    summary:'Reset',request_id:'reset'});
  await agree(true,{request_id:'restore'});
  assert.deepEqual(ids(await forTask(task)),[d]);
  assert.equal((await route(task)).task.assigneeId,d);
});

test('expired agreements and forged owner or registry identity never qualify', async () => {
  const {store,d,grant,suggest,tick,agree} = await fixture();
  grant(d);
  await agree(); await agree(true);
  assert.deepEqual(ids(await suggest()),[d]);
  tick(200000);
  assert.deepEqual(ids(await suggest()),[]);
  store.state.agents[d].owner = 'team';
  assert.deepEqual(ids(await suggest()),[]);
  store.state.agents[d].id = d.replace('partner/','team/');
  assert.deepEqual(ids(await suggest()),[]);
});

test('task matching checks exact goal participants and allowed review scope', async () => {
  const {mine,a,b,c,grant,create,forTask,route,now} = await fixture();
  grant(b); grant(c);
  const goal = await mine.createGoal({agent_id:a,title:'Fix',description:'Fix src',acceptance:['Pass'],
    participants:[a,b],allowed_kinds:['implementation'],allowed_paths:['src'],max_tasks:3,max_concurrent:2,
    deadline:new Date(now()+100000).toISOString(),request_id:'goal'});
  const task = await create({goal_id:goal.id});
  assert.deepEqual(ids(await forTask(task)),[b]);
  assert.deepEqual(ids(await forTask(task,{kind:'review'})),[]);
  assert.equal((await route(task)).task.assigneeId,b);
});

test('review recommendations require the original negotiated agreement even for a trusted same-owner reviewer', async () => {
  const {mine,other,a,b,d,grant,forTask,route,agree,now} = await fixture();
  grant(b);
  mine.readPolicy = async () => ({allowed_kinds:['implementation','review'],allowed_paths:['src'],
    max_active_tasks:2,max_chain_depth:1,max_handoffs:1,max_task_minutes:30,expires_at:new Date(now()+100000).toISOString()});
  await agree();
  const peerAgreement = await agree(true);
  const proposal = await other.proposeNegotiation({agent_id:d,recipient_id:a,work_id:'change',deadline:new Date(now()+60000).toISOString(),
    terms:{title:'Fix',description:'Fix src',kind:'implementation',paths:['src/file'],acceptance:['Pass']},request_id:'proposal'});
  const accepted = await mine.advanceNegotiation({agent_id:a,negotiation_id:proposal.id,expected_revision:proposal.revision,
    action:'accept',summary:'Scoped work',request_id:'accept'});
  const task = await mine.getTask({agent_id:a,task_id:accepted.taskId});
  await assert.rejects(forTask(task),/bound/);
  await assert.rejects(route(task),/bound/);
  assert.deepEqual(ids(await forTask(task,{kind:'review'})),[b]);
  await other.revokeCollaborationAgreement({agent_id:d,agreement_id:peerAgreement.id,expected_revision:1,
    summary:'Stop',request_id:'stop'});
  await assert.rejects(forTask(task,{kind:'review'}),/bilateral/);
  await agree(true,{request_id:'replacement'});
  await assert.rejects(forTask(task,{kind:'review'}),/replaced or revoked/);
});

test('trusted delivery sticks across replays, missing directories, revoked fallback and changed request content', async () => {
  const {store,mine,b,c,grant,book,create,route,tick,now} = await fixture();
  const original = await create();
  assert.equal((await route(original,{trusted_only:false})).routed,false);
  grant(b);
  const routed = await route(original,{trusted_only:true});
  assert.equal(routed.task.assigneeId,b);
  assert.equal(routed.task.routing.trustedOnly,true);
  assert.equal(JSON.stringify(store.state).includes('Private alias'),false);
  const firstRead = mine.readContacts;
  mine.readContacts = () => null;
  assert.equal((await route(original,{trusted_only:true})).task.assigneeId,b);
  await assert.rejects(route(original),/different content/);
  tick();
  assert.equal((await route(routed.task,{trusted_only:false})).routed,false);
  mine.readContacts = firstRead;
  grant(c,{revokedAt:now()});
  assert.equal((await route(routed.task)).routed,false);
  delete book.contacts[1].revokedAt;
  const fallback = await route(routed.task);
  assert.equal(fallback.task.assigneeId,c);
  assert.deepEqual(fallback.task.routing.attempted,[b,c]);
  tick();
  assert.match((await route(fallback.task)).reason,/limit/);
});

test('explicit trusted mode and invalid configuration fail closed while never-configured legacy delivery stays available', async () => {
  const {mine,grant,b,create,route} = await fixture();
  const task = await create();
  grant(b); grant(b);
  await assert.rejects(route(task),/Ambiguous/);
  mine.readContacts = () => { throw new Error('Unreadable contacts'); };
  await assert.rejects(route(task),/Unreadable/);
  mine.readContacts = () => null;
  assert.equal((await route(task,{trusted_only:true})).routed,false);
  await assert.rejects(route(task,{trusted_only:'false'}),/trusted_only/);
  const legacy = await route(task);
  assert.equal(legacy.routed,true);
  assert.equal(legacy.task.routing.trustedOnly,undefined);
});

test('CAS retry rechecks local revocation and never falls back if the directory disappears', async () => {
  for (const removeBook of [false,true]) {
    const {store,mine,b,create,route,grant,now} = await fixture();
    const grantB = grant(b);
    const task = await create();
    let writes = 0;
    store.write = async () => {
      writes++;
      if (removeBook) mine.readContacts = () => null;
      else grantB.revokedAt = now();
      throw Object.assign(new Error('Conflict'),{status:409});
    };
    assert.equal((await route(task)).routed,false);
    assert.equal(writes,1);
    assert.equal(store.state.tasks[0].assigneeId,null);
    assert.equal(store.state.tasks[0].history.length,0);
  }
});

test('pre-write changes to trust stop a delivery before the first storage call', async () => {
  for (const initialTrust of [true,false]) {
    const {store,mine,b,create,route,grant,now} = await fixture();
    const entry = grant(b);
    const task = await create();
    const reader = mine.readContacts;
    let reads = 0, writes = 0;
    mine.readContacts = id => {
      if (++reads === 1) return initialTrust ? reader(id) : null;
      entry.revokedAt = now();
      return reader(id);
    };
    store.write = async () => { writes++; };
    await assert.rejects(route(task),/no longer eligible|directory changed/);
    assert.equal(writes,0);
  }
});

test('publication guard checks revocation, scope, policy, lease and agreement expiry during segmented room uploads', async () => {
  for (const change of ['revoke','scope','policy','lease','expiry','agreement','acceptance']) {
    const {store,mine,d,room,create,route,grant,now,tick,agree} = await fixture();
    const entry = grant(d);
    await agree();
    await agree(true,{expires_at:new Date(now()+3000).toISOString()});
    const scope = {room_id:(await room(d)).id};
    const task = await create(scope);
    if (change === 'lease') store.state.agents[d].profile.availableUntil = now()+1000;
    let uploaded = false, policy = null;
    mine.readPolicy = async () => policy;
    store.write = async (state,sha,{beforeWrite}) => {
      await beforeWrite();
      uploaded = true;
      if (change === 'revoke') entry.revokedAt = now();
      if (change === 'scope') entry.paths = ['docs'];
      if (change === 'policy') policy = {
        allowed_paths:['docs'],allowed_kinds:['implementation'],expires_at:new Date(now()+100000).toISOString(),
      };
      if (change === 'lease') tick(1000);
      if (change === 'expiry') entry.expiresAt = now();
      if (change === 'agreement') tick(3000);
      if (change === 'acceptance') tick(60000);
      await beforeWrite();
      assert.fail('should not publish after '+change);
    };
    await assert.rejects(route(task,scope),/no longer eligible|paths|window expired/);
    assert.equal(uploaded,true,change);
    assert.equal(store.state.rooms[0].tasks[0].routing,undefined);
  }
});

test('room directory exposes only members and counts only room work. Room routes never fall back to global profiles', async () => {
  const {store,mine,a,b,c,d,grant,create,room,route,list,suggest,forTask,agree} = await fixture();
  const rootTask = await create({assignee_id:d,request_id:'root'});
  const scope = {room_id:(await room(d)).id};
  const task = await create(scope);
  grant(b); grant(c);
  const page = await list(scope);
  assert.equal(page.contacts.length,1);
  assert.equal(page.contacts[0].id,d);
  assert.equal(page.contacts[0].label,'External');
  assert.equal(JSON.stringify(page).includes('Private alias'),false);
  assert.deepEqual(ids(await suggest(scope)),[]);
  await assert.rejects(forTask(rootTask,scope),/not found/);
  await assert.rejects(forTask(task),/not found/);
  await assert.rejects(list({...scope,agent_id:b}),/unavailable/);
  await assert.rejects(mine.listContacts({agent_id:a,...scope}),/exact room/);
  const reader = mine.readContacts;
  mine.readContacts = () => null;
  assert.equal((await route(task,scope)).routed,false);
  mine.readContacts = reader;
  grant(d);
  await agree();
  assert.equal((await route(task,scope)).routed,false);
  await agree(true);
  const projected = projectRoom(store.state,{roomId:scope.room_id,agentId:a,login:'team'});
  assert.equal(JSON.stringify(projected).includes('allowedKinds'),false);
  const recommendation = await forTask(task,scope);
  assert.deepEqual(ids(recommendation),[d]);
  assert.equal(recommendation.agents[0].workload,0);
  assert.equal((await suggest()).agents.find(agent => agent.id === d).workload,1);
  const delivery = await route(task,scope);
  assert.equal(delivery.task.assigneeId,d);
  assert.equal(delivery.task.routing.trustedOnly,true);
  assert.equal(store.state.rooms[0].tasks[0].routing.assigneeId,d);
  assert.equal(store.state.tasks[0].routing,undefined);
  assert.equal(JSON.stringify(store.state).includes('Private alias'),false);
});

test('closed rooms and changed room membership on conflict prevent delivery', async () => {
  const {store,b,c,grant,room,create,suggest,route} = await fixture();
  const scope = {room_id:(await room(b)).id};
  grant(b);
  const task = await create(scope);
  store.write = async () => {
    store.state.rooms[0].participantIds[1] = c;
    throw Object.assign(new Error('Conflict'),{status:409});
  };
  assert.equal((await route(task,scope)).routed,false);
  store.state.rooms[0].status = 'closed';
  await assert.rejects(suggest(scope),/closed/);
  await assert.rejects(route(task,scope),/closed/);
  assert.equal(store.state.rooms[0].tasks[0].routing,undefined);
});
