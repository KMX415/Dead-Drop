import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyState, GitHubStore } from '../github.mjs';
import { formatTeam, inspectTeam } from '../operator-team.mjs';

const repo = 'example/private-detail', login = 'local';
const at = Date.parse('2030-01-01T00:00:00Z'), later = at+60000;
const profile = (provider,availability='available') => ({
  provider,availability,reportedAt:at-60000,availableUntil:later,revision:1,
  capabilities:['private-detail'],paths:['private-detail'],
});
const task = (assigneeId,status) => ({assigneeId,status,title:'private-detail',id:randomUUID()});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'dd-operator-team-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const save = (file,obj) => writeFile(join(directory,file),JSON.stringify(obj));
  const files = async () => Promise.all((await readdir(directory)).sort().map(async name=>
    [name,await readFile(join(directory,name),'utf8')]));
  const root = emptyState();
  const add = (owner,provider) => {
    const id = owner+'/'+randomUUID();
    root.agents[id]={owner,id,label:'private-detail',profile:provider && profile(provider)};
    return id;
  };
  const me = add(login,'Codex'), peer = add('partner','Claude Code'), other = add('visitor','Hermes');
  const saved = {repo,login,agentId:me};
  await save('config.json',{repo});
  await save('mailbox-worker.json',saved);
  const policy = patch => save('autonomy.json',{version:1,repo,owner:login,allowed_paths:['private-detail'],
    allowed_kinds:['review'],allow_unassigned:false,max_active_tasks:4,max_chain_depth:2,max_handoffs:2,
    max_task_minutes:60,expires_at:new Date(later).toISOString(),...patch});
  const contacts = (...grants) => save('contacts.json',{...saved,version:1,revision:grants.length,
    contacts:grants.map(([peerId,fields],index)=>({peerId,alias:'private-detail '+index,paths:['private-detail'],
      kinds:['review','question'],delegate:true,wake:true,expiresAt:later,...fields}))});
  const room = participants => {
    const record = {id:randomUUID(),title:'private-detail',createdBy:participants[0],participantIds:participants,
      revision:1,status:'open',messages:[],tasks:[],checkpoints:[],reviewCycles:[],handoffs:[]};
    (root.rooms ??= []).push(record);
    return record;
  };
  const calls = [];
  const store = {repo,async verify(){calls.push('verify');return login;},async read(){calls.push('read');return {state:root};}};
  const inspect = overrides => inspectTeam({directory,env:{},now:()=>at,store,...overrides});
  return {root,me,peer,other,add,policy,contacts,room,store,calls,save,files,inspect};
}

test('one verified snapshot shows active slots and local grant flags without exposing worker details',async t=>{
  const f = await fixture(t);
  const {root,me,peer,other} = f;
  root.messages.push({body:'private-detail'});
  root.tasks=[task(peer,'ready'),task(peer,'in_progress'),task(peer,'blocked'),task(peer,'completed'),task(me,'in_progress')];
  root.agents[other].profile = profile('private-detail\u001b[2J','busy');
  await f.policy();
  await f.contacts([peer,{wake:false}],[other,{delegate:false}]);
  const state = structuredClone(root), files = await f.files();
  const report = await f.inspect();
  assert.deepEqual(f.calls,['verify','read']);
  assert.deepEqual(root,state);
  assert.deepEqual(await f.files(),files);
  assert.equal(report.worker.provider,'codex');
  assert.deepEqual(report.capacity,{policy:'configured',active:1,maxActiveTasks:4,remaining:3});
  assert.deepEqual(report.contacts,{configured:true,trusted:2,expired:0,unknown:0,revoked:0,delegate:1,wake:1});
  assert.equal(report.peers[0].active,2);
  assert.equal(report.peers[0].blocked,1);
  assert.equal(report.peers[0].provider,'claude');
  assert.equal(report.peers[0].profile,'fresh');
  assert.equal(report.peers[1].availability,'busy');
  assert.equal(report.peers[1].provider,'other');
  const text = formatTeam(report);
  assert.match(text,/self-reported/);
  assert.match(text,/3 of 4 task slots left/);
  assert.doesNotMatch(JSON.stringify(report)+text,/private-detail|partner|visitor|[a-f0-9-]{36}/);
});

test('aliases must be explicit and come only from this worker’s contact directory',async t=>{
  const {contacts,inspect,peer,other,root,room,me} = await fixture(t);
  root.agents[peer].label = 'Untrusted name';
  root.agents[other].label = 'Untrusted name';
  const roomId = room([me,peer]).id;
  await contacts([peer,{alias:'Review partner'}]);
  for (const scope of [{},{roomId}]) {
    const report = await inspect(scope);
    assert.doesNotMatch(JSON.stringify(report)+formatTeam(report),/Review partner|Untrusted name/);
    const named = await inspect({...scope,aliases:true});
    assert.equal(named.peers[0].alias,'Review partner');
    assert.match(formatTeam(named),/Review partner \| claude/);
    assert.doesNotMatch(JSON.stringify(named)+formatTeam(named),/Untrusted name|private-detail|[a-f0-9-]{36}/);
  }
  await assert.rejects(inspect({aliases:'false'}),/aliases/);
});

test('room workload stays scoped while this worker consumes slots in every room',async t=>{
  const {root,me,peer,other,policy,contacts,room,inspect} = await fixture(t);
  const here = room([peer,me]), elsewhere = room([me,peer,other]);
  root.tasks=[task(me,'in_progress'),task(peer,'blocked')];
  here.tasks=[task(me,'blocked'),task(peer,'ready')];
  elsewhere.tasks=[task(me,'in_progress'),task(me,'completed'),task(peer,'blocked')];
  await policy();
  await contacts([other,{}]);
  const report = await inspect({roomId:here.id});
  assert.equal(report.scope,'room');
  assert.deepEqual(report.capacity,{policy:'configured',active:3,maxActiveTasks:4,remaining:1});
  assert.equal(report.worker.active,1);
  assert.equal(report.worker.blocked,1);
  assert.equal(report.peers.length,1);
  assert.equal(report.peers[0].active,0);
  assert.equal(report.contacts.trusted,0);
  assert.doesNotMatch(JSON.stringify(report)+formatTeam(report),/private-detail|hermes|[a-f0-9-]{36}/);
  const base = await inspect();
  assert.equal(base.peers[0].active,1);
  assert.deepEqual(base.capacity,report.capacity);
  await policy({max_active_tasks:1});
  assert.equal((await inspect()).capacity.remaining,0);
});

test('profile and grant expiry are independent and never silently reactivate a revoked grant',async t=>{
  const {root,peer,other,contacts,inspect,add} = await fixture(t);
  const legacy = add('legacy');
  const invalid = add('future','cursor');
  root.agents[invalid].profile.reportedAt=at+1;
  root.agents[peer].profile.availableUntil=at;
  root.agents[other].profile.availability='offline';
  await contacts([peer,{}],[other,{revokedAt:at}],[legacy,{expiresAt:at}]);
  const {peers,contacts:g} = await inspect();
  assert.deepEqual(g,{configured:true,trusted:1,revoked:1,expired:1,unknown:1,wake:1,delegate:1});
  assert.deepEqual(peers.map(p=>[p.profile,p.availability,p.trust,p.delegate,p.wake]),[
    ['invalid','unknown','unknown',false,false],
    ['missing','unknown','expired',false,false],
    ['stale','unknown','trusted',true,true],
    ['fresh','offline','revoked',false,false],
  ]);
});

test('absent and expired policies do not imply spare capacity',async t=>{
  const {inspect,policy} = await fixture(t);
  const report = await inspect();
  assert.equal(report.contacts.configured,false);
  assert.deepEqual(report.capacity,{policy:'absent',active:0,maxActiveTasks:null,remaining:0});
  await policy({expires_at:new Date(at).toISOString()});
  assert.deepEqual((await inspect()).capacity,{policy:'expired',active:0,maxActiveTasks:4,remaining:0});
  await policy({owner:'other'});
  await assert.rejects(inspect(),/policy/);
});

test('restricted sessions, mailbox mismatch and changed login cannot read team data',async t=>{
  const {inspect,store,calls} = await fixture(t);
  for (const env of [{DEAD_DROP_TOOLS:'team_status'},{DEAD_DROP_TOOLS:''},{AGENT_MAILBOX_REPO:'other/box'}])
    await assert.rejects(inspect({env}));
  await assert.rejects(inspect({store:{...store,repo:'other/box'}}));
  await assert.rejects(inspect({roomId:''}),/room_id/);
  assert.deepEqual(calls,[]);
  store.verify=async()=> 'other';
  await assert.rejects(inspect(),/identity/);
  assert.deepEqual(calls,[]);
});

test('a missing, closed or unrelated room never falls back to mailbox scope',async t=>{
  const {room,inspect,me,peer,other,root} = await fixture(t);
  const closed = room([me,peer]);
  closed.status='closed';
  const outside = room([other,peer]);
  await assert.rejects(inspect({roomId:outside.id}),/membership/);
  await assert.rejects(inspect({roomId:closed.id}),/closed/);
  await assert.rejects(inspect({roomId:randomUUID()}),/membership/);
  delete root.agents[me];
  await assert.rejects(inspect(),/registered worker/);
});

test('a single private GitHub snapshot covers peers beyond the first directory page',async t=>{
  const {inspect,root,add,contacts} = await fixture(t);
  for (let i=0;i<100;i++) add('reviewer','codex');
  const last = add('z-last','cursor');
  await contacts([last,{alias:'Final reviewer'}]);
  const store = new GitHubStore(repo);
  const calls = [];
  store.api=async(path,method='GET')=>{
    calls.push([method,path]);
    if (path === 'user') return {login};
    if (path === 'repos/'+repo) return {private:true,permissions:{push:true}};
    const data = Buffer.from(JSON.stringify(root));
    return {encoding:'base64',size:data.length,content:data.toString('base64'),sha:'a'.repeat(40)};
  };
  const report = await inspect({store,aliases:true});
  assert.deepEqual(calls,[['GET','repos/'+repo],['GET','user'],['GET','repos/'+repo],
    ['GET','repos/'+repo+'/contents/mailbox.json?ref=dev-agent-mailbox']]);
  assert.equal(report.peers.length,103);
  assert.equal(report.peers.at(-1).alias,'Final reviewer');
  assert.equal(report.contacts.trusted,1);
});

test('the GitHub transport fails closed on public repositories and never echoes raw errors',async t=>{
  const {inspect} = await fixture(t);
  const store = new GitHubStore(repo);
  const calls = [];
  store.api=async path=>{calls.push(path);return {private:false};};
  await assert.rejects(inspect({store}),/PRIVATE/);
  assert.deepEqual(calls,['repos/'+repo]);
  store.api=async()=>{throw new Error('private-detail');};
  await assert.rejects(inspect({store}),/Could not verify/);
  store.verify=async()=>login;
  await assert.rejects(inspect({store}),/Could not read/);
});
