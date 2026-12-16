import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectHosts, formatHosts } from '../host-status.mjs';
import { inspectNative } from '../wake.mjs';
import { inspectSettings } from '../settings.mjs';
import { workerKey } from '../listener-core.mjs';
import { acquireListener, writeJSON } from '../listener-state.mjs';
import { configureNative, wakeDirectory } from '../native-config.mjs';
import { readNative } from '../native-wake.mjs';

const privateText = 'private-never-share';
const saved = {repo:'team/private-never-share', login:'local', agentId:'local/' + randomUUID()};
const peer = 'peer/' + randomUUID();
const available = async () => 'available';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'dd-hosts-'));
  const directory = join(root,'runtime');
  t.after(() => rm(root,{recursive:true,force:true}));
  const now = Date.now();
  const env = {};
  const inspect = (availability = available, at = now) => inspectHosts(directory, env, at, availability);
  const setup = async () => {
    await mkdir(directory);
    await writeJSON(join(directory,'config.json'), {repo:saved.repo});
    await writeJSON(join(directory,'mailbox-worker.json'), saved);
  };
  async function configure(roomId, provider = 'codex') {
    const dir = wakeDirectory(directory,roomId);
    await configureNative(dir,saved,['--provider',provider,'--peer',peer,'--reply','--max-turns','3','--hours','1',
      ...(provider === 'hermes' ? ['--acknowledge-hermes-access'] : [])], {now:now-1000,roomId,env});
    const {journal,file} = await readNative(dir,saved,{initialize:true,roomId});
    async function observe() {
      const lock = await acquireListener(dir);
      const data = {run:lock.name,binding:workerKey(saved),nativeBinding:journal.binding,observedAt:now,
        nextCheckAt:now+60000,messagesOnly:false,failures:0,nativeWake:true};
      const state = patch => writeJSON(join(dir,'listener-state.json'),{...data,...patch});
      await state({});
      return {state, lock};
    }
    const turns = (...statuses) => writeJSON(file,{...journal,turns:statuses.map((status,i)=>({
      key:String(i).repeat(64), channel:'d'.repeat(64), kind:'question', id:privateText, at:now, status,
      text:privateText, error:privateText, answerId:randomUUID(),
    }))});
    return {observe,turns,file};
  }
  return {directory,root,env,setup,configure,inspect,now};
}

test('host status and settings share the same offline report without creating runtime state', async t => {
  const f = await fixture(t);
  const status = await inspectHosts(f.directory,{},f.now);
  const settings = await inspectSettings(pathToFileURL(f.directory+sep),{},f.now);
  assert.deepEqual(settings.hosts,status);
  assert.equal(status.inbox.condition,'setup_required');
  assert.equal(status.schedule.status,'missing');
  assert.deepEqual(status.providers.map(p=>p.provider),['codex','claude','cursor','hermes','generic']);
  assert.equal(status.providers.at(-1).native,null);
  assert.deepEqual(await readdir(f.root),[]);
});

test('a Hermes key in the environment is separate from a matching authorization and an active gateway', async t => {
  const f = await fixture(t);
  await f.setup();
  f.env.DEAD_DROP_HERMES_KEY = privateText.repeat(3);
  const configured = await f.configure(undefined,'hermes');
  const inspect = () => inspectHosts(f.directory, f.env, f.now);
  const idle = await inspect();
  assert.equal(idle.inbox.mode,'manual');
  assert.equal(idle.inbox.completed,0);
  assert.doesNotMatch(JSON.stringify(idle)+formatHosts(idle),/private-never-share|[a-f0-9]{64}/);
  const {lock} = await configured.observe();
  assert.equal((await inspect()).inbox.mode,'native');
  f.env.DEAD_DROP_HERMES_KEY = randomUUID();
  const mismatch = await inspect();
  assert.equal(mismatch.providers.find(p=>p.provider==='hermes').availability,'available');
  assert.equal(mismatch.inbox.condition,'missing_key');
  delete f.env.DEAD_DROP_HERMES_KEY;
  assert.equal((await inspect()).inbox.condition,'missing_key');
  await lock.release();
});

test('a failed preparation remains visible after shutdown only for its original authorization', async t => {
  const f = await fixture(t);
  await f.setup();
  const {state,lock} = await (await f.configure()).observe();
  await state({reason:privateText});
  await lock.release();
  const report = await f.inspect();
  assert.equal(report.inbox.condition,'needs_attention');
  assert.equal(report.inbox.used,0);
  assert.doesNotMatch(JSON.stringify(report),/private-never-share/);
  await state({reason:privateText,nativeBinding:'retired'});
  assert.equal((await f.inspect()).inbox.mode,'manual');
});

test('native monitoring requires a current matching listener with the right tools and local prerequisites', async t => {
  const f = await fixture(t);
  await f.setup();
  const configured = await f.configure();
  assert.equal((await f.inspect()).inbox.mode,'manual');
  const {state,lock} = await configured.observe();
  const report = (await f.inspect()).inbox;
  assert.equal(report.mode,'native');
  const wakeStatus = () => inspectNative(f.directory,{AGENT_MAILBOX_REPO:saved.repo});
  assert.equal((await wakeStatus()).monitoring,true);
  assert.equal(report.completed,0);
  assert.equal(report.delivered,0);
  assert.equal(report.remaining,3);
  for (const [patch,condition] of [
    [{binding:'x'},'different_scope'], [{nativeBinding:'x'},'different_scope'],
    [{messagesOnly:true},'different_scope'], [{run:'another'},'starting'],
    [{observedAt:f.now+60000},'stale'], [{nextCheckAt:f.now-70000},'stale'],
    [{reason:privateText},'needs_attention'], [{failures:1},'backoff'],
  ]) {
    await state(patch);
    const inbox = (await f.inspect()).inbox;
    assert.equal(inbox.mode,'paused');
    assert.equal(inbox.condition,condition);
    assert.equal((await wakeStatus()).monitoring,false);
    assert.doesNotMatch(JSON.stringify(inbox),/private-never-share/);
  }
  await state({nativeWake:false});
  assert.equal((await f.inspect()).inbox.mode,'signal_only');
  await state({});
  assert.equal((await f.inspect(async ()=>'unavailable')).inbox.condition,'unavailable');
  f.env.DEAD_DROP_TOOLS = 'check_inbox';
  assert.equal((await f.inspect()).inbox.condition,'restricted');
  delete f.env.DEAD_DROP_TOOLS;
  await writeJSON(join(f.directory,lock.name+'.stop'),true);
  assert.equal((await f.inspect()).inbox.condition,'stopping');
  await lock.release();
});

test('a resolved turn is historical evidence only, and local notes and holds do not count as deliveries', async t => {
  const f = await fixture(t);
  await f.setup();
  const {turns,observe} = await f.configure();
  const {lock} = await observe();
  await turns('sent','note','held');
  const report = await f.inspect();
  assert.equal(report.inbox.condition,'exhausted');
  assert.equal(report.inbox.remaining,0);
  assert.equal(report.inbox.completed,3);
  assert.equal(report.inbox.delivered,1);
  assert.doesNotMatch(JSON.stringify(report)+formatHosts(report),/private-never-share|peer\/|local\//);
  await turns('running');
  assert.equal((await f.inspect()).inbox.condition,'in_flight');
  await lock.release();
  assert.equal((await f.inspect()).inbox.condition,'reconcile_attempt');
  await turns('pending');
  assert.equal((await f.inspect()).inbox.condition,'pending_delivery');
  await turns('skipped');
  assert.equal((await f.inspect()).inbox.remaining,2);
  assert.equal((await f.inspect(available,f.now+3600000)).inbox.condition,'expired');
});

test('room reports stay independent when a sibling grant is corrupted, missing or unrelated', async t => {
  const f = await fixture(t);
  await f.setup();
  const [a,b] = [randomUUID(),randomUUID()];
  const one = await f.configure(a);
  const two = await f.configure(b,'claude');
  await mkdir(join(f.directory,'room-wakes',privateText));
  const {lock} = await one.observe();
  for (const content of [null,privateText]) {
    if (content === null) await rm(two.file);
    else await writeFile(two.file,content);
    const report = await f.inspect();
    assert.equal(report.inbox.mode,'manual');
    assert.equal(report.rooms.find(r=>r.roomId===a).mode,'native');
    assert.equal(report.rooms.find(r=>r.roomId===b).condition,'invalid_state');
    assert.doesNotMatch(JSON.stringify(report)+formatHosts(report),/private-never-share/);
  }
  await lock.release();
});

test('a schedule receipt never promotes a client to live or leaks schedule IDs and evidence', async t => {
  const f = await fixture(t);
  await f.setup();
  const file = join(f.directory,'activation.json');
  const scope = {...saved,relayRoot:f.root,projectRoot:join(f.root,privateText),client:'hermes'};
  const receipt = {scope,version:1,selfReported:true,scheduleId:privateText,evidence:privateText,
    observedAt:new Date(f.now).toISOString(),promptHash:'a'.repeat(64),toolsHash:'b'.repeat(64),toolkitHash:'c'.repeat(64)};
  await writeJSON(file,receipt);
  const report = await f.inspect();
  assert.equal(report.schedule.status,'self_reported');
  assert.equal(report.schedule.client,'hermes');
  assert.equal(report.inbox.mode,'manual');
  assert.doesNotMatch(JSON.stringify(report)+formatHosts(report),/private-never-share/);
  await writeJSON(file,{...receipt,scope:{...scope,agentId:'other'}});
  assert.equal((await f.inspect()).schedule.status,'different_scope');
  await writeJSON(file,{...receipt,observedAt:new Date(f.now+1000).toISOString()});
  assert.equal((await f.inspect()).schedule.status,'invalid');
});
