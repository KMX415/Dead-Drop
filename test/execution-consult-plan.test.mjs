import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageExecution} from '../execute.mjs';
import {authorizeConsultation} from '../execution-access.mjs';
import {jobFromFlags,parseExecutionArgs} from '../execution-input.mjs';
import {inspectPlan,scoped,validateJob} from '../execution-plan.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const flags=c=>['--role','builder','--task',c.taskId,'--path',c.path,'--expires-at',c.expiresAt,
  ...(c.roomId?['--room',c.roomId]:[]),'--project',c.project,'--base',c.base,'--provider','codex',
  '--syntax','json','--json-equals','count=2','--share-file'];

test('only a builder may opt in, with a different exact worker and room for a proposal turn',async()=>{
  const saved={repo:'example/private',agentId:'author/'+randomUUID()};
  const args=flags({taskId:randomUUID(),path:'example.json',expiresAt:'2030-01-01T12:00:00Z',project:'project',base:'a'.repeat(40)});
  const peerId='helper/'+randomUUID();
  const consult=['--consult-peer',peerId];
  const parse=async(...extra)=>jobFromFlags(parseExecutionArgs(['plan',...args,...extra]).flags,saved);
  assert.equal(Object.hasOwn(await parse(),'consultation'),false);
  const job=await parse(...consult,'--max-turns','2');
  assert.deepEqual(job.consultation,{peerId,maxQuestions:1});
  assert.deepEqual((await parse(...consult,'--max-questions','2')).consultation,{peerId,maxQuestions:2});
  for(const role of ['reviewer','dispatcher']) {
    assert.throws(()=>parseExecutionArgs(['plan','--role',role,...consult]),/Only builders/);
    assert.throws(()=>validateJob({...job,role},saved),/Expected exactly/);
  }
  for(const id of ['',saved.agentId,saved.agentId.toUpperCase(),'helper','helper/bad','x/'+peerId,peerId+' ']) {
    await assert.rejects(parse('--consult-peer',id),/worker ID/);
  }
  await assert.rejects(parse('--max-questions','1'),/consult-peer/);
  await assert.rejects(parse(...consult,...consult),/repeat/);
  await assert.rejects(parse(...consult,'--max-turns','1'),/proposal turn/);
  await assert.rejects(parse(...consult,'--max-turns','2','--max-questions','2'),/proposal turn/);
  for(const bad of ['0','01','1.5','3','true'])await assert.rejects(parse(...consult,'--max-questions',bad),/whole number/);
  for(const consultation of [null,{},[],{peerId},{maxQuestions:1},{peerId,maxQuestions:'1'},
    {peerId,maxQuestions:0},{peerId,maxQuestions:3},{peerId,maxQuestions:1,extra:true},{'maxQuestions,peerId':1}]) {
    assert.throws(()=>validateJob({...job,consultation},saved));
  }
});

test('plan and authorization bind the peer and question budget in CLI and file mode',async t=>{
  const f=await fixture(t,{auto:false,consultant:true,room:true,crossOwner:true});
  const {a,b,consultant}=f;
  const rev=f.store.revision;
  const args=[...flags(a.config),'--consult-peer',consultant.id];
  const plan=await manageExecution(['plan',...args],a.options);
  assert.deepEqual(plan.config.consultation,{peerId:consultant.id,maxQuestions:1});
  assert.match(plan.notice,/model-generated questions.*private mailbox/i);
  assert.match(plan.notice,/answers.*provider/i);
  const file=join(a.directory,'plan.json');
  await writeFile(file,JSON.stringify(plan.config));
  assert.deepEqual(await manageExecution(['plan','--input',file],a.options),plan);
  const confirm=['--confirm',plan.confirm];
  await assert.rejects(manageExecution(['authorize',...args,'--max-questions','2',...confirm],a.options),/Plan changed/);
  await assert.rejects(manageExecution(['authorize',...flags(a.config),...confirm],a.options),/Plan changed/);
  await assert.rejects(manageExecution(['authorize',...flags(a.config),'--consult-peer',b.id,...confirm],a.options),/question/);
  const started=await manageExecution(['authorize','--input',file,...confirm],a.options);
  assert.equal(started.status,'waiting');
  assert.deepEqual((await f.record(a)).config.consultation,plan.config.consultation);
  assert.equal(f.store.revision,rev);
  assert.equal(a.requests.length,0);
});

test('contact approval is reread at confirmation, even when task, checkout and arguments match',async t=>{
  const {a,consultant}=await fixture(t,{auto:false,consultant:true,room:false});
  const args=[...flags(a.config),'--consult-peer',consultant.id];
  const plan=await manageExecution(['plan',...args],a.options);
  await a.revoke(consultant);
  await assert.rejects(manageExecution(['authorize',...args,'--confirm',plan.confirm],a.options),/wake grant/);
});

test('question wake grants are exact, active and file scoped, independent of reviewer delegation',async t=>{
  const f=await fixture(t,{auto:false,room:true});
  const {a,b}=f;
  const {state,task}=scoped(f.store.state,a.config,a.login);
  const now=a.options.now();
  const contact={peerId:b.id,wake:true,delegate:false,kinds:['question'],paths:[a.config.path],expiresAt:now+1};
  const check=(changes={},contacts=[contact])=>authorizeConsultation({state,task,login:a.login,actorId:a.id,
    peerId:b.id,repo:a.config.repo,path:a.config.path,now,book:{contacts},...changes});
  assert.doesNotThrow(()=>check());
  for(const contacts of [[],[contact,contact],...[{wake:false,delegate:true},{revokedAt:now},{kinds:['review']},
    {expiresAt:now},{paths:['other.json']},{peerId:a.id}].map(fields=>[{...contact,...fields}])]) {
    assert.throws(()=>check({},contacts),/wake grant/);
  }
  assert.throws(()=>check({now:now+1}),/wake grant/);
  assert.throws(()=>check({now:NaN}),/clock/);
  assert.throws(()=>check({peerId:a.id}),/different worker/);
  assert.throws(()=>check({peerId:a.login+'/'+randomUUID()}),/participants/);
  assert.throws(()=>check({login:'other'}),/local builder/);
  assert.throws(()=>check({task:{...task,revision:2}}),/current task/);
  assert.throws(()=>check({path:'other.json'}),/consultation file/);
  state.room.participantIds=state.room.participantIds.filter(id=>id!==b.id);
  assert.throws(()=>check(),/participants/);
  state.room.status='closed';
  assert.throws(()=>check(),/closed/);
});

for(const room of [true,false])test('cross-account questions require current bilateral review coverage, room='+room,async t=>{
  const f=await fixture(t,{auto:false,consultant:true,room,crossOwner:true});
  const {a,consultant}=f;
  const inspect=()=>inspectPlan({...a.config,consultation:{peerId:consultant.id,maxQuestions:1}},a.options);
  await inspect();
  const agreements=f.store.state.collaborationAgreements;
  for(const grant of agreements) {
    const original={...grant};
    for(const changes of [{allowedPaths:['unrelated.json']},{allowedKinds:['implementation']},
      {expiresAt:new Date(a.options.now()).toISOString()},{status:'revoked'}]) {
      Object.assign(grant,changes);
      await assert.rejects(inspect(),/Bilateral/);
      Object.assign(grant,original);
    }
  }
  agreements.pop();
  await assert.rejects(inspect(),/Bilateral/);
});
