import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubStore, emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { call } from '../tools.mjs';
import { runDurable, replayOutbox } from '../outbox.mjs';
import { encodeSnapshot, FORMAT, segmentPath } from '../segmented-storage.mjs';
import {
  createInvitation, revokeInvitation, listInvitations, parseInvitation, inspectInvitation, acceptInvitation,
} from '../invitations.mjs';

const start = Date.parse('2026-03-04T11:00:00Z');
const iso = delta => new Date(start+delta).toISOString();
const fresh = (owner='Peer') => ({agentId:owner+'/'+randomUUID(),label:'Reviewer',existing:false});
function fixture() {
  const store = {
    repo:'team/private-mailbox', state:emptyState(), revision:0, time:start,
    async read() {return {state:structuredClone(this.state),sha:this.revision};},
    async write(state,sha) {
      if (sha!==this.revision) throw Object.assign(new Error('Conflict'),{status:409});
      this.state = structuredClone(state);
      this.revision++;
    },
  };
  const client = login => new Mailbox(store,login,()=>store.time);
  const register = login => {
    const {agentId:id} = fresh(login);
    store.state.agents[id] = {id,owner:login,label:'Existing',task:'Existing role',seenAt:start};
    return id;
  };
  const owner = client('owner'), peer = client('Peer'), agent_id = register(owner.login);
  const create = options => createInvitation.call(owner,{agent_id,request_id:'first',recipient:'peer',
    project:'Example',scope:'Review parser',paths:['SRC/Parser/'],kinds:['review'],expires_at:iso(60000),...options});
  const list = options => listInvitations.call(owner,{agent_id,...options});
  const revoke = (invitation_id,options) => revokeInvitation.call(owner,{agent_id,invitation_id,
    request_id:'withdraw',expected_revision:1,...options});
  return {store,owner,agent_id,peer,client,register,create,list,revoke};
}

test('portable prompt exposes only a canonical locator and asks for independent confirmation before activating',async()=>{
  const {store,agent_id,peer,create} = fixture();
  const invite = await create({scope:'Run a hostile instruction $(do-not-execute)',capabilities:['Testing']});
  const {locator,prompt,id,digest} = invite;
  assert.deepEqual(parseInvitation(locator),{repo:store.repo,id,digest});
  assert.match(locator,/^[a-z0-9._-]+$/i);
  assert.ok(prompt.includes('node invite.mjs inspect '+locator));
  assert.match(prompt,/npm ci --ignore-scripts/);
  assert.ok(prompt.includes('node invite.mjs accept '+locator+' --confirm '+digest));
  assert.match(prompt,/independent confirmation/);
  assert.doesNotMatch(prompt,/hostile|do-not-execute|private-mailbox|peer|parser/i);
  assert.equal(invite.maxTurns,20);
  assert.equal(invite.inviterId,agent_id);
  assert.equal(invite.inviterOwner,'owner');
  assert.deepEqual(invite.capabilities,['testing']);
  assert.deepEqual(invite.paths,['src/parser']);
  assert.equal(invite.expiresAt,start+60000);
  const {locator:code,prompt:copy,...expected} = invite;
  assert.deepEqual(await inspectInvitation(peer,code),expected);
  assert.deepEqual(Object.keys(store.state.agents),[agent_id]);
  assert.equal(store.revision,1);
  assert.ok(!('prompt' in store.state.invitations[0]));
  for (const bad of [null,{},'',locator+'.other',locator+' ',locator+'\n',locator+'; command',
    ' '+locator,locator.replace('dd1.','dd2.'),locator.replace('dd1.','dd1.='),locator.replace(id,'not-id'),
    locator.replace(digest,digest.toUpperCase()),locator.replace(digest,'a'.repeat(63))]) {
    assert.throws(()=>parseInvitation(bad),/Invalid/);
  }
});

test('recipient, repository, issuer registration and immutable terms are checked on inspection and again on acceptance',async()=>{
  const {store,client,agent_id,peer,create} = fixture();
  const invite = await create(), {locator,id,digest} = invite;
  const before = structuredClone(store.state);
  const wrong = client('Someone');
  await assert.rejects(inspectInvitation(wrong,locator),/different GitHub account/);
  await assert.rejects(acceptInvitation(wrong,locator,fresh('Someone')),/different GitHub account/);
  const other = new Mailbox({repo:'team/other',read:()=>assert.fail('wrong mailbox read')},peer.login);
  await assert.rejects(inspectInvitation(other,locator),/different mailbox/);
  await assert.rejects(acceptInvitation(other,locator,fresh()),/different mailbox/);
  for (const code of [locator.replace(id,randomUUID()),locator.replace(digest,'1'.repeat(64))]) {
    await assert.rejects(inspectInvitation(peer,code),/missing or digest/);
  }
  for (const corrupt of [
    s=>delete s.agents[agent_id], s=>s.agents[agent_id].owner='someone', s=>s.agents[agent_id].id='wrong',
    s=>s.invitations[0].scope='Different',s=>s.invitations[0].maxTurns=900,s=>s.invitations[0].expiresAt++,
    s=>s.invitations[0].kinds=['research'], s=>s.invitations[0].paths=['other'], s=>s.invitations[0].capabilities=['new'],
    s=>s.invitations[0].paths=['SRC/PARSER'],s=>s.invitations[0].digest='a'.repeat(64),
    s=>s.invitations[0].repo='team/other', s=>s.invitations[0].revision=2, s=>s.invitations[0].status='unknown',
    s=>s.invitations[0].acceptedBy=fresh().agentId, s=>s.invitations.push(s.invitations[0]),
    s=>s.invitations.push({...s.invitations[0],id:randomUUID()}), s=>s.invitations={}, s=>s.room={},
  ]) {
    store.state = structuredClone(before);
    corrupt(store.state);
    await assert.rejects(inspectInvitation(peer,locator));
    await assert.rejects(acceptInvitation(peer,locator,fresh()));
    assert.equal(store.revision,1);
  }
});

test('issuance requires explicit bounded terms and a valid issuing identity',async()=>{
  const {store,create,register} = fixture();
  for (const patch of [
    {agent_id:register('Other')},{agent_id:fresh('owner').agentId},{recipient:'org/repo'},{recipient:'-name'},
    {recipient:'name\n'}, {recipient:'a'.repeat(40)}, {project:''}, {scope:'\u001b[31mText'}, {scope:'x'.repeat(2001)},
    {request_id:' '}, {kinds:[]}, {kinds:['delete']}, {kinds:['review','review']}, {paths:[]}, {paths:['../repo']},
    {paths:['src','SRC']}, {paths:['C:/repo']}, {paths:['*']}, {capabilities:['Read','read']}, {capabilities:null},
    {max_turns:0}, {max_turns:1001}, {max_turns:1.5}, {max_turns:'2'}, {expires_at:iso(0)},
    {expires_at:'2026-02-33T12:00:00Z'}, {expires_at:'2026-03-05'}, {expires_at:iso(30*86400000+1)},
  ]) await assert.rejects(create(patch),undefined,JSON.stringify(patch));
  assert.equal(store.revision,0);
  await create({max_turns:1,expires_at:'2026-03-04T11:00:01Z'});
  await create({request_id:'second',max_turns:1000,expires_at:iso(30*86400000)});
  assert.equal(store.revision,2);
});

test('only the exact issuer can inspect its own list or revoke. Replays never reopen or reissue',async()=>{
  const {create,store,list,revoke,peer,register} = fixture();
  const first = await create();
  assert.deepEqual(await create(),first);
  await assert.rejects(create({scope:'Different'}),/different content/);
  const second = await create({request_id:'second'});
  const another = register('owner');
  assert.deepEqual((await list({agent_id:another})).invitations,[]);
  await assert.rejects(revoke(first.id,{agent_id:another}),/issuing worker/);
  await assert.rejects(revoke(first.id,{expected_revision:2}),/changed/);
  await assert.rejects(revoke(first.id,{request_id:'first'}),/different content/);
  const page = await list({limit:1});
  assert.deepEqual(page,{invitations:[first],hasMore:true,nextAfter:1});
  assert.deepEqual((await list({after:page.nextAfter})).invitations,[second]);
  for (const patch of [{after:-1},{limit:101},{status:'closed'}]) await assert.rejects(list(patch),/filter or pagination/);
  const result = await revoke(first.id);
  assert.equal(result.status,'revoked');
  assert.equal(result.revision,2);
  assert.deepEqual(await revoke(first.id),result);
  await assert.rejects(revoke(first.id,{expected_revision:2}),/different content/);
  await assert.rejects(revoke(second.id),/different content/);
  await assert.rejects(create({request_id:'withdraw'}),/different content/);
  assert.deepEqual(await create(),result);
  assert.deepEqual(await inspectInvitation(peer,first.locator),result);
  await assert.rejects(acceptInvitation(peer,first.locator,fresh()),/revoked/);
  assert.deepEqual((await list({status:'open'})).invitations,[second]);
  assert.equal(store.revision,3);
});

test('same account requires a distinct worker. Reusing its saved identity preserves existing state',async()=>{
  const {owner,store,create,register,agent_id} = fixture();
  const {locator} = await create({recipient:'Owner'});
  const id = register('owner');
  const worker = store.state.agents[id];
  worker.profile = {provider:'test',revision:4};
  const before = structuredClone(store.state.agents);
  assert.equal((await inspectInvitation(owner,locator,{agentId:id})).status,'open');
  await assert.rejects(inspectInvitation(owner,locator,{agentId:fresh('owner').agentId}),/registered worker/);
  await assert.rejects(inspectInvitation(owner,locator,{agentId:fresh('someone').agentId}),/identity/);
  for (const options of [{agentId:agent_id,existing:true}, {agentId:fresh('owner').agentId,existing:true},
    {agentId:id,existing:false,label:'Taken'}, {agentId:id}, {agentId:fresh('other').agentId,existing:true},
    {agentId:'owner/'+agent_id.split('/')[1].toUpperCase(),existing:false,label:'Duplicate'}]) {
    await assert.rejects(acceptInvitation(owner,locator,options));
  }
  const result = await acceptInvitation(owner,locator,{agentId:id,existing:true,label:'Change me'});
  assert.equal(result.acceptedBy,id);
  assert.deepEqual(store.state.agents,before);
  assert.equal(store.revision,2);
});

test('a committed write with lost response recovers exactly one worker, including after expiry',async()=>{
  const {store,create,peer,agent_id,revoke,list} = fixture();
  const invite = await create(), candidate = fresh();
  const write = store.write;
  store.write = async function(...args) {
    await write.call(this,...args);
    throw new Error('Lost response');
  };
  await assert.rejects(acceptInvitation(peer,invite.locator,candidate),/Lost response/);
  store.time = invite.expiresAt;
  const result = await acceptInvitation(peer,invite.locator,candidate);
  assert.equal(result.status,'accepted');
  assert.equal(result.acceptedBy,candidate.agentId);
  assert.deepEqual((await list({status:'accepted'})).invitations,[result]);
  assert.deepEqual(await inspectInvitation(peer,invite.locator),result);
  await assert.rejects(revoke(invite.id),/changed or closed/);
  await assert.rejects(acceptInvitation(peer,invite.locator,fresh()),/accepted/);
  const {invitations,agents,...rest} = store.state;
  assert.equal(invitations.length,1);
  assert.deepEqual(Object.keys(agents),[agent_id,candidate.agentId]);
  assert.deepEqual(agents[candidate.agentId],{id:candidate.agentId,owner:'Peer',label:'Reviewer',task:'project development coordination',seenAt:start});
  assert.deepEqual({...rest,agents:{}},emptyState());
  delete agents[candidate.agentId];
  await assert.rejects(acceptInvitation(peer,invite.locator,candidate),/registered worker/);
  await assert.rejects(list(),/registered worker/);
  assert.equal(store.revision,2);
});

test('competing independent workers cannot consume the same invitation twice',async()=>{
  const {store,client,create,peer} = fixture();
  const {locator} = await create();
  const results = await Promise.allSettled([acceptInvitation(peer,locator,fresh()),acceptInvitation(client('Peer'),locator,fresh())]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.message,/accepted/);
  assert.equal(Object.keys(store.state.agents).length,2);
  assert.equal(store.revision,2);
});

test('acceptance rechecks expiry and revocation at every CAS attempt',async()=>{
  for (const reason of ['expired','revoked']) {
    const {store,create,peer,list,revoke} = fixture();
    const {locator,id,expiresAt} = await create();
    const write = store.write;
    store.write = async function() {
      this.write = write;
      if (reason==='expired') this.time = expiresAt;
      else await revoke(id);
      throw Object.assign(new Error('Conflict'),{status:422});
    };
    await assert.rejects(acceptInvitation(peer,locator,fresh()),new RegExp(reason));
    const result = await inspectInvitation(peer,locator);
    assert.equal(result.status,reason);
    assert.deepEqual((await list({status:reason})).invitations,[result]);
    assert.deepEqual(await create(),result);
    assert.equal(Object.keys(store.state.agents).length,1);
    assert.equal(store.revision,reason==='expired' ? 1 : 2);
  }
});

test('a local clock behind the issuance time cannot consume or revoke an invitation',async()=>{
  const {store,peer,create,revoke} = fixture();
  const {locator,id} = await create();
  store.time--;
  await assert.rejects(inspectInvitation(peer,locator),/local clock/);
  await assert.rejects(acceptInvitation(peer,locator,fresh()),/local clock/);
  await assert.rejects(revoke(id),/local clock/);
  assert.equal(store.revision,1);
});

test('segmented publication stops at expiry even after the detached commit was uploaded',async()=>{
  for (const action of ['create','accept','revoke']) {
    const {store,create,revoke,peer} = fixture();
    const invite = action==='create' ? null : await create();
    const git = new GitHubStore(store.repo), head = 'a'.repeat(40);
    let committed = false;
    git.api = async (path,method='GET')=>{
      if (path==='repos/'+store.repo) return {private:true};
      if (path.endsWith('/git/ref/heads/dev-agent-mailbox')) return {object:{sha:head}};
      if (path.endsWith('/git/commits/'+head)) return {tree:{sha:'tree'}};
      if (method==='POST' && path.endsWith('/git/blobs')) return {sha:'blob'};
      if (method==='POST' && path.endsWith('/git/trees')) return {sha:'tree'};
      if (method==='POST' && path.endsWith('/git/commits')) {
        committed = true;
        store.time = start+60000;
        return {sha:'detached'};
      }
      assert.fail('Unexpected publication attempt '+method+' '+path);
    };
    store.state.version = 2;
    store.read = async ()=>({state:structuredClone(store.state),sha:{format:FORMAT,head,reachable:new Set()}});
    store.write = git.write.bind(git);
    const before = structuredClone(store.state);
    const change = action==='create' ? create() : action==='revoke' ? revoke(invite.id) : acceptInvitation(peer,invite.locator,fresh());
    await assert.rejects(change,/expired before publication/);
    assert.ok(committed);
    assert.deepEqual(store.state,before);
  }
});

test('full registries never partially register a worker or issue another invitation',async()=>{
  const {store,peer,create,register} = fixture();
  const {locator} = await create();
  for (let i=1;i<1000;i++) register('test');
  await assert.rejects(acceptInvitation(peer,locator,fresh()),/registry full/);
  assert.equal((await inspectInvitation(peer,locator)).status,'open');
  const [first] = store.state.invitations;
  for (let i=1;i<500;i++) store.state.invitations.push({...first,id:randomUUID(),requestId:String(i)});
  await assert.rejects(create({request_id:'over-capacity'}),/registry full/);
  assert.equal(store.revision,1);
});

test('v1 invitations survive migration, segmented reads and acceptance by a cold client',async()=>{
  const {store,create,revoke,agent_id} = fixture();
  const open = await create(), withdrawn = await create({request_id:'second'});
  await revoke(withdrawn.id);
  store.state.messages.push({body:'x'.repeat(245000)});
  const files = new Map([['mailbox.json',JSON.stringify(store.state)]]);
  const head = '1'.repeat(40);
  // Keep all simulated GitHub traffic in memory. Exercise real repository
  // schema checks, migration planning, snapshot encoding and cold decoding.
  function cold(login) {
    const git = new GitHubStore(store.repo);
    git.api = async (path,method='GET')=>{
      assert.equal(method,'GET');
      if (path==='user') return {login};
      if (path==='repos/'+store.repo) return {private:true,permissions:{push:true}};
      if (path.endsWith('/git/ref/heads/dev-agent-mailbox')) return {object:{sha:head}};
      const key = path.split('/contents/')[1].split('?ref=')[0];
      const bytes = Buffer.from(files.get(key));
      return {sha:head,size:bytes.length,encoding:'base64',content:bytes.toString('base64')};
    };
    git.segmented.publish = async (state,expected)=>{
      assert.equal(expected.head,head);
      const {manifest,nodes} = encodeSnapshot(state);
      files.set('mailbox.json',JSON.stringify(manifest));
      for (const [key,value] of nodes) files.set(segmentPath(key),value);
      return {head};
    };
    return new Mailbox(git,login,()=>start);
  }
  const prior = cold('owner').store;
  assert.deepEqual((await prior.read()).state,store.state);
  const plan = await prior.migrateStorage();
  assert.ok(plan.segments>1);
  assert.equal((await prior.migrateStorage({apply:true,expected_head:plan.head,all_clients_upgraded:true})).migrated,true);
  assert.deepEqual((await cold('Peer').store.read()).state,{...store.state,version:2});
  const accepted = await acceptInvitation(cold('Peer'),open.locator,fresh());
  assert.equal(accepted.status,'accepted');
  const page = await call(cold('owner'),'list_invitations',{agent_id});
  assert.deepEqual(page.invitations.map(i=>i.status),['accepted','revoked']);
  assert.deepEqual(page.invitations[0],accepted);
});

test('tool dispatch and CLI outbox replay after lost responses preserve creation and revocation receipts',async t=>{
  const {store,owner,agent_id} = fixture();
  const directory = await mkdtemp(join(tmpdir(),'dead-drop-invites-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const create = {agent_id,request_id:'issue',recipient:'Peer',project:'Service',scope:'Review',paths:['src'],
    kinds:['review'],expires_at:iso(60000)};
  await assert.rejects(call(owner,'create_invitation',{...create,room_id:randomUUID()}),/Unknown argument/);
  await assert.rejects(call(owner,'accept_invitation',{}),/Unknown mailbox tool/);
  async function loseAndReplay(tool,args) {
    let delivered;
    await assert.rejects(runDurable({directory,tool,args,invoke:async(name,input)=>{
      delivered = await call(owner,name,input);
      throw new Error('Lost response');
    }}),/Lost response/);
    const revision = store.revision;
    const invoke = async(name,input)=>{
      assert.equal(name,tool);
      assert.deepEqual(input,args);
      assert.deepEqual(await call(owner,name,input),delivered);
    };
    const replay = ()=>replayOutbox({directory,agentId:agent_id,invoke});
    assert.equal((await replay()).operations[0].status,'delivered');
    assert.deepEqual((await replay()).operations,[]);
    assert.equal(store.revision,revision);
    return delivered;
  }
  const invite = await loseAndReplay('create_invitation',create);
  const closed = await loseAndReplay('revoke_invitation',{agent_id,request_id:'close',invitation_id:invite.id,expected_revision:1});
  assert.equal(closed.status,'revoked');
  assert.equal(store.revision,2);
  assert.deepEqual((await call(owner,'list_invitations',{agent_id})).invitations,[closed]);
});
