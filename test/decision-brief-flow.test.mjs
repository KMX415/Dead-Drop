import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {mkdir,readdir,readFile,rename,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname,join} from 'node:path';
import {runDecisions} from '../decision-inbox.mjs';
import {manageExecution} from '../execute.mjs';
import {approved,change,fixture,fixed,proposal} from './helpers/execution-fixture.mjs';

const privateText=/Indigo|Orchid|Clover|dd-cycle-|example\.json|example\/private|author\/|other\/|[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i;

async function setup(t,{room=true}={}) {
  const f=await fixture(t,{room,crossOwner:true,auto:false,consultant:true,v2:true});
  const {a,b,consultant,folder}=f;
  for(const [peer,checkout] of [[a,'local'],[b,'remote']]){
    const directory=join(folder,checkout,'runtime');
    await mkdir(dirname(directory));
    await rename(peer.directory,directory);
    peer.directory=peer.options.directory=directory;
  }
  a.config.consultation={peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  const run=(...args)=>runDecisions(args,{directory:a.directory,env:{},now:a.options.now});
  const link=(alias,peer)=>run('add',alias,dirname(peer.directory));
  return {...f,run,link};
}

async function snapshot({a,b,consultant,store}){
  const peers=[a,b,consultant],files={};
  for(const peer of peers){
    for(const entry of await readdir(peer.directory,{recursive:true,withFileTypes:true})){
      if(!entry.isFile())continue;
      const path=join(entry.parentPath,entry.name);
      files[path]=await readFile(path);
    }
  }
  return {files,revision:store.revision,turns:peers.map(p=>p.requests.length)};
}

async function brief(t,home,...others){
  const workers=[home,...others];
  const before=await Promise.all(workers.map(snapshot));
  const deny=()=>{throw Error('A local brief cannot start a process or contact a service');};
  const spawn=t.mock.method(ChildProcess.prototype,'spawn',deny);
  const fetch=t.mock.method(globalThis,'fetch',deny);
  try{
    const raw=await home.run('brief','--json');
    assert.doesNotMatch(raw,privateText);
    assert.doesNotMatch(await home.run('brief'),privateText);
    const result=JSON.parse(raw);
    assert.deepEqual(result.decisions,JSON.parse(await home.run('--json')).decisions);
    assert.deepEqual(result.unavailable,[]);
    assert.deepEqual(result.stopped,[]);
    assert.deepEqual(await Promise.all(workers.map(snapshot)),before);
    assert.equal(spawn.mock.callCount(),0);
    assert.equal(fetch.mock.callCount(),0);
    return result;
  }finally{
    fetch.mock.restore();
    spawn.mock.restore();
  }
}

async function heldReview(t){
  const f=await setup(t);
  f.a.answers.push(proposal(fixed));
  f.b.answers.push({action:'hold',summary:'The private Orchid prerequisite is missing.'});
  assert.equal((await f.a.step()).reason,'review_requested');
  assert.equal((await f.b.step()).reason,'provider_requested_decision');
  assert.equal((await f.a.step()).reason,'awaiting_verdict');
  return f;
}

test('a waiting builder is linked only to the blocked reviewer for its own proposal',async t=>{
  const home=await heldReview(t),other=await heldReview(t);
  // Same provider, mailbox name, owner names, file and task description.
  await home.link('unrelated',other.b);
  const alone=await brief(t,home,other);
  assert.deepEqual(alone.blockers.map(row=>row.name),['unrelated']);
  assert.equal(alone.pending.length,1);
  assert.equal(alone.pending[0].waitingOn,undefined);
  assert.equal(alone.pending[0].reviewerReportedHold,true);
  assert.match(await home.run(),/reviewer reported a hold/);
  await home.link('design',home.b);
  const {decisions,blockers,pending,clear}=await brief(t,home,other);
  assert.deepEqual(decisions,[]);
  assert.deepEqual(clear,[]);
  assert.deepEqual(blockers.map(row=>row.name).sort(),['design','unrelated']);
  const reviewer=blockers.find(row=>row.name==='design');
  assert.deepEqual([reviewer.role,reviewer.status,reviewer.reason,reviewer.expiresAt],
    ['reviewer','held','provider_requested_decision',home.b.config.expiresAt]);
  assert.equal(pending.length,1);
  const [builder]=pending;
  assert.deepEqual([builder.name,builder.role,builder.status,builder.reason,builder.waitingOn],
    ['here','builder','waiting','awaiting_verdict','design']);
  assert.equal((await manageExecution(['alerts'],home.b.options)).event,undefined);
  const text=await home.run();
  assert.match(text,/reviewer blocked at design/);
  assert.doesNotMatch(text,/reviewer reported a hold/);
  assert.match(text,/review held without a verdict/);
  assert.doesNotMatch(text,/No active|No open job|Orchid/);
  assert.deepEqual(JSON.parse(await home.run('--json')),JSON.parse(await home.run('list','--json')));
  assert.deepEqual(JSON.parse(await home.run('--json')).clear.sort(),['design','here','unrelated']);
});

test('a second-round reviewer must match both the current cycle and the expected round',async t=>{
  const f=await setup(t);
  const {a,b}=f;
  await f.link('review',b);
  a.answers.push(proposal('{"count":2}'),proposal(fixed));
  b.answers.push(change,{action:'hold',summary:'An Orchid prerequisite is missing.'});
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'provider_requested_decision');
  assert.equal((await a.step()).reason,'awaiting_verdict');
  assert.equal((await brief(t,f)).pending[0].waitingOn,'review');
  const original=await f.record(b);
  for(const patch of [{cycleId:randomUUID()},{round:2},{cycleId:undefined}]){
    await writeFile(join(b.directory,'execution',original.id+'.json'),JSON.stringify({...original,...patch}));
    const report=await brief(t,f);
    assert.equal(report.pending[0].waitingOn,undefined);
    assert.equal(report.blockers[0].name,'review');
  }
});

test('a dispatched turn and a lost submission receipt are not mistaken for an idle job',async t=>{
  const f=await setup(t);
  const {a,b,store}=f;
  await f.link('check',b);
  let duringCall;
  a.answers.push(async()=>{
    duringCall=JSON.parse(await f.run('brief','--json'));
    return proposal(fixed);
  });
  store.afterWrite=async()=>{if(f.cycle())throw Object.assign(new Error('Lost receipt'),{uncertain:true});};
  await assert.rejects(a.step(),/Lost receipt/);
  delete store.afterWrite;
  const current=report=>report.pending.find(row=>row.name==='here');
  assert.equal(current(duringCall).reason,'turn_dispatched');
  assert.equal(current(duringCall).remainingTurns,2);
  const before=store.revision;
  assert.equal(current(await brief(t,f)).reason,'result_recorded');
  assert.match(await f.run(),/delivery unconfirmed/);
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(store.revision,before);
  assert.equal(a.requests.length,1);
  assert.equal(current(await brief(t,f)).reason,'review_requested');
});

test('a revoked peer removes the action but keeps the held job visible without its text',async t=>{
  const f=await setup(t);
  f.a.answers.push({action:'hold',summary:'Keep Indigo?'});
  assert.equal((await f.a.step()).status,'held');
  const first=await brief(t,f);
  assert.equal(first.decisions.length,1);
  await f.a.revoke(f.consultant);
  const report=await brief(t,f);
  assert.deepEqual(report.decisions,[]);
  assert.equal(report.blockers[0].status,'held');
  assert.equal(report.blockers[0].name,'here');
  assert.equal(report.blockers[0].id,undefined);
  await assert.rejects(f.run('show',first.decisions[0].id),/no longer available/);
  await assert.rejects(manageExecution(['dismiss'],f.a.options));
});

test('a mandatory approval after dismissal stays visible without offering another dismissal or alert',async t=>{
  const f=await setup(t);
  const {a}=f;
  const cli=(...args)=>manageExecution(args,a.options);
  a.answers.push({action:'hold',summary:'Which private Indigo label?',suggestion:'Orchid',why:'Clover convention.'});
  assert.equal((await a.step()).status,'held');
  const first=await brief(t,f);
  assert.equal(first.decisions.length,1);
  assert.deepEqual(first.blockers,[]);
  const {confirm}=await cli('dismiss');
  assert.equal((await cli('dismiss','--confirm',confirm)).reason,'decision_recorded');
  a.answers.push({action:'hold',summary:'An explicit choice is required for Indigo.'});
  assert.equal((await a.step()).status,'held');
  const result=await brief(t,f);
  assert.deepEqual(result.decisions,[]);
  assert.deepEqual(result.pending,[]);
  assert.deepEqual(result.clear,[]);
  assert.equal(result.blockers.length,1);
  const [entry]=result.blockers;
  assert.deepEqual([entry.name,entry.role,entry.status,entry.reason,entry.expiresAt],
    ['here','builder','held','provider_requested_decision',a.config.expiresAt]);
  assert.equal((await cli('alerts')).event,undefined);
  assert.match((await cli('decision')).untrustedSummary,/Indigo/);
  await assert.rejects(cli('dismiss'));
  await assert.rejects(cli('dismiss','--confirm',confirm));
  assert.equal(a.requests.length,2);
  assert.equal(f.cycle(),undefined);
});

test('a pending peer answer needs no intervention and both workers clear after independent review',async t=>{
  const f=await setup(t,{room:false});
  const {a,b,consultant}=f;
  a.answers.push({action:'ask',summary:'Which label should the Indigo example retain?'},proposal(fixed));
  assert.equal((await a.step()).reason,'awaiting_answer');
  const waiting=await brief(t,f);
  assert.deepEqual(waiting.decisions,[]);
  assert.deepEqual(waiting.blockers,[]);
  assert.deepEqual(waiting.clear,[]);
  assert.equal(waiting.pending.length,1);
  const [row]=waiting.pending;
  assert.deepEqual([row.name,row.role,row.status,row.reason,row.waitingOn],
    ['here','builder','waiting','awaiting_answer',undefined]);
  const [question]=f.snapshot().messages;
  await consultant.box.send({agent_id:consultant.id,to:a.id,kind:'answer',request_id:'reply',
    reply_to:question.id,body:'Keep demo for the Orchid preview.'});
  await f.link('design',b);
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await a.step()).reason,'awaiting_verdict');
  const active=await brief(t,f);
  assert.equal(active.pending.find(p=>p.name==='here').waitingOn,undefined);
  assert.deepEqual(active.blockers,[]);
  b.answers.push(approved);
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).reason,'proposal_approved');
  const done=await brief(t,f);
  assert.deepEqual(done.clear.sort(),['design','here']);
  assert.deepEqual(done.decisions,[]);
  assert.deepEqual(done.blockers,[]);
  assert.deepEqual(done.pending,[]);
});
