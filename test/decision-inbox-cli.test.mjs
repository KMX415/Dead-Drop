import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFile,rename,writeFile,unlink} from 'node:fs/promises';
import {runDecisions} from '../decision-inbox.mjs';
import {inspectExecutionAlerts} from '../execution-alerts.mjs';
import {stopExecution} from '../execution.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const secret='private-canary';
const deny=()=>{throw new Error('Unexpected UI request');};
const hidden=/canary|dd-cycle-|example\.json|example\/private|[0-9a-f]{64}/i;
async function make(t) {
  const f=await fixture(t,{auto:false,consultant:true,room:false});
  const {folder,a,consultant}=f;
  const directory=join(folder,'runtime');
  await rename(a.directory,directory);
  a.options.directory=a.directory=directory;
  const env={SystemRoot:'D:\\Test Windows',USERPROFILE:secret,GH_TOKEN:secret};
  const options={directory,now:a.options.now,platform:'win32',env,focus:deny,open:deny};
  const run=(...args)=>runDecisions(args,options);
  const json=async(...args)=>JSON.parse(await run(...args,'--json'));
  async function hold(summary='Keep the '+secret+' setting?') {
    a.config.consultation={peerId:consultant.id,maxQuestions:1};
    await a.authorize();
    assert.equal((await a.step()).reason,'accepted');
    a.answers.push({action:'hold',summary});
    assert.equal((await a.step()).status,'held');
    return (await inspectExecutionAlerts(directory,{},a.options.now())).event;
  }
  return {...f,directory,options,run,json,hold};
}

test('strict inbox arguments reject partial selections, extra options and restricted sessions without echoing input',async()=>{
  assert.match(await runDecisions(['--help']),/show ID/);
  for(const args of [['--json','--json'],['list',secret],['add','peer'],['add','one',secret,'two'],
    ['remove','one',secret],['show'],['show','a'.repeat(15)],['open','a'.repeat(17)],
    ['open','--json'],['show',secret],['--open',secret],['list','--open'],['open','a'.repeat(16),'--ack']]){
    await assert.rejects(runDecisions(args,{directory:secret,env:{}}),error=>{
      assert.match(error.message,/node decision-inbox/);
      assert.doesNotMatch(error.message,hidden);
      return true;
    });
  }
  for(const args of [[],['add','app',secret],['open','1'.repeat(16)],['show','1'.repeat(16)],['remove','app']])
    await assert.rejects(runDecisions(args,{env:{DEAD_DROP_TOOLS:''},open:deny,focus:deny}),/restricted/);
});

test('local open passes the exact decision to the trusted launcher with the local CLI environment',async t=>{
  const f=await make(t);
  assert.deepEqual(await f.json(),{decisions:[],clear:['here'],unavailable:[]});
  assert.match(await f.run('list'),/No active clarification or receipt alerts/);
  const event=await f.hold();
  const [{id}]=(await f.json()).decisions;
  const before=await f.record(f.a);
  const calls=[];
  f.options.open=async(...args)=>{calls.push(args);return true;};
  assert.deepEqual(await f.json('open',id),{id,window:'requested'});
  assert.equal(calls.length,1);
  const [scope,alert,mode]=calls[0];
  assert.equal(scope.env,f.options.env);
  assert.equal(scope.directory,f.directory);
  assert.equal(alert.id,event.id);
  assert.equal(mode,'open');
  assert.deepEqual(await f.record(f.a),before);
  assert.equal((await f.json()).decisions[0].status,'pending');
  assert.equal(f.a.requests.length,1);
  await stopExecution(f.directory);
  await assert.rejects(f.run('open',id),/no longer available/);
  assert.equal(calls.length,1);
});

test('linked open sends the event signal only, with an exact checkout fallback when the panel is closed',async t=>{
  const hub=await make(t),peer=await make(t);
  const event=await peer.hold();
  const calls=[];
  hub.options.focus=async(...args)=>{calls.push(args);return true;};
  await writeFile(join(peer.folder,'decision-inbox.mjs'),'throw Error("Never load linked checkout code")');
  assert.match(await hub.run('add','Docs',peer.folder),/docs/);
  const [{id}]=(await hub.json()).decisions;
  assert.equal(id,(await peer.json()).decisions[0].id);
  assert.deepEqual(await hub.json('open',id),{id,window:'signalled'});
  assert.deepEqual(calls,[[event.id,{platform:'win32',env:{SystemRoot:hub.options.env.SystemRoot}}]]);
  assert.doesNotMatch(await hub.run('open',id),hidden);
  hub.options.focus=async()=>false;
  const closed=await hub.json('open',id);
  assert.deepEqual(closed,{id,window:'unavailable',checkout:peer.folder,next:'node decision-inbox.mjs open '+id});
  assert.equal((await hub.json('show',id)).untrustedSummary,'Keep the '+secret+' setting?');
  assert.match(await hub.run('show',id),/untrusted/);
  assert.match(await hub.run('show',id),/node execute\.mjs dismiss/);
  assert.equal((await hub.json()).decisions[0].status,'pending');
  assert.equal(peer.a.requests.length,1);
  assert.equal(hub.a.requests.length,0);
  hub.options.focus=deny;
  for(const platform of ['darwin','linux']) {
    hub.options.platform=platform;
    assert.equal((await hub.json('open',id)).next,'node decision-inbox.mjs show '+id);
  }
  assert.match(await hub.run('remove','docs'),/worker is unchanged/);
  await assert.rejects(hub.run('open',id),/no longer available/);
});

test('a disappearing registration during inspection invalidates the selection before opening or disclosing it',async t=>{
  const hub=await make(t),peer=await make(t);
  await peer.hold();
  await hub.run('add','docs',peer.folder);
  const [{id}]=(await hub.json()).decisions;
  const file=join(hub.directory,'decision-sources.json');
  const data=await readFile(file);
  const now=hub.options.now;
  const {unlinkSync}=await import('node:fs');
  for(const action of ['open','show']){
    // Locate the last alert inspection without relying on the number of
    // reads required by the current implementation.
    let count=0;
    hub.options.now=()=>{count++;return now();};
    hub.options.focus=async()=>true;
    await hub.run(action,id);
    hub.options.focus=deny;
    assert.ok(count>1);
    for(const point of [1,count]){
      let removed=false,reads=0;
      hub.options.now=()=>{
        if(++reads===point){unlinkSync(file);removed=true;}
        return now();
      };
      await assert.rejects(hub.run(action,id),/no longer available/);
      assert.equal(removed,true);
      await writeFile(file,data);
    }
  }
  hub.options.now=now;
  await unlink(join(peer.directory,'mailbox-worker.json'));
  const text=await hub.run();
  assert.doesNotMatch(text,hidden);
  assert.match(text,/Could not check +docs/);
  assert.doesNotMatch(text,/No active clarification or receipt alerts/);
});

test('untrusted text cannot insert terminal lines, while JSON preserves the original question',async t=>{
  const f=await make(t);
  const question='Keep this?\u2028Fake status\u009b31m\u200b\nNext line';
  await f.hold(question);
  const [{id}]=(await f.json()).decisions;
  const raw=await f.run('show',id,'--json');
  assert.doesNotMatch(raw,/[\u2028\u009b\u200b\n]/);
  assert.equal(JSON.parse(raw).untrustedSummary,question);
  const output=await f.run('show',id);
  assert.doesNotMatch(output,/[\u2028\u009b\u200b]|\nNext line/);
  assert.match(output,/\\u2028Fake status/);
});
