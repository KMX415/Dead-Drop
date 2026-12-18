import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {manageConsultation} from '../consultation.mjs';
import {manageContacts} from '../contacts.mjs';
import {gatewayFingerprint} from '../hermes-gateway.mjs';
import {acquireListener} from '../listener-state.mjs';
import {validateNativeConfig} from '../native-config.mjs';
import {manageNative} from '../wake.mjs';
import {apply,fixture} from './helpers/connect-fixture.mjs';

const available = async () => 'available';
const options = (f, changes) => ({...f.a.options, availability:available, ...changes});
const args = (f, provider = 'codex') => ['--invite',f.locator,'--provider',provider];
const preview = (f, flags = args(f), changes) => manageConsultation('plan',flags,options(f,changes));
const approve = (f, p, flags = args(f), changes) =>
  manageConsultation('configure',[...flags,'--confirm',p.confirmation],options(f,changes));
const read = (f, name='native-wake.json') => readFile(join(f.a.directory,name),'utf8').then(JSON.parse);
const write = (f, name, record) => writeFile(join(f.a.directory,name),JSON.stringify(record));
const send = f => f.b.box.send({agent_id:f.b.id,to:f.a.id,kind:'question',body:'Existing mail',request_id:randomUUID()});
const altered = (f, change) => ({store:{...f.a.options.store,read:async () => {
  const state = f.snapshot();
  change(state);
  return {state};
}}});

async function pair(t) {
  const f = await fixture(t,2,'bob');
  await f.accept();
  for (const [worker, index, status] of [[f.a,0,'needs_question'],[f.b,1,'waiting_for_answer'],
    [f.a,0,'waiting_for_receipts'],[f.b,1,'waiting_for_receipts']]) {
    const views = await f.check(status);
    await apply(worker,views[index].actions[0]);
  }
  f.advance();
  return f;
}

test('wake routes plan and invitation configure through strict options without echoing inputs', () => {
  const cli = fileURLToPath(new URL('../wake.mjs',import.meta.url));
  const common = ['--invite','private-value','--provider','codex'];
  for (const flags of [['plan',...common],['configure','--invite=private-value','--peer','manual','--hours','1'],
    ['configure',...common,'--room','room'],['configure',...common,'--confirm','private-value']]) {
    const r = spawnSync(process.execPath,[cli,...flags],{encoding:'utf8'});
    assert.equal(r.status,1);
    assert.match(r.stderr,/invitation locator|wake.mjs plan/);
    assert.doesNotMatch(r.stdout+r.stderr,/private-value/);
  }
});

test('the shortcut cannot widen the scope, spoof the peer, or fall back to manual configuration', async t => {
  const f = await pair(t);
  const before = await f.localFiles();
  for (const extra of [['--peer',f.b.id],['--hours','2'],['--preset','active'],['--max-turns','2'],
    ['--kinds','handoff'],['--room','other'],['--history-pairs','1'],['--reply','--reply'],
    ['--invite',f.locator],['--provider','claude'],['--independent'],['--confirm','ignored']]) {
    await assert.rejects(preview(f,[...args(f),...extra]), /wake.mjs plan/);
  }
  await assert.rejects(manageConsultation('configure',args(f),options(f)),/wake.mjs plan/);
  assert.deepEqual(await f.localFiles(),before);
});

test('requires acceptance, both receipts and the exact exchange before creating a plan', async t => {
  const f = await fixture(t,1,'alice');
  await assert.rejects(preview(f),/exchange/);
  await f.accept();
  await assert.rejects(preview(f),/exchange/);
  const g = await pair(t);
  for (const change of [s=>s.messages[1].acknowledgedBy=[],s=>s.messages[2].acknowledgedBy=[],
    s=>s.messages[2].replyTo=randomUUID(),s=>delete s.agents[g.b.id],s=>s.invitations[0].scope='Different',
    s=>s.version=3,s=>s.messages[0].sequence=9]) {
    await assert.rejects(preview(g,args(g),altered(g,change)));
  }
  await assert.rejects(preview(g,args(g),{now:()=>g.snapshot().invitations[0].expiresAt}),/expired/);
});

test('conflicting local send and acknowledgement evidence each block even a fully acknowledged pair', async t => {
  for (const name of ['sent','acknowledge_message']) {
    const f = await pair(t);
    const p = await preview(f);
    const file = 'verification-'+f.snapshot().invitations[0].id+'-'+name+'.json';
    await write(f,file,name==='sent'?{agentId:f.a.id,messageId:randomUUID()}:
      {agent_id:f.b.id,message_id:f.messages()[2].id});
    await assert.rejects(preview(f),/local verification/);
    await assert.rejects(approve(f,p),/local verification/);
  }
});

test('configuration requires a matching recent preview, immutable proof and current local worker', async t => {
  const f = await pair(t);
  const before = await f.localFiles(), p = await preview(f);
  assert.equal(Date.parse(p.confirmBy),f.a.options.now()+300000);
  assert.doesNotMatch(JSON.stringify(p),/Unrelated private|connection check|dd1\./);
  for (const flags of [args(f,'claude'),[...args(f),'--reply']]) {
    await assert.rejects(approve(f,p,flags),/plan changed/);
  }
  for (const time of [Date.parse(p.confirmBy),f.a.options.now()-1]) {
    await assert.rejects(approve(f,p,args(f),{now:()=>time}),/expired/);
  }
  await assert.rejects(approve(f,p,args(f),{...f.b.options,availability:available}),/plan changed/);
  for (const change of [s=>s.version=1,s=>s.messages[2].id=randomUUID(),s=>s.messages[2].body='A new answer']) {
    await assert.rejects(approve(f,p,args(f),altered(f,change)),/plan changed/);
  }
  assert.deepEqual(await f.localFiles(),before);
});

test('a lagging or replaced mailbox tip cannot authorize previously queued questions',async t => {
  const f = await pair(t);
  await send(f);
  const p = await preview(f);
  for (const change of [s=>s.messages.pop(),s=>s.messages.at(-1).id=randomUUID()]) {
    await assert.rejects(approve(f,p,args(f),altered(f,change)),/plan changed/);
  }
  let queued;
  const store = {...f.a.options.store,probeRevision:async()=>({revision:'snapshot'}),
    async read(rev) {
      assert.equal(rev,'snapshot');
      assert.ok(queued);
      return f.a.options.store.read();
    }};
  await approve(f,p,args(f),{store,availability:async()=>{queued=await send(f);return 'available';}});
  assert.equal((await read(f)).consultation.afterSequence,queued.sequence);
});

test('a changing revision or expiry during publication leaves no partial authorization',async t => {
  const f = await pair(t), p = await preview(f), files = await f.localFiles();
  for (const outcome of ['change','error','expired']) {
    let calls=0, clock=f.a.options.now();
    const store={...f.a.options.store, async probeRevision() {
      if (++calls===2) {
        if (outcome==='change') return {revision:'new-tip'};
        if (outcome==='error') throw new Error('private-access-info');
        clock=Date.parse(p.confirmBy);
      }
      return {revision:'tip'};
    }};
    await assert.rejects(approve(f,p,args(f),{store,now:()=>clock}),/mailbox changed|verify the mailbox revision|expired/);
    assert.equal(calls,2);
    assert.deepEqual(await f.localFiles(),files);
  }
});

test('account, environment, pending setup and unavailable provider are checked without exposing private data',async t => {
  const f=await pair(t);
  const store={...f.a.options.store,read:async()=>assert.fail('wrong account must never read')};
  for (const verify of [async()=>'bob',async()=>{throw new Error('private login detail');}]) {
    await assert.rejects(preview(f,args(f),{store:{...store,verify}}),/GitHub account and private mailbox/);
  }
  let calls=0;
  store.verify=async()=>{calls++;return 'alice';};
  for (const env of [{DEAD_DROP_TOOLS:''},{DEAD_DROP_TOOLS:'check_inbox'},{AGENT_MAILBOX_REPO:'other/box'}]) {
    await assert.rejects(preview(f,args(f),{store,env}),/restricted|worker/);
  }
  await assert.rejects(preview(f,args(f),{store,availability:async()=>'unavailable'}),/unavailable/);
  await write(f,'invite-pending.json',{pending:true});
  await assert.rejects(preview(f,args(f),{store}),/worker/);
  assert.equal(calls,0);
});

test('Cursor and Hermes require explicit access options; the Hermes key and port bind approval privately',async t => {
  const f=await pair(t);
  await assert.rejects(preview(f,args(f,'cursor')),/acknowledge-cursor-access/);
  await assert.rejects(preview(f,args(f,'hermes')),/acknowledge-hermes-access/);
  const cursor=await preview(f,[...args(f,'cursor'),'--acknowledge-cursor-access']);
  assert.match(cursor.access,/local files/);
  const flags=[...args(f,'hermes'),'--acknowledge-hermes-access','--hermes-port','8765'];
  const env={DEAD_DROP_HERMES_KEY:randomUUID()};
  await assert.rejects(preview(f,flags),/key binding/);
  const p=await preview(f,flags,{env});
  assert.equal(p.hermesPort,8765);
  assert.ok(!JSON.stringify(p).includes(gatewayFingerprint(env)));
  assert.ok(!JSON.stringify(p).includes(env.DEAD_DROP_HERMES_KEY));
  await assert.rejects(approve(f,p,flags,{env:{DEAD_DROP_HERMES_KEY:randomUUID()}}),/plan changed/);
  await assert.rejects(approve(f,p,flags.slice(0,-2),{env}),/plan changed/);
  const result=await approve(f,p,flags,{env});
  const config=await read(f);
  assert.equal(config.hermesKeyHash,gatewayFingerprint(env));
  assert.ok(!JSON.stringify([result,config]).includes(env.DEAD_DROP_HERMES_KEY));
  assert.ok(!JSON.stringify(result).includes(config.hermesKeyHash));
});

test('new, changed, revoked and missing contact directories invalidate pending plans',async t => {
  const f=await pair(t), original=await preview(f);
  const grant=['approve','--peer',f.b.id,'--alias','Tester','--kind','question','--delegate','false',
    '--wake','true','--expires-at',new Date(f.a.options.now()+60000).toISOString()];
  await manageContacts(grant,f.a.options);
  await assert.rejects(approve(f,original),/plan changed/);
  const p=await preview(f);
  assert.equal(Date.parse(p.confirmBy),f.a.options.now()+60000);
  await manageContacts([...grant,'--replace','1'],f.a.options);
  await assert.rejects(approve(f,p),/plan changed/);
  const current=await preview(f);
  await manageContacts(['revoke','--peer',f.b.id],f.a.options);
  await assert.rejects(approve(f,current),/contact/);
  await assert.rejects(preview(f),/contact/);
  const g=await pair(t);
  await write(g,'contacts.required',{version:1});
  await assert.rejects(preview(g),/Missing contact directory/);
});

test('active listener and incomplete records block setup without overwriting local state',async t => {
  const f=await pair(t), p=await preview(f);
  const lock=await acquireListener(f.a.directory);
  try {
    await assert.rejects(preview(f),/running listener/);
    await assert.rejects(approve(f,p),/running listener/);
  } finally { await lock.release(); }
  for (const file of ['native-wake.json','native-wake-state.json']) {
    const g=await pair(t), pending=await preview(g);
    await write(g,file,{prior:true});
    const files=await g.localFiles();
    await assert.rejects(approve(g,pending),/Incomplete wake records/);
    assert.deepEqual(await g.localFiles(),files);
  }
});

test('concurrent confirmations grant one turn once and retirement invalidates unused preview codes',async t => {
  const f=await pair(t), p=await preview(f);
  const results=await Promise.allSettled([approve(f,p),approve(f,p)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const files=await f.localFiles();
  await assert.rejects(approve(f,p),/retire/);
  assert.deepEqual(await f.localFiles(),files);
  const grant=await read(f);
  const saved=await read(f,'mailbox-worker.json');
  for (const change of [{maxTurns:2},{kinds:['handoff']},{consultation:{afterSequence:0,requiresContacts:false}},
    {expiresAt:new Date(f.a.options.now()+3600001).toISOString()}]) {
    assert.throws(()=>validateNativeConfig({...grant,...change},saved),/consultation/);
  }
  await manageNative('retire',[],options(f,{env:{AGENT_MAILBOX_REPO:f.a.options.store.repo}}));
  await assert.rejects(approve(f,p),/plan changed/);
  assert.notEqual((await preview(f)).confirmation,p.confirmation);
});
