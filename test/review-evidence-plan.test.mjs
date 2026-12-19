import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {manageContacts} from '../contacts.mjs';
import {manageExecution} from '../execute.mjs';
import {authorizeEvidencePeer} from '../execution-access.mjs';
import {jobFromFlags,parseExecutionArgs} from '../execution-input.mjs';
import {inspectPlan,scoped,validateJob} from '../execution-plan.mjs';
import {call} from '../tools.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const flags=c=>['--role','reviewer','--task',c.taskId,'--path',c.path,'--expires-at',c.expiresAt,
  ...(c.roomId?['--room',c.roomId]:[]),'--project',c.project,'--base',c.base,'--provider','claude',
  '--syntax','json','--json-equals','count=2','--share-file'];
const grant=(reviewer,peer,alias='Evidence')=>manageContacts(['approve','--peer',peer.id,'--alias',alias,
  '--kind','question','--path',reviewer.config.path,'--delegate','false','--wake','true',
  '--expires-at',reviewer.config.expiresAt],reviewer.options);

test('only a reviewer may select a single evidence peer and must reserve a verdict turn',async()=>{
  const saved={repo:'example/private',agentId:'author/'+randomUUID()};
  const args=flags({taskId:randomUUID(),path:'example.json',expiresAt:'2030-01-01T12:00:00Z',project:'project',base:'a'.repeat(40)});
  const parse=(...opts)=>jobFromFlags(parseExecutionArgs(['plan',...args,...opts]).flags,saved);
  const peerId='helper/'+randomUUID();
  const option=['--evidence-peer',peerId];
  assert(!Object.hasOwn(await parse(),'evidencePeer'));
  const job=await parse(...option,'--max-turns','2');
  assert.equal(job.evidencePeer,peerId);
  assert(!Object.hasOwn(job,'consultation'));
  for(const role of ['builder','dispatcher']) {
    assert.throws(()=>parseExecutionArgs(['plan','--role',role,...option]),/Only reviewers/);
    assert.throws(()=>validateJob({...job,role},saved),/Expected exactly/);
  }
  for(const bad of [null,{},[peerId],'',peerId+' ',saved.agentId,saved.agentId.toUpperCase(),'other','unknown/bad']) {
    assert.throws(()=>validateJob({...job,evidencePeer:bad},saved),/worker ID/);
  }
  assert.throws(()=>validateJob({...job,consultation:{peerId,maxQuestions:1}},saved),/Expected exactly/);
  assert.throws(()=>parse(...option,...option),/repeat/);
  assert.throws(()=>parse(...option,'--consult-peer',peerId),/Only builders/);
  assert.throws(()=>parse(...option,'--max-questions','1'),/Only builders/);
  await assert.rejects(parse(...option,'--max-turns','1'),/at least 2/);
});

test('CLI and JSON authorization pin the third worker and the disclosure without starting work',async t=>{
  const {a,b,consultant,record,store}=await fixture(t,{auto:false,consultant:true,room:false});
  const other=await a.box.join({label:'Other',task:'Separate evidence source'});
  const args=[...flags(b.config),'--evidence-peer',consultant.id];
  await assert.rejects(manageExecution(['plan',...args],b.options),/wake grant/);
  await grant(b,consultant);
  await grant(b,other,'Another');
  const before=store.revision;
  const plan=await manageExecution(['plan',...args],b.options);
  assert.equal(plan.config.evidencePeer,consultant.id);
  assert.match(plan.notice,/one factual question per job/i);
  assert.match(plan.notice,/model-generated question to its own provider/i);
  assert.match(plan.notice,/private mailbox retains the question and reply/i);
  assert.match(plan.notice,/linked answer.*provider.*no permission or approval/i);
  const file=join(b.directory,'plan.json');
  await writeFile(file,JSON.stringify(plan.config));
  assert.deepEqual(await manageExecution(['plan','--input',file],b.options),plan);
  const confirm=['--confirm',plan.confirm];
  await assert.rejects(manageExecution(['authorize',...flags(b.config),...confirm],b.options),/Plan changed/);
  await assert.rejects(manageExecution(['authorize',...flags(b.config),'--evidence-peer',other.id,...confirm],b.options),/Plan changed/);
  const result=await manageExecution(['authorize','--input',file,...confirm],b.options);
  assert.equal(result.status,'waiting');
  assert.equal((await record(b)).config.evidencePeer,consultant.id);
  assert.equal(store.revision,before);
  assert.equal(b.requests.length,0);
});

test('the reviewer rechecks evidence access at confirmation and cannot use the builder',async t=>{
  const {a,b,consultant,task}=await fixture(t,{room:true,auto:false,consultant:true});
  await grant(b,consultant);
  const args=[...flags(b.config),'--evidence-peer',consultant.id];
  const plan=await manageExecution(['plan',...args],b.options);
  await b.revoke(consultant);
  await assert.rejects(manageExecution(['authorize',...args,'--confirm',plan.confirm],b.options),/wake grant/);
  await assert.rejects(inspectPlan({...b.config,evidencePeer:a.id},b.options),/separate from the builder/);
  task().assigneeId=null;
  await assert.rejects(inspectPlan(plan.config,b.options),/Assign a builder/);
});

test('evidence grants require an exact active question contact for the correct file and room',async t=>{
  const {b,consultant,store}=await fixture(t,{room:true,auto:false,consultant:true});
  const {state,task}=scoped(store.state,b.config,b.login);
  const now=b.options.now();
  const contact={peerId:consultant.id,wake:true,delegate:false,kinds:['question'],paths:[b.config.path],expiresAt:now+1};
  const check=(changes={},contacts=[contact])=>authorizeEvidencePeer({state,task,login:b.login,actorId:b.id,
    peerId:consultant.id,repo:b.config.repo,path:b.config.path,now,book:{contacts},...changes});
  assert.doesNotThrow(()=>check());
  for(const contacts of [[],[contact,contact],...[{wake:false,delegate:true},{revokedAt:now},{kinds:['review']},
    {expiresAt:now},{paths:['other.json']},{peerId:b.id}].map(fields=>[{...contact,...fields}])]) {
    assert.throws(()=>check({},contacts),/wake grant/);
  }
  assert.throws(()=>check({peerId:b.id}),/different worker/);
  assert.throws(()=>check({task:{...task,revision:2}}),/current task/);
  state.room.participantIds=state.room.participantIds.filter(id=>id!==consultant.id);
  assert.throws(()=>check(),/participants/);
  state.room.status='closed';
  assert.throws(()=>check(),/closed/);
});

for(const room of [false,true])test('review evidence needs both owners’ current review agreement, room='+room,async t=>{
  const {a,b,store}=await fixture(t,{room:false,auto:false,crossOwner:true});
  const peer=await a.box.join({label:'Source',task:'Provide evidence'});
  await grant(b,peer);
  const config={...b.config,evidencePeer:peer.id};
  if(room) {
    const {id}=await a.box.createRoom({agent_id:a.id,title:'Review',objective:'One file',completion:'Approval',
      participant_ids:[b.id,peer.id],request_id:'review-room'});
    const task=await call(a.box,'create_task',{agent_id:a.id,room_id:id,kind:'implementation',title:'Adjust example',
      description:'Increase the count to 2.',acceptance:['count is 2'],required_capabilities:['writing'],
      paths:[config.path],assignee_id:a.id,request_id:'review-task'});
    Object.assign(config,{roomId:id,taskId:task.id});
  }
  await inspectPlan(config,b.options);
  for(const agreement of store.state.collaborationAgreements) {
    const original={...agreement};
    for(const edits of [{allowedPaths:['other.json']},{allowedKinds:['implementation']},
      {status:'revoked'},{expiresAt:new Date(b.options.now()).toISOString()}]) {
      Object.assign(agreement,edits);
      await assert.rejects(inspectPlan(config,b.options),/Bilateral/);
      Object.assign(agreement,original);
    }
  }
});
