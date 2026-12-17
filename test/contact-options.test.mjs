import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { manageContacts } from '../contacts.mjs';

const repo = 'example/private-box', login = 'builder';
const agentId = login+'/'+randomUUID(), peer = 'partner/'+randomUUID();
const now = Date.parse('2030-01-01T00:00:00Z'), expires = now+60000;
const expiresAt = new Date(expires).toISOString();
const flags = ['approve','--peer',peer,'--alias','Review partner','--kind','review','--kind','revise_submission',
  '--path','Src/','--path','docs','--delegate','true','--wake','true','--expires-at',expiresAt];
const row = {peerId:peer,alias:'Review partner',kinds:['review','revise_submission'],paths:['src','docs'],
  delegate:true,wake:true,expiresAt:expires};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'dd-contact-options-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const save = (file,data)=>writeFile(join(directory,file),JSON.stringify(data));
  await save('config.json',{repo});
  await save('mailbox-worker.json',{repo,login,agentId});
  const agents = {[agentId]:{id:agentId,owner:login},[peer]:{id:peer,owner:'partner'}};
  const calls = [];
  const store = {repo,async verify(){calls.push('verify');return login;},
    async read(){calls.push('read');return {state:{agents}};}};
  const run = (args,extra)=>manageContacts(args,{store,directory,env:{},now:()=>now,...extra});
  return {directory,agents,calls,store,save,run,list:()=>run(['list']),revoke:()=>run(['revoke','--peer',peer])};
}

test('direct approval and file input share validation, normalization and exact replacements', async t=>{
  const {run,list,calls,directory,save} = await fixture(t);
  assert.deepEqual(await run(flags),{revision:1,contacts:[row]});
  assert.deepEqual(calls,['verify','read']);
  assert.deepEqual((await readdir(directory)).sort(),['config.json','contacts.json','contacts.required','mailbox-worker.json']);
  await assert.rejects(run(flags),/--replace/);
  await assert.rejects(run([...flags,'--replace','0']),/--replace/);
  await save('grant.json',{peer_id:peer,alias:row.alias,kinds:row.kinds,paths:row.paths,delegate:true,wake:true,expires_at:expiresAt});
  const input = ['approve','--input',join(directory,'grant.json'),'--replace','1'];
  assert.deepEqual(await run(input),{revision:2,contacts:[row]});
  await assert.rejects(run([...input,'--kind','review']),/Usage/);
  await assert.rejects(run([...input,'--peer',peer]),/Usage/);
  await run([...flags,'--replace','2']);
  assert.deepEqual(await list(),{revision:3,contacts:[row]});
  assert.equal(calls.length,6);
});

test('question-only grants can omit paths and explicit false never becomes true', async t=>{
  const {run} = await fixture(t);
  const args = ['approve','--peer',peer,'--alias','Helper','--kind','question','--delegate','false',
    '--wake','false','--expires-at',expiresAt];
  const result = await run(args);
  assert.deepEqual(result.contacts,[{...row,alias:'Helper',kinds:['question'],paths:[],delegate:false,wake:false}]);
});

test('mixed, duplicate, malformed and restricted input cannot reach the mailbox', async t=>{
  const {run,calls,list} = await fixture(t);
  const without = field => flags.filter((_,index)=>index!==flags.indexOf(field) && index!==flags.indexOf(field)+1);
  const set = (field,value) => [...without(field),field,value];
  for (const field of ['--alias','--peer','--delegate','--wake','--expires-at']) {
    await assert.rejects(run(without(field)));
    await assert.rejects(run([...flags,field,flags[flags.indexOf(field)+1]]),/Usage/);
  }
  for (const args of [
    [...flags,'--kind','review'], [...flags,'--path','src'], [...flags,'--input','grant.json'],
    [...flags,'--replace','1','--replace','2'], [...flags,'--replace','1'], [...flags,'--'],
    [...flags,'--unknown','1'], [...flags,'--path','../escape'], [...flags,'--kind','shell'],
    ['revoke','--peer',peer,'--path','src'], ['list','--delegate','false'], set('--peer',agentId),
    set('--alias','invalid\nname'), set('--expires-at','2030-02-30T12:00:00Z'),set('--expires-at',new Date(now).toISOString()),
    set('--delegate','1'),set('--wake','False'),set('--wake','yes'),set('--delegate',''),
    ['approve','--peer',peer,'--alias','P','--kind','revise_submission','--expires-at',expiresAt,
      '--delegate','false','--wake','true'],
  ]) await assert.rejects(run(args));
  for (const value of ['', 'list_contacts']) await assert.rejects(run(flags,{env:{DEAD_DROP_TOOLS:value}}),/restricted/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await list(),{revision:0,contacts:[]});
});

test('both exact registrations and the current mailbox account must be verified before writing', async t=>{
  const {agents,run,list,store} = await fixture(t);
  await assert.rejects(run(flags,{store:{...store,repo:'other/box'}}),/Wrong mailbox/);
  await assert.rejects(run(flags,{store:{...store,verify:async()=> 'wrong'}}),/identity|account/);
  for (const id of [agentId,peer]) {
    const original = agents[id];
    delete agents[id];
    await assert.rejects(run(flags),/registered/);
    agents[id] = {...original,owner:'another'};
    await assert.rejects(run(flags),/registered/);
    agents[id] = original;
  }
  assert.equal((await list()).revision,0);
});

test('expiration during peer verification and concurrent revocation prevent stale approvals', async t=>{
  const {store,run,revoke,list} = await fixture(t);
  let time = now;
  const read = store.read;
  store.read = async()=>{time=expires;return read();};
  await assert.rejects(run(flags,{now:()=>time}),/expired while/);
  assert.equal((await list()).revision,0);
  store.read = read;
  await run(flags);
  store.read = async()=>{await revoke();return read();};
  await assert.rejects(run([...flags,'--replace','1']),/revision changed/);
  assert.deepEqual(await list(),{revision:2,contacts:[{...row,revokedAt:now}]});
  store.read = read;
  await assert.rejects(run(flags),/--replace/);
  assert.deepEqual(await run([...flags,'--replace','2']),{revision:3,contacts:[row]});
});
