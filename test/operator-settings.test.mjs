import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cp,mkdtemp,writeFile,readFile,readdir,rm,symlink,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runSettings} from '../settings.mjs';
import {parseNativeOptions} from '../native-config.mjs';
import {manageNative} from '../wake.mjs';
import {withWorkerLock} from '../worker-state.mjs';
import {fixture,proposal,fixed} from './helpers/execution-fixture.mjs';

const repo='owner/test', login='owner';
const at=Date.parse('2030-02-15T10:00:00Z');
const until='2030-02-15T18:00:00Z';
const create=['policy','--path','src','--path','docs','--kind','review','--kind','testing','--expires-at',until];
const active=['listener','--preset','active'];

async function checkout(t,{connected=true}={}) {
  const directory=await mkdtemp(join(tmpdir(),'operator-'));
  t.after(()=>rm(directory,{force:true,recursive:true}));
  const saved={repo,login,agentId:login+'/'+randomUUID()};
  const save=(file,data)=>writeFile(join(directory,file),JSON.stringify(data));
  const read=async file=>JSON.parse(await readFile(join(directory,file),'utf8'));
  if (connected) {
    await save('config.json',{repo});
    await save('mailbox-worker.json',saved);
  }
  let time=at;
  const options={directory,env:{},now:()=>time};
  const run=(...args)=>runSettings(args,options);
  const json=async(...args)=>JSON.parse(await run(...args,'--json'));
  const plan=(...args)=>json('plan',...args);
  const apply=(confirm,...args)=>json('apply',...args,'--confirm',confirm);
  return {directory,saved,save,read,run,json,plan,apply,options,tick:n=>time+=n};
}

test('first run is offline, preview writes nothing, custom intervals work before connecting',async t=>{
  const f=await checkout(t,{connected:false});
  const args=['listener','--preset','custom','--active-seconds','44','--idle-seconds','120'];
  assert.match(await f.run(),/No mailbox configured/);
  assert.match(await f.run('--details'),/Workflow defaults/);
  assert.match(await f.run('--help'),/--expires-at/);
  const p=await f.plan(...args);
  assert.match(p.confirm,/^[0-9a-f]{64}$/);
  assert.equal(p.applied,false);
  assert.deepEqual(p.before,{preset:'balanced',activeSeconds:15,idleSeconds:300});
  await assert.rejects(f.plan(...create),/Connect/);
  await assert.rejects(f.apply('d'.repeat(64),...args),/confirm/);
  assert.deepEqual(await readdir(f.directory),[]);
  assert.equal((await f.apply(p.confirm,...args)).applied,true);
  assert.deepEqual((await f.json()).listener,{preset:'custom',activeSeconds:44,idleSeconds:120});
  assert.deepEqual(await readdir(f.directory),['listener.json']);
  await assert.rejects(f.apply(p.confirm,...args),/confirm/);
});

test('all preset values drive their own real settings without resetting an existing wake',async t=>{
  const f=await checkout(t);
  const args=['--peer','peer/'+randomUUID(),'--provider','codex','--hours','1'];
  const agents=Object.fromEntries([f.saved.agentId,args[1]].map(id=>[id,{id,owner:id.split('/')[0]}]));
  const store={repo,verify:async()=>login,read:async()=>({state:{agents}})};
  const setup={...f.options,env:{AGENT_MAILBOX_REPO:repo},store};
  await manageNative('configure',[...args,'--preset','custom','--max-turns','7'],setup);
  await assert.rejects(manageNative('configure',[...args,'--preset','active'],setup),/already exists/);
  const journal=await f.read('native-wake-state.json');
  const original=await f.read('native-wake.json');
  const presets=await f.json('presets');
  let fresh=true;
  for (const [name,activeSeconds,idleSeconds,maxActiveTasks,maxTurns] of [
    ['conservative',60,300,1,20],['balanced',15,300,2,20],['active',10,120,4,100],
  ]) {
    assert.deepEqual(presets[name],{activeSeconds,idleSeconds,maxActiveTasks,maxTurns});
    const listener=['listener','--preset',name];
    await f.apply((await f.plan(...listener)).confirm,...listener);
    const policy=[...(fresh?create:['policy']),'--preset',name];
    fresh=false;
    const p=await f.plan(...policy);
    await f.apply(p.confirm,...policy);
    const actual=await f.json();
    assert.deepEqual(actual.listener,{preset:name,activeSeconds,idleSeconds});
    assert.equal(actual.policy.max_active_tasks,maxActiveTasks);
    assert.equal(actual.policy.expires_at,until);
    assert.equal(actual.nativeWake.maxTurns,7);
    assert.equal(actual.hosts.inbox.remaining,7);
    const config=parseNativeOptions(f.saved,[...args,'--preset',name],at);
    assert.equal(config.maxTurns,maxTurns);
    assert.equal(config.reply,false);
    assert.deepEqual(config.kinds,['question']);
  }
  assert.deepEqual(await f.read('native-wake.json'),original);
  assert.deepEqual(await f.read('native-wake-state.json'),journal);
  assert.equal(parseNativeOptions(f.saved,[...args,'--preset','custom','--max-turns','37'],at).maxTurns,37);
  for (const extra of [['--preset','wrong'],['--preset','active','--max-turns','1'],['--preset','custom'],['--preset','active','--preset','balanced']]) {
    assert.throws(()=>parseNativeOptions(f.saved,[...args,...extra],at));
  }
  assert.match(await f.run(),/7\/7 turns left/);
  assert.match(await f.run(),/4 active tasks max/);
});

test('approval binds checkout, exact worker, raw evidence, old policy and proposed limits',async t=>{
  const f=await checkout(t), g=await checkout(t);
  const review=await f.plan(...create);
  await g.save('mailbox-worker.json',f.saved);
  await assert.rejects(g.apply(review.confirm,...create),/confirm/);
  await f.save('mailbox-worker.json',{...f.saved,agentId:login+'/'+randomUUID()});
  await assert.rejects(f.apply(review.confirm,...create),/confirm/);
  await f.save('mailbox-worker.json',f.saved);
  await assert.rejects(f.apply(review.confirm,...create,'--allow-unassigned','true'),/confirm/);
  await f.apply(review.confirm,...create);
  const policy=await f.read('autonomy.json');
  policy.task_time_extensions=[{task_id:'private-id',started_at:at-1000,until,authorization_evidence:'kept private'}];
  await f.save('autonomy.json',policy);
  const args=['policy','--max-handoffs','4'];
  const p=await f.plan(...args);
  assert.doesNotMatch(JSON.stringify(p),/private-id|kept private|agentId|authorization_evidence/);
  policy.task_time_extensions[0].authorization_evidence='updated';
  await f.save('autonomy.json',policy);
  await assert.rejects(f.apply(p.confirm,...args),/confirm/);
  assert.deepEqual(await f.read('autonomy.json'),policy);
  const next=await f.plan(...args);
  await f.apply(next.confirm,...args);
  assert.deepEqual(await f.read('autonomy.json'),{...policy,max_handoffs:4});
  f.tick(9*3600000);
  await assert.rejects(f.plan('policy','--preset','active'),/expires-at/);
  assert.match(await f.run(),/expired/);
});

test('restricted sessions, worker mismatch, duplicate or mixed options and stale plans cannot write',async t=>{
  const f=await checkout(t);
  const p=await f.plan(...active);
  for(const args of [
    ['--bogus'],['team','--confirm',p.confirm],['plan',...active,'--preset','balanced'],
    ['plan',...active,'--active-seconds','10'],['plan',...active,'--kind','review'],
    ['plan','listener','--preset','custom'],['plan','listener','--active-seconds','5','--idle-seconds','120'],
    ['plan','listener','--active-seconds','10','--idle-seconds','9'],['plan','listener','--preset','constructor'],
    ['plan','listener','--active-seconds','12.5','--idle-seconds','60'],['plan',...create,'--confirm',p.confirm],
    ['apply',...active],['apply',...active,'--confirm','short'],['plan','policy','--path','src'],
    ['plan',...create,'--max-active-tasks','4','--max-active-tasks','6'],
    ['apply','--details'],['plan','listener','--json','--json'],['presets','--aliases'],
  ]) await assert.rejects(f.run(...args));
  f.options.env.DEAD_DROP_TOOLS='check_inbox';
  await assert.rejects(f.apply(p.confirm,...active),/Restricted/);
  await assert.rejects(f.plan(...create),/Restricted/);
  delete f.options.env.DEAD_DROP_TOOLS;
  f.options.env.AGENT_MAILBOX_REPO='some/other';
  await assert.rejects(f.apply(p.confirm,...active),/mailbox/);
  delete f.options.env.AGENT_MAILBOX_REPO;
  await withWorkerLock(f.directory,()=>assert.rejects(f.apply(p.confirm,...active),/in progress/));
  assert.deepEqual((await readdir(f.directory)).sort(),['config.json','mailbox-worker.json']);
  await f.save('listener.json',{preset:'balanced',idleSeconds:60});
  await assert.rejects(f.apply(p.confirm,...active),/confirm/);
  assert.deepEqual(await f.read('listener.json'),{preset:'balanced',idleSeconds:60});
});

test('only one of two competing policy edits wins and no lock or temp file is left',async t=>{
  const f=await checkout(t);
  const first=[...create,'--preset','conservative'], second=[...create,'--preset','active'];
  const plans=await Promise.all([f.plan(...first),f.plan(...second)]);
  const results=await Promise.allSettled([f.apply(plans[0].confirm,...first),f.apply(plans[1].confirm,...second)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const chosen=results.find(r=>r.status==='fulfilled').value;
  assert.equal((await f.read('autonomy.json')).max_active_tasks,chosen.after.max_active_tasks);
  assert.deepEqual((await readdir(f.directory)).sort(),['autonomy.json','config.json','mailbox-worker.json']);
});

test('a redirected runtime cannot be used to apply settings',async t=>{
  const f=await checkout(t);
  const p=await f.plan(...active);
  const link=join(f.directory,'redirect'),target=join(f.directory,'temporary');
  await mkdir(target);
  await symlink(target,link,process.platform==='win32'?'junction':'dir');
  await assert.rejects(runSettings(['apply',...active,'--confirm',p.confirm],{...f.options,directory:link}),/local directory/);
  assert.deepEqual(await readdir(target),[]);
});

test('status hides a previous worker and rejects malformed progress before printing or acting',async t=>{
  const {a,record,store}=await fixture(t);
  const job=await record(a);
  const state=join(a.directory,'execution',job.id+'.json');
  const run=async()=>JSON.parse(await runSettings(['--json'],a.options));
  const other=await checkout(t);
  await cp(join(a.directory,'execution'),join(other.directory,'execution'),{recursive:true});
  assert.deepEqual((await other.json()).execution,{status:'different_scope'});
  const revision=store.revision;
  for (const changed of [{reason:'private_note'},{status:'untrusted'},{reason:{}},{turns:-1},{round:99}]) {
    await writeFile(state,JSON.stringify({...job,...changed}));
    assert.deepEqual((await run()).execution,{status:'invalid_state'});
    await assert.rejects(a.step(),/Invalid execution progress/);
  }
  assert.equal(store.revision,revision);
});

test('status and team views reflect review progress without disclosing private file contents',async t=>{
  const f=await fixture(t,{crossOwner:true});
  const {a}=f;
  a.answers.push(proposal(fixed));
  await a.step();
  await a.step();
  const run=(...args)=>runSettings(args,a.options);
  const summary=JSON.parse(await run('--json'));
  assert.equal(summary.execution.remainingTurns,2);
  assert.equal(summary.execution.remainingRounds,1);
  assert.match(await run(),/2\/3 turns left.*round 1 of 2/);
  const team=JSON.parse(await run('team','--room',a.config.roomId,'--json'));
  assert.equal(team.peers.length,1);
  assert.equal(team.peers[0].alias,undefined);
  assert.equal(team.capacity.remaining,1);
  const labeled=await run('team','--room',a.config.roomId,'--aliases');
  assert.match(labeled,/Partner/);
  assert.doesNotMatch(JSON.stringify([summary,team,labeled]),/Updated the example|count":2|agentId|private-evidence/);
});
