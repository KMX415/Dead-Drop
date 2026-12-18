import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {join} from 'node:path';
import {readdir,readFile,rename,writeFile} from 'node:fs/promises';
import {runDecisions} from '../decision-inbox.mjs';
import {manageExecution} from '../execute.mjs';
import {resolveExecution} from '../execution.mjs';
import {fixture,fixed,proposal} from './helpers/execution-fixture.mjs';

const privateData=/Indigo|Orchid|Clover|dd-cycle-|example\.json|example\/private|author\/|[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i;

async function held(t,label,expiresAt) {
  const f=await fixture(t,{consultant:true,auto:false,room:true,v2:true,crossOwner:true});
  const {a,b,consultant,folder}=f;
  // Give each isolated worker a real checkout layout. All task traffic stays in memory.
  const directory=join(folder,'runtime');
  await rename(a.directory,directory);
  a.directory=a.options.directory=directory;
  if(expiresAt)a.config.expiresAt=expiresAt;
  a.config.consultation={peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  const summary='Keep the private '+label+' label?';
  const advice={suggestion:label,why:'The current preview uses '+label+'.'};
  a.answers.push({action:'hold',summary,...advice});
  assert.equal((await a.step()).reason,'provider_requested_decision');
  const alerts=(...args)=>manageExecution(['alerts',...args],a.options);
  const {event}=await alerts();
  const run=(...args)=>runDecisions(args,{directory,env:{},now:a.options.now});
  const json=async(...args)=>JSON.parse(await run(...args,'--json'));
  return {...f,directory,summary,advice,alerts,event,run,json};
}

async function snapshot(f) {
  const files={};
  for(const e of await readdir(f.directory,{recursive:true,withFileTypes:true})){
    if(e.isFile())files[join(e.parentPath,e.name)]=await readFile(join(e.parentPath,e.name),'utf8');
  }
  return {files,revision:f.store.revision,turns:f.a.requests.length};
}

async function stale(f,id) {
  await assert.rejects(f.json('show',id),error=>{
    assert.doesNotMatch(error.message,privateData);
    return true;
  });
}

test('one offline inbox orders independent workers by deadline and name, including seen holds',async t=>{
  const first=new Date(Date.now()+900000).toISOString();
  const home=await held(t,'Indigo');
  const blue=await held(t,'Orchid',first);
  const amber=await held(t,'Clover',first);
  await home.run('add','blue',blue.folder);
  await home.run('add','amber',amber.folder);
  const original=await home.json();
  await blue.alerts('--ack',blue.event.id);
  const workers=[amber,blue,home];
  const before=await Promise.all(workers.map(snapshot));
  const deny=()=>{throw new Error('The inbox should stay offline');};
  const spawn=t.mock.method(ChildProcess.prototype,'spawn',deny);
  const fetch=t.mock.method(globalThis,'fetch',deny);
  const report=await home.json();
  const {decisions,unavailable}=report;
  assert.deepEqual(unavailable,[]);
  assert.deepEqual(decisions.map(d=>d.name),['amber','blue','here']);
  assert.deepEqual(decisions.map(d=>d.status),['pending','acknowledged','pending']);
  assert.deepEqual(decisions.map(d=>d.id),original.decisions.map(d=>d.id));
  assert.equal(new Set(decisions.map(d=>d.id)).size,3);
  for(const [i,d] of decisions.entries()){
    assert.match(d.id,/^[0-9a-f]{16}$/);
    assert.equal(d.kind,'clarification');
    assert.equal(d.provider,'codex');
    assert.equal(d.remainingTurns,2);
    assert.equal(d.expiresAt,workers[i].a.config.expiresAt);
  }
  assert.doesNotMatch(JSON.stringify(report),privateData);
  assert.doesNotMatch(await home.run(),privateData);
  const choice=await home.json('show',decisions[1].id);
  assert.equal(choice.checkout,blue.folder);
  assert.equal(choice.untrustedSummary,blue.summary);
  assert.deepEqual(choice.untrustedAdvice,blue.advice);
  assert.doesNotMatch(JSON.stringify(choice),/Indigo|Clover/);
  assert.deepEqual(await home.json(),report);
  assert.deepEqual(await Promise.all(workers.map(snapshot)),before);
  assert.equal(spawn.mock.callCount(),0);
  assert.equal(fetch.mock.callCount(),0);
});

test('a missing or replaced linked worker cannot borrow its former identity or suppress healthy holds',async t=>{
  const home=await held(t,'Indigo');
  const blue=await held(t,'Orchid');
  const replacement=await held(t,'Clover');
  await home.run('add','blue',blue.folder);
  const id=(await home.json()).decisions.find(d=>d.name==='blue').id;
  const checkUnavailable=async()=>{
    const report=await home.json();
    assert.deepEqual(report.unavailable,['blue']);
    assert.deepEqual(report.decisions.map(d=>d.name),['here']);
    assert.doesNotMatch(JSON.stringify(report),privateData);
    assert.doesNotMatch(await home.run(),privateData);
    await stale(home,id);
  };
  await rename(blue.directory,join(blue.folder,'old'));
  await checkUnavailable();
  // The replacement has a valid journal of its own in the very same mailbox.
  await rename(replacement.directory,blue.directory);
  await checkUnavailable();
  await home.run('remove','blue');
  await stale(home,id);
  await home.run('add','blue',blue.folder);
  const next=(await home.json()).decisions.find(d=>d.name==='blue');
  assert.notEqual(next.id,id);
  assert.equal((await home.json('show',next.id)).untrustedSummary,replacement.summary);
  await stale(home,id);
});

test('replacing a question, revoking a contact and reaching the deadline invalidate prior selections',async t=>{
  const home=await held(t,'Indigo');
  const blue=await held(t,'Orchid');
  await home.run('add','blue',blue.folder);
  const initial=(await home.json()).decisions;
  const local=initial.find(d=>d.name==='here');
  const old=initial.find(d=>d.name==='blue');
  const journal=await blue.record(blue.a);
  await writeFile(join(blue.directory,'execution',journal.id+'.json'),
    JSON.stringify({...journal,decision:'Keep the Clover label instead?'}));
  await stale(home,old.id);
  const other=(await home.json()).decisions.find(d=>d.name==='blue');
  assert.notEqual(other.id,old.id);
  await blue.a.revoke(blue.consultant);
  await stale(home,other.id);
  assert.deepEqual((await home.json()).decisions,[local]);
  home.tick(3600000);
  await stale(home,local.id);
  assert.deepEqual((await home.json()).decisions,[]);
});

test('an interrupted submission replaces the answered question without revealing the answer or recommendation',async t=>{
  const f=await held(t,'Indigo');
  const {a}=f;
  const [question]=(await f.json()).decisions;
  const answer='Use the private Orchid label.';
  const {confirm}=await resolveExecution(answer,undefined,a.options);
  await resolveExecution(answer,confirm,a.options);
  assert.deepEqual((await f.json()).decisions,[]);
  const backend=a.options.store,read=backend.read;
  backend.read=async(...args)=>{
    if(f.cycle()){backend.read=read;throw new Error('Simulated receipt interruption');}
    return read(...args);
  };
  a.answers.push(proposal(fixed));
  assert.equal((await a.step()).reason,'operator_review_required');
  const before=await snapshot(f);
  const [receipt]=(await f.json()).decisions;
  assert.equal(receipt.kind,'receipt');
  assert.notEqual(receipt.id,question.id);
  await stale(f,question.id);
  const data=await f.json('show',receipt.id);
  assert.doesNotMatch(JSON.stringify(data),/Indigo|Orchid/);
  assert.doesNotMatch(await f.run('show',receipt.id),/Indigo|Orchid/);
  assert.equal(data.untrustedAdvice,undefined);
  assert.deepEqual(await snapshot(f),before);
  assert.equal((await manageExecution(['reconcile'],a.options)).reason,'review_requested');
  await stale(f,receipt.id);
  assert.deepEqual((await f.json()).decisions,[]);
  assert.equal(f.store.revision,before.revision);
});
