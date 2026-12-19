import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageContacts} from '../contacts.mjs';
import {manageExecution} from '../execute.mjs';
import {parseExecutionArgs,jobFromFlags} from '../execution-input.mjs';
import {contentHash,inspectPlan,validateJob} from '../execution-plan.mjs';
import {evidenceFixture} from './helpers/evidence-fixture.mjs';

const alternate='backup.txt';
const register='Supplemental calibration, Orchid record OC-733.\n';
const timeout='--evidence-timeout-minutes',fallback='--evidence-fallback';
const sourceArgs=['--evidence-source','reference.txt','--evidence-capability','review'];
const args=c=>['plan','--role','reviewer','--task',c.taskId,'--path','example.json','--project',c.project,
  '--base',c.base,'--provider','claude','--syntax','json','--share-file','--expires-at',c.expiresAt];

test('pickup timeout and fallback flags require reviewer source evidence and validate the same limits as JSON',async()=>{
  const saved={agentId:'reviewer/'+randomUUID(),repo:'example/mailbox'};
  const cli=args({base:'1'.repeat(40),project:process.cwd(),taskId:randomUUID(),expiresAt:'2030-01-01T00:00:00Z'});
  const flags=[...cli,...sourceArgs];
  const plan=extra=>jobFromFlags(parseExecutionArgs([...flags,...extra]).flags,saved);
  const plain=await plan([]);
  assert.deepEqual(plain.investigation,{path:'reference.txt',capability:'review'});
  for(const value of [1,1440])assert.deepEqual((await plan([timeout,String(value),fallback,alternate])).investigation,
    {...plain.investigation,timeoutMinutes:value,fallbackPath:alternate});
  for(const text of ['0','1.5','1441','01','1e2',''])await assert.rejects(plan([timeout,text]),/whole number/);
  for(const extra of [[timeout,'1'],[fallback,alternate],[...sourceArgs,fallback,alternate],
    [...sourceArgs,timeout,'1',fallback,''],[...sourceArgs,timeout,'1',timeout,'2'],
    [...sourceArgs,timeout,'1','--room',randomUUID()],[...sourceArgs,timeout,'1','--evidence-peer',saved.agentId]]){
    assert.throws(()=>parseExecutionArgs([...cli,...extra]));
  }
  for(const change of [{fallbackPath:alternate},...[null,0,1.1,1441,'1',undefined].map(timeoutMinutes=>({timeoutMinutes})),
    ...[null,'','../outside','REFERENCE.txt','Example.json','credentials.json'].map(fallbackPath=>({timeoutMinutes:1,fallbackPath})),
    {timeoutMinutes:1,routes:[]}]) {
    assert.throws(()=>validateJob({...plain,investigation:{...plain.investigation,...change}},saved));
  }
});

async function withAlternate(t) {
  const f=await evidenceFixture(t);
  await writeFile(join(f.project,alternate),register);
  f.git('-c','core.autocrlf=false','add',alternate);
  f.git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=none','commit','-qm','Alternate source');
  f.b.config.base=f.git('rev-parse','HEAD');
  await writeFile(join(f.project,alternate),'Working copy should not be read.\n');
  const file=join(f.b.directory,'autonomy.json');
  const policy=JSON.parse(await readFile(file,'utf8'));
  const allow=()=>writeFile(file,JSON.stringify({...policy,allowed_paths:[...policy.allowed_paths,alternate]}));
  const cover=async(id,paths,alias)=>{
    const contacts=JSON.parse(await readFile(join(f.b.directory,'contacts.json'),'utf8'));
    await manageContacts(['approve','--peer',id,'--alias',alias,'--kind','question','--path','example.json',
      ...paths.flatMap(path=>['--path',path]),'--delegate','false','--wake','true','--expires-at',f.b.config.expiresAt,
      '--replace',String(contacts.revision)],f.b.options);
    f.store.state.agents[id].profile.paths=['example.json',...paths];
  };
  return {...f,allow,cover};
}

test('timeout-only plans bind the first three eligible workers and leave legacy previews unchanged',async t=>{
  const f=await evidenceFixture(t);
  const ids=[f.expert.id];
  for(const alias of ['Second','Third','Fourth']) ids.push((await f.addExpert(alias)).id);
  const peers=ids.sort().slice(0,3),sourceHash=contentHash(f.reference);
  const c=f.b.config;
  const legacy=await inspectPlan(c,f.b.options);
  assert.deepEqual(legacy.investigation,{sourceHash,peers});
  const timed=await inspectPlan({...c,investigation:{...c.investigation,timeoutMinutes:1}},f.b.options);
  assert.notEqual(timed.confirm,legacy.confirm);
  assert.deepEqual(timed.investigation,{sourceHash,peers,routes:peers.map(peerId=>({peerId,path:'reference.txt',sourceHash}))});
  assert.match(timed.notice,/1 minute/);
});

test('the preview pins both committed files and places a distinct alternate ahead of extra primary experts',async t=>{
  const f=await withAlternate(t);
  const ids=[f.expert.id];
  for(const alias of ['Second','Third','Fourth']) ids.push((await f.addExpert(alias)).id);
  const [dual,first,third,fourth]=ids.sort();
  // Only the first worker by ID can read the backup. Keep it available for that file.
  await f.cover(dual,['reference.txt',alternate],'Dual');
  const flags=[...args(f.b.config),...sourceArgs,timeout,'4',fallback,alternate];
  await assert.rejects(manageExecution(flags,f.b.options),/review scope/);
  await f.allow();
  const plan=await manageExecution(flags,f.b.options);
  const sourceHash=contentHash(f.reference);
  assert.deepEqual(plan.investigation,{sourceHash,peers:[first,dual,third],routes:[
    {peerId:first,path:'reference.txt',sourceHash},
    {peerId:dual,path:alternate,sourceHash:contentHash(register)},
    {peerId:third,path:'reference.txt',sourceHash},
  ]});
  assert.doesNotMatch(JSON.stringify(plan),/OC-733|OC-521|Working copy/);
  f.store.state.agents[third].profile.availability='busy';
  assert.equal((await manageExecution(flags,f.b.options)).investigation.peers[2],fourth);
  await assert.rejects(manageExecution(['authorize',...flags.slice(1),'--confirm',plan.confirm],f.b.options),/Plan changed/);
  assert.equal(f.b.requests.length,0);
  assert.equal(f.store.state.messages.length,0);
});

test('fallback requires its own contact, active profile and distinct trusted worker',async t=>{
  const f=await withAlternate(t);
  await f.allow();
  const c=f.b.config;
  const preview=()=>inspectPlan({...c,investigation:{...c.investigation,timeoutMinutes:1,fallbackPath:alternate}},f.b.options);
  await f.cover(f.expert.id,['reference.txt',alternate],'Dual');
  await assert.rejects(preview(),/different trusted/);
  await f.cover(f.expert.id,['reference.txt'],'Primary');
  const backup=await f.addExpert('Backup');
  f.store.state.agents[backup.id].profile.paths.push(alternate);
  await assert.rejects(preview(),/different trusted/);
  await f.cover(backup.id,[alternate],'Backup');
  assert.deepEqual((await preview()).investigation.peers,[f.expert.id,backup.id]);
  f.store.state.agents[backup.id].profile.availableUntil=f.b.options.now();
  await assert.rejects(preview(),/different trusted/);
});
