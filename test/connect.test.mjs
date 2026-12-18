import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdir, mkdtemp, writeFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConnect,formatConnection} from '../connect.mjs';
import {toolkitSourceHash} from '../activation.mjs';

const repo = 'team/private';
const locator = ['dd1',Buffer.from(repo).toString('base64url'),randomUUID(),'a'.repeat(64)].join('.');
const args = ['--invite',locator,'--json'];
const worker = {repo,login:'sender',agentId:'sender/'+randomUUID()};

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(),'dd-status-'));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const directory=join(parent,'runtime');
  const store={repo,verify:async()=>{throw new Error('Unexpected GitHub access');}};
  const availability=async name=>['codex','hermes'].includes(name)?'available':'unavailable';
  const run = (argv=[],env={})=>runConnect(argv,{env,store,directory,availability});
  const save = async (file,data)=>{
    await mkdir(directory,{recursive:true});
    await writeFile(join(directory,file),JSON.stringify(data));
  };
  return {run,save,parent,store};
}

test('the CLI returns safe exit codes and never echoes invalid arguments',()=>{
  const entry=fileURLToPath(new URL('../connect.mjs',import.meta.url));
  const cli=(args,extra={})=>spawnSync(process.execPath,[entry,...args],{
    encoding:'utf8', windowsHide:true, timeout:30000,
    env:{SystemRoot:process.env.SystemRoot,PATH:'',...extra},
  });
  const help=cli(['--help']);
  assert.equal(help.status,0);
  assert.match(help.stdout,/--invite LOCATOR/);
  const restricted=cli(['--json'],{DEAD_DROP_TOOLS:'send_message'});
  assert.equal(restricted.status,1);
  assert.match(restricted.stderr,/restrictions/);
  const invalid=cli(['--invite','PRIVATE-INPUT','--json']);
  assert.equal(invalid.status,1);
  assert.equal(JSON.parse(invalid.stdout).reason,'invalid_locator');
  assert.doesNotMatch(invalid.stdout+invalid.stderr,/PRIVATE-INPUT/);
});

test('local preflight uses no mailbox or writes, describes providers and suggests independent settings',async t=>{
  const {run,parent,store}=await fixture(t);
  let calls=0;
  store.verify=async()=>{calls++;};
  for (const mode of ['solo','pair','team']) {
    const r=await run(['--mode',mode]);
    assert.equal(r.status,'local_only');
    assert.equal(r.worker,'new');
    assert.equal(r.suggestion.mode,mode);
    assert.deepEqual(await run([mode]),r);
    assert.equal(r.suggestion.preset,mode==='team'?'conservative':'balanced');
    assert.deepEqual(r.providers,{codex:'cli_found',cursor:'unavailable',claude:'unavailable',hermes:'key_present'});
    assert.match(formatConnection(r),/Read-only/);
    assert.deepEqual(r.actions,[]);
  }
  assert.equal(calls,0);
  assert.deepEqual(await readdir(parent),[]);
});

test('restricted sessions, invalid options and locators fail before contacting a mailbox',async t=>{
  const {run,store}=await fixture(t);
  let calls=0;
  store.verify=async()=>{calls++;};
  await assert.rejects(run(args,{DEAD_DROP_TOOLS:''}),/restricted/);
  for (const flags of [[locator],['solo','team'],['--join'],['--mode','__proto__'],['--json','--json'],['--mode','pair','--mode','team'],['--invite']]) {
    await assert.rejects(run(flags),/node connect/);
  }
  assert.equal((await run(['--invite='])).reason,'invalid_locator');
  assert.equal((await run(['--invite','not-a-dd1-code'])).reason,'invalid_locator');
  assert.equal(calls,0);
});

test('pending acceptance, conflicting overrides and invalid worker records require local recovery first',async t=>{
  const {run,save,store}=await fixture(t);
  let calls=0;
  store.verify=async()=>{calls++;};
  assert.equal((await run(args,{AGENT_MAILBOX_REPO:'wrong/box'})).reason,'different_mailbox');
  await save('config.json',{repo:'wrong/box'});
  assert.equal((await run(args)).reason,'different_mailbox');
  await save('config.json',{repo});
  await save('invite-pending.json',{locator});
  const pending=await run(args);
  assert.equal(pending.reason,'pending_acceptance');
  assert.deepEqual(pending.actions,[]);
  await save('mailbox-worker.json',{...worker,agentId:'invalid'});
  assert.equal((await run(args)).reason,'local_record');
  assert.equal(calls,0);
});

test('private access, authentication and throttling failures return safe, useful next steps',async t=>{
  const {store,run}=await fixture(t);
  for(const [data,hint] of [
    [{code:'RELAY_PRIVATE_REQUIRED'},/private/i],[{code:'RELAY_WRITE_REQUIRED'},/write access/i],
    [{code:'ENOENT'},/install/i],[{status:401},/auth status/i],[{status:404},/invitation/i],
    [{status:403,retryAfterMs:8000},/rate limit/i],[{},/doctor/],
  ]) {
    store.verify=async()=>{throw Object.assign(new Error('raw-private-response'),data);};
    const r=await run(args);
    assert.equal(r.status,'blocked');
    assert.match(r.next,hint);
    assert.doesNotMatch(JSON.stringify(r),/raw-private-response|dd1\./);
    assert.deepEqual(r.actions,[]);
  }
});

test('a saved worker under the wrong login blocks reads, incompatible storage blocks drafts',async t=>{
  const {run,store,save}=await fixture(t);
  await save('mailbox-worker.json',worker);
  let reads=0;
  store.read=async()=>{reads++;return {state:{version:3,messages:[]}};};
  store.verify=async()=>'different';
  assert.equal((await run(args)).reason,'wrong_account');
  assert.equal(reads,0);
  store.verify=async()=>worker.login;
  assert.equal((await run(args)).reason,'unsupported_storage');
  store.read=async()=>{throw new Error('private response');};
  const result=await run(args);
  assert.equal(result.reason,'mailbox_read');
  assert.doesNotMatch(JSON.stringify(result),/private response/);
});

test('a local activation receipt can flag toolkit drift without claiming a live scheduler',async t=>{
  const {save,run,parent}=await fixture(t);
  await save('mailbox-worker.json',worker);
  const receipt={scope:{...worker,relayRoot:parent},version:1,selfReported:true,toolkitHash:await toolkitSourceHash()};
  assert.equal((await run()).activation,'no_receipt');
  await save('activation.json',receipt);
  assert.equal((await run()).activation,'source_matches');
  await save('activation.json',{...receipt,toolkitHash:'0'.repeat(64)});
  const stale=await run();
  assert.equal(stale.activation,'source_changed');
  assert.match(formatConnection(stale),/ACTIVATION-NEXT-ACTIONS/);
  await save('activation.json',{...receipt,scope:{...receipt.scope,agentId:'other'}});
  assert.equal((await run()).activation,'inspect_receipt');
});
