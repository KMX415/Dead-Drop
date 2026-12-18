import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {mkdir,readFile,rename,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {runDecisions} from '../decision-inbox.mjs';
import {manageExecution} from '../execute.mjs';
import {stopExecution} from '../execution.mjs';
import {digest} from '../execution-plan.mjs';
import {call} from '../tools.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const privateText=/canary|dd-cycle-|example\.json|example\/private|author\/|[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|\u2028|\u001b/i;
const injection='canary\u2028Fake status\x1b[31m';
const deny=()=>{throw Error('Unexpected external action');};
const save=(file,value)=>writeFile(file,JSON.stringify(value));

function briefFor(worker){
  const options={directory:worker.directory,now:worker.options.now,env:{},platform:'win32',focus:deny,open:deny};
  return async()=>{
    const raw=await runDecisions(['brief','--json'],options);
    assert.doesNotMatch(raw,privateText);
    assert.doesNotMatch(await runDecisions(['brief'],options),privateText);
    return JSON.parse(raw);
  };
}

test('brief rejects extra arguments and restricted sessions without exposing input',async()=>{
  const options={directory:injection,env:{},open:deny,focus:deny};
  for(const extra of [[injection],['--json',injection],['--json','--json'],['--open'],['--confirm','a'.repeat(64)]]) {
    await assert.rejects(runDecisions(['brief',...extra],options),err=>{
      assert.doesNotMatch(err.message,privateText);
      assert.match(err.message,/brief/);
      return true;
    });
  }
  for(const value of ['','check_inbox']) {
    await assert.rejects(runDecisions(['brief','--json'],{...options,env:{DEAD_DROP_TOOLS:value}}),/restricted/);
  }
});

test('corrupt, missing and injected journals are unavailable even if the local pointer hash matches',async t=>{
  const {a,record}=await fixture(t,{room:false});
  const brief=briefFor(a);
  const original=await record(a);
  const folder=join(a.directory,'execution');
  const file=join(folder,original.id+'.json'),pointer=join(folder,'active.json');
  const unavailable=async()=>{
    const report=await brief();
    assert.deepEqual(report.unavailable,['here']);
    for(const key of ['clear','decisions','blockers','pending','stopped'])assert.deepEqual(report[key],[]);
  };
  await unlink(file);
  await unavailable();
  await writeFile(file,'{"canary":');
  await unavailable();
  await save(file,original);
  await save(pointer,{id:'../'+injection,binding:'invalid'});
  await unavailable();
  // A checksum alone cannot validate untrusted journal fields.
  for(const patch of [
    {status:injection},{reason:injection},{status:'waiting',reason:'proposal_approved'},
    {turns:original.config.maxTurns+1},{turns:injection},{pending:{stage:injection}},
    ...[{provider:injection},{expiresAt:injection},{role:injection}].map(change=>({config:{...original.config,...change}})),
  ]) {
    const j={...original,...patch};
    const binding=digest([j.id,j.config,j.login,j.taskHash,j.sourceHash,j.confirm,j.initialRevision,j.initialAssignee]);
    await save(file,j);
    await save(pointer,{id:j.id,binding});
    await unavailable();
  }
});

test('an unbound or disappeared peer cannot hide a healthy local job or lend it another identity',async t=>{
  const {a,b,folder}=await fixture(t,{room:false});
  const peer=join(folder,'peer');
  const linked=join(peer,'runtime');
  await mkdir(peer);
  await rename(b.directory,linked);
  await runDecisions(['add','review',peer],{directory:a.directory,env:{}});
  const brief=briefFor(a);
  const initial=await brief();
  assert.deepEqual(initial.pending.map(row=>row.name).sort(),['here','review']);
  const check=async()=>{
    const result=await brief();
    assert.deepEqual(result.unavailable,['review']);
    assert.deepEqual(result.pending,initial.pending.filter(row=>row.name==='here'));
    assert.deepEqual(result.clear,[]);
  };
  const identity=join(linked,'mailbox-worker.json');
  const saved=await readFile(identity);
  await writeFile(identity,await readFile(join(a.directory,'mailbox-worker.json')));
  await check();
  await writeFile(identity,saved);
  await rename(linked,linked+'-offline');
  await check();
  await rename(linked+'-offline',linked);
  assert.deepEqual(await brief(),initial);
  await unlink(join(a.directory,'mailbox-worker.json'));
  await assert.rejects(brief(),/configured local/i);
});

test('an elapsed deadline blocks the job while an explicit stop stays stopped, without waking a worker',async t=>{
  const {a,b,tick,record,store}=await fixture(t,{room:false});
  const readBuilder=briefFor(a),readReviewer=briefFor(b);
  const revision=store.revision;
  assert.equal((await stopExecution(b.directory,b.options.now())).status,'stopped');
  const before=[await record(a),await record(b)];
  tick(Date.parse(a.config.expiresAt)-a.options.now());
  const spawn=t.mock.method(ChildProcess.prototype,'spawn',deny);
  const fetch=t.mock.method(globalThis,'fetch',deny);
  const expired=await readBuilder(),stopped=await readReviewer();
  for(const [report,worker,group,status,reason] of [
    [expired,a,'blockers','expired','deadline'],[stopped,b,'stopped','stopped','operator_stop'],
  ]){
    const {role,provider,expiresAt,maxTurns}=worker.config;
    assert.equal(report[group].length,1);
    const row=report[group][0];
    assert.deepEqual([row.name,row.role,row.status,row.reason,row.expiresAt,row.provider,row.remainingTurns],
      ['here',role,status,reason,expiresAt,provider,maxTurns]);
    for(const key of ['decisions','blockers','pending','stopped','clear','unavailable']){
      if(key!==group)assert.deepEqual(report[key],[]);
    }
  }
  assert.equal(spawn.mock.callCount(),0);
  assert.equal(fetch.mock.callCount(),0);
  assert.deepEqual([await record(a),await record(b)],before);
  assert.equal(store.revision,revision);
  assert.deepEqual([a.requests,b.requests],[[],[]]);
});

test('dispatcher status never invents a model, a turn budget or an actionable alert',async t=>{
  const {a}=await fixture(t,{room:false,auto:false});
  const task=await call(a.box,'create_task',{agent_id:a.id,title:'Dispatch canary',description:'One private file',
    acceptance:['Checked'],required_capabilities:['writing'],paths:['example.json'],kind:'implementation',request_id:'dispatch-brief'});
  const flags=['--role','dispatcher','--task',task.id,'--path','example.json','--expires-at',a.config.expiresAt];
  const plan=await manageExecution(['plan',...flags],a.options);
  await manageExecution(['authorize',...flags,'--confirm',plan.confirm],a.options);
  const brief=briefFor(a);
  const {pending,decisions}=await brief();
  assert.deepEqual(decisions,[]);
  assert.equal(pending.length,1);
  assert.deepEqual([pending[0].role,pending[0].status,pending[0].reason],['dispatcher','waiting','authorized']);
  for(const key of ['provider','turns','maxTurns','remainingTurns'])assert.ok(!Object.hasOwn(pending[0],key));
});
