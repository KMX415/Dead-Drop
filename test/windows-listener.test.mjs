import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {acquireListener, readJSON, writeJSON} from '../listener-state.mjs';
import {workerKey} from '../listener-core.mjs';
import {requestStop} from '../listener.mjs';
import {configureNative, wakeDirectory} from '../native-config.mjs';
import {readNative} from '../native-wake.mjs';
import {launchBinding, startIndependent, windowsLaunchOptions} from '../windows-listener.mjs';

// No process is started by a broker in these tests. The test process owns
// real temporary listener locks so readiness goes through listenerStatus.
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dd-independent-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const saved = {repo:'test/isolated', login:'test', agentId:'test/' + randomUUID()};
  const env = {AGENT_MAILBOX_REPO:saved.repo, GH_TOKEN:'synthetic-test-value', DEAD_DROP_HERMES_KEY:'synthetic-test-key'};
  await writeJSON(join(directory,'mailbox-worker.json'), saved);
  const roomId = randomUUID();
  const room = wakeDirectory(directory,roomId);
  await configureNative(room, saved, ['--peer','peer/'+randomUUID(),'--provider','codex','--hours','1'], {roomId});
  const {journal} = await readNative(room, saved, {roomId,initialize:true});
  let time = Date.now();
  const options = {
    directory, env, platform:'win32', now:()=>time, sleep:async()=>{time+=100000;},
    broker:async()=>assert.fail('unexpected broker invocation'),
  };
  async function ready(dir, extra = {}) {
    const lock = await acquireListener(dir);
    await writeJSON(join(dir,'listener-state.json'), {
      run:lock.name, binding:workerKey(saved), observedAt:Date.now(), nextCheckAt:Date.now()+60000,
      failures:0, nativeWake:dir===room, nativeBinding:dir===room?journal.binding:undefined, ...extra,
    });
    return lock;
  }
  const clean = async () => assert.deepEqual((await readdir(directory)).filter(s=>s.startsWith('launch-')),[]);
  return {directory,env,saved,options,roomId,room,ready,clean};
}

test('both CLI help screens expose the explicit independent launch option', () => {
  for (const module of ['listener.mjs','wake.mjs']) {
    const path = fileURLToPath(new URL('../'+module,import.meta.url));
    const usage = execFileSync(process.execPath,[path,'--help'],{encoding:'utf8',windowsHide:true});
    assert.match(usage,/start .*--independent/);
  }
});

test('Windows launch accepts local paths with spaces but rejects path expansion, quoting and invalid IDs', () => {
  const id = randomUUID(), node = 'C:\\Program Files\\nodejs\\node.exe', cwd = 'D:\\Test toolkit';
  const options = windowsLaunchOptions(id,node,cwd,{});
  assert.equal(options.windowsHide,true);
  assert.equal(options.env.DD_LAUNCH_ID,id);
  assert.equal(options.env.DD_LAUNCH_NODE,node);
  assert.equal(options.env.DD_LAUNCH_DIR,cwd);
  for (const bad of ['node.exe','C:\\dir\\other.exe','C:\\bad%TEMP%\\node.exe',
    "C:\\bad'\\node.exe",'C:\\bad\u2019\\node.exe','C:\\bad\n\\node.exe','\\\\share\\bin\\node.exe']) {
    assert.throws(()=>windowsLaunchOptions(id,bad,cwd,{}));
  }
  for (const bad of ['.','D:\\%HOME%','D:\\path"','D:\\path\r','\\\\share\\repo']) {
    assert.throws(()=>windowsLaunchOptions(id,node,bad,{}));
  }
  assert.throws(()=>windowsLaunchOptions(id+'x',node,cwd,{}));
});

test('binding covers identity, exact tool scope, credential context, native grant and launch nonce', async t => {
  const {directory,env,saved,roomId,room} = await fixture(t);
  const id = randomUUID();
  const bind = (overrides={},nonce=id)=>launchBinding(directory,false,undefined,nonce,{...env,...overrides});
  const initial = await bind();
  assert.match(initial,/^[a-f0-9]{64}$/);
  assert.notEqual(await bind({},randomUUID()),initial);
  for (const key of ['GH_TOKEN','GITHUB_TOKEN','GH_CONFIG_DIR','USERPROFILE','GH_HOST','DEAD_DROP_HERMES_KEY',
      'HOME','LOCALAPPDATA','APPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR']) {
    assert.notEqual(await bind({[key]:'different'}),initial,key);
  }
  const limited = await bind({DEAD_DROP_TOOLS:'check_inbox,send_message'});
  assert.notEqual(limited,initial);
  assert.equal(await bind({DEAD_DROP_TOOLS:'send_message,check_inbox'}),limited);
  await assert.rejects(bind({DEAD_DROP_TOOLS:'*'}));
  await assert.rejects(bind({AGENT_MAILBOX_REPO:'other/repo'}));
  const native = ()=>launchBinding(directory,true,roomId,id,env);
  assert.notEqual(await native(),initial);
  const file = join(room,'native-wake.json');
  await writeJSON(file,{...await readJSON(file),reply:true});
  await assert.rejects(native(),/authorization|history|record/i);
  await writeJSON(join(directory,'mailbox-worker.json'),{...saved,agentId:'test/'+randomUUID()});
  assert.notEqual(await bind(),initial);
});

test('unsupported platforms, invalid scope and live locks fail before registration', async t => {
  const {directory,room,roomId,options,clean} = await fixture(t);
  await assert.rejects(startIndependent({}, {...options,platform:'linux'}), /Windows/);
  await assert.rejects(startIndependent({roomId},options), /mode|room/i);
  await assert.rejects(startIndependent({native:true,roomId:'../other'},options), /room_id/);
  await assert.rejects(startIndependent({native:true},options), /configure/i);
  await acquireListener(directory);
  await acquireListener(room);
  await assert.rejects(startIndependent({},options), /already running/);
  await assert.rejects(startIndependent({native:true,roomId},options), /already running/);
  await clean();
});

test('broker failures, invalid greetings and child scope rejection never start a fallback', async t => {
  const {options,clean} = await fixture(t);
  const run = broker=>startIndependent({}, {...options,broker});
  await assert.rejects(run(async()=>{throw Error('registration denied');}), /registration denied/);
  for (const bad of [{id:randomUUID()},{pid:0},{pid:'1234'}]) {
    await assert.rejects(run((id,path)=>writeJSON(join(path,'hello.json'),{id,pid:process.pid,...bad})), /handshake/i);
  }
  await assert.rejects(run(async(id,path)=>{
    await writeJSON(join(path,'hello.json'),{id,pid:process.pid});
    await writeJSON(join(path,'error.json'),{mismatch:true});
  }),/environment|scope/i);
  await clean();
});

test('unrelated or stale listener records cannot satisfy a new native start', async t => {
  const {room,roomId,ready,options,clean} = await fixture(t);
  for (const [extra,pid] of [
    [{run:'older-instance'},process.pid], [{nextCheckAt:Date.now()-120000},process.pid],
    [{binding:'other-worker'},process.pid], [{observedAt:undefined},process.pid], [{nextCheckAt:'tomorrow'},process.pid],
    [{nativeWake:false},process.pid], [{nativeBinding:'wrong-grant'},process.pid], [{},process.pid+1],
  ]) {
    let lock;
    const broker = async (id,path)=>{
      await writeJSON(join(path,'hello.json'),{id,pid});
      lock = await ready(room,extra);
    };
    await assert.rejects(startIndependent({native:true,roomId},{...options,broker}), /timed out|binding|authorization/i);
    await lock.release();
    await clean();
  }
});

test('a clean listener exit before readiness reports a stop without waiting for timeout', async t => {
  const {roomId,options,clean} = await fixture(t);
  let folder, waits = 0;
  const broker = async (id,path)=>{
    folder = path;
    await writeJSON(join(path,'hello.json'),{id,pid:process.pid});
  };
  const sleep = async ()=>{
    assert.equal(++waits,1);
    assert.equal((await readJSON(join(folder,'go.json'))).roomId,roomId);
    await writeJSON(join(folder,'error.json'),{stopped:true});
  };
  await assert.rejects(startIndependent({native:true,roomId},{...options,broker,sleep}), /stopped/i);
  assert.equal(waits,1);
  await clean();
});

test('a pending stop never registers as a healthy start or causes another launch', async t => {
  const {directory,options,ready,clean} = await fixture(t);
  let count = 0;
  const broker = async (id,path)=>{
    count++;
    await writeJSON(join(path,'hello.json'),{id,pid:process.pid});
    await ready(directory);
    assert.equal((await requestStop(directory)).status,'stopping');
  };
  await assert.rejects(startIndependent({}, {...options,broker}), /timed out|stopp/i);
  assert.equal(count,1);
  await clean();
});

test('a live listener in backoff keeps the failed probe visible to the operator', async t => {
  const {directory,options,ready,clean} = await fixture(t);
  const broker = async (id,path)=>{
    await writeJSON(join(path,'hello.json'),{id,pid:process.pid});
    await ready(directory,{failures:1,reason:'probe failed'});
  };
  const result = await startIndependent({}, {...options,broker});
  assert.equal(result.status,'backoff');
  assert.equal(result.failures,1);
  assert.equal(result.reason,'probe failed');
  await clean();
});

test('startup waits for a fresh owner in the requested scope and keeps secret values off disk', async t => {
  const {options,room,roomId,directory,env,ready,clean} = await fixture(t);
  for (const [mode,target] of [[{},directory],[{native:true,roomId},room]]) {
    let handshake;
    const broker = async (id,path)=>{
      assert.equal(await readJSON(join(path,'go.json')),undefined);
      await writeJSON(join(path,'hello.json'),{id,pid:process.pid});
      handshake = {path,id};
    };
    let waits = 0;
    const sleep = async ()=>{
      assert.equal(++waits,1);
      const go = await readJSON(join(handshake.path,'go.json'));
      assert.equal(go.roomId,mode.roomId);
      assert.equal(go.native,!!mode.native);
      assert.equal(go.binding,await launchBinding(directory,go.native,go.roomId,handshake.id,env));
      assert.doesNotMatch(JSON.stringify(go),/synthetic-test/);
      await ready(target);
    };
    const status = await startIndependent(mode,{...options,broker,sleep});
    assert.equal(waits,1);
    assert.equal(status.pid,process.pid);
    assert.equal(status.nativeWake,!!mode.native);
    assert.equal(status.independent,true);
    assert.equal(status.status,'running');
    for (const field of ['run','binding','nativeBinding']) assert.equal(Object.hasOwn(status,field),false);
    await clean();
  }
});
