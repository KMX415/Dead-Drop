import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFile,writeFile,unlink} from 'node:fs/promises';
import {parseExecutionArgs,ExecutionInputError} from '../execution-input.mjs';
import {manageExecution} from '../execute.mjs';
import {inspectExecutionAlerts} from '../execution-alerts.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const note='private-title-9531';
const read=async file=>JSON.parse(await readFile(file,'utf8'));
const save=(file,value)=>writeFile(file,JSON.stringify(value));
const input='a'.repeat(64);
test('alert commands require exactly one supported action and never echo arguments',()=>{
  assert.deepEqual(parseExecutionArgs(['alerts']),{action:'alerts'});
  for(const flag of ['--notify','--ack']) {
    assert.deepEqual(parseExecutionArgs(['alerts',flag,input]),{action:'alerts',alert:{operation:flag.slice(2),value:input}});
    for(const id of [note,'',input.slice(1),input+'a',input.toUpperCase(),' '+input, input+'\n']) {
      assert.throws(()=>parseExecutionArgs(['alerts',flag,id]),e=>e instanceof ExecutionInputError&&!e.message.includes(note));
    }
  }
  for(const flags of [['--desktop'],['--desktop','true'],['--ack'],['--input',note],
    ['--desktop','on','--notify',input],['--desktop','off','--desktop','on'],['--ack',input,'--ack',input]]) {
    assert.throws(()=>parseExecutionArgs(['alerts',...flags]),ExecutionInputError);
  }
});

async function decision(t) {
  const f=await fixture(t,{consultant:true,auto:false,room:false});
  const {a}=f;
  const calls=[];
  a.options.desktopNotify=async kind=>{calls.push(kind);return true;};
  const cli=(...args)=>manageExecution(['alerts',...args],a.options);
  a.config.consultation={peerId:f.consultant.id,maxQuestions:1};
  await a.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push({action:'hold',summary:note});
  assert.equal((await a.step()).status,'held');
  const report=await cli();
  assert.equal(report.status,'pending');
  assert.deepEqual(calls,[]);
  const path=name=>join(a.directory,name);
  const journal=path('execution/'+(await f.record(a)).id+'.json');
  return {...f,calls,cli,path,journal,event:report.event};
}

test('a changed worker cannot inherit the old desktop preference or act on its event',async t=>{
  const f=await decision(t);
  const {cli,path,a,event}=f;
  await cli('--desktop','on');
  const identity=path('mailbox-worker.json');
  const saved=await read(identity);
  await save(identity,{...saved,agentId:saved.login+'/'+randomUUID()});
  assert.equal((await cli()).event,undefined);
  await assert.rejects(cli('--notify',event.id));
  await unlink(path('execution/active.json'));
  assert.deepEqual(await cli(),{desktop:false,status:'none'});
  assert.deepEqual(f.calls,[]);
  assert.equal(a.requests.length,1);
});

test('restricted sessions and mismatched mailbox configuration cannot read or change alerts',async t=>{
  const {a,cli,event,path,calls}=await decision(t);
  const {directory,now}=a.options;
  for(const env of [{DEAD_DROP_TOOLS:''},{AGENT_MAILBOX_REPO:'other/mailbox'}]) {
    a.options.env=env;
    assert.deepEqual(await inspectExecutionAlerts(directory,env,now()),{desktop:false,status:'unavailable'});
    await assert.rejects(cli('--desktop','on'));
    await assert.rejects(cli('--ack',event.id));
  }
  a.options.env={AGENT_MAILBOX_REPO:a.config.repo};
  await save(path('config.json'),{repo:'other/mailbox'});
  await assert.rejects(cli());
  assert.equal((await inspectExecutionAlerts(directory,a.options.env,now())).status,'unavailable');
  assert.deepEqual(calls,[]);
});

test('stale event keys cannot acknowledge a different question on the same worker',async t=>{
  const {cli,event,journal,a,calls}=await decision(t);
  const before=await read(journal);
  await save(journal,{...before,decision:'Different decision?'});
  const next=await cli();
  assert.notEqual(next.event.id,event.id);
  await assert.rejects(cli('--ack',event.id));
  assert.equal((await cli()).status,'pending');
  assert.deepEqual(calls,[]);
  assert.equal(a.requests.length,1);
});

test('policy expiry, narrower local scope, missing policy and revoked trust suppress an existing event',async t=>{
  const {cli,event,path,a,consultant,calls}=await decision(t);
  await cli('--desktop','on');
  const policy=path('autonomy.json'),original=await read(policy);
  for(const patch of [{expires_at:new Date(a.options.now()).toISOString()},
    {allowed_paths:['elsewhere.json']},{allowed_kinds:['implementation']},{owner:'other'}]) {
    await save(policy,{...original,...patch});
    assert.equal((await cli()).event,undefined);
    await assert.rejects(cli('--notify',event.id));
  }
  await unlink(policy);
  assert.equal((await cli()).status,'unavailable');
  await save(policy,original);
  assert.equal((await cli()).event.id,event.id);
  await a.revoke(consultant);
  assert.equal((await cli()).event,undefined);
  await assert.rejects(cli('--ack',event.id));
  assert.deepEqual(calls,[]);
});

test('corrupt alert state fails closed without hiding the original execution decision',async t=>{
  const {a,cli,path,event,calls}=await decision(t);
  await cli('--desktop','on');
  const file=path('execution/alert-receipt.json');
  await save(file,{version:1,id:event.id,delivery:note,acknowledged:true});
  assert.deepEqual(await cli(),{desktop:false,status:'unavailable'});
  await assert.rejects(cli('--notify',event.id));
  assert.equal((await manageExecution(['decision'],a.options)).untrustedSummary,note);
  assert.deepEqual(calls,[]);
  await unlink(file);
  await save(path('execution/alert-settings.json'),{version:1,enabled:note});
  assert.equal((await cli()).status,'unavailable');
  await assert.rejects(cli('--notify',event.id));
  assert.equal((await cli('--desktop','off')).desktop,false);
});

test('uncertain delivery survives restart and can be retried explicitly with the current ID',async t=>{
  const {a,cli,path,event}=await decision(t);
  await cli('--desktop','on');
  let count=0;
  a.options.desktopNotify=async()=>{count++;if(count===1)throw new Error(note);return count===2?'uncertain':true;};
  for(const delivery of ['uncertain','uncertain','accepted']) {
    assert.equal((await cli('--notify',event.id)).event.delivery,delivery);
    const report=await manageExecution(['status'],a.options);
    assert.equal(report.alert.delivery,delivery);
    for(const secret of [note,event.id,a.id,a.config.path,a.config.repo])assert.ok(!JSON.stringify(report).includes(secret));
    assert.equal((await a.step()).status,'held');
  }
  assert.equal(count,3);
  const record=await read(path('execution/alert-receipt.json'));
  assert.deepEqual(record,{version:1,id:event.id,delivery:'accepted',acknowledged:false});
  await cli('--ack',event.id);
  await assert.rejects(cli('--notify',event.id));
  assert.equal(count,3);
});
