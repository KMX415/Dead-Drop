import test from 'node:test';
import assert from 'node:assert/strict';
import cp, {spawnSync} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readdir, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gatewayFingerprint} from '../hermes-gateway.mjs';
import {readJSON, writeJSON} from '../listener-state.mjs';
import {configureNative} from '../native-config.mjs';
import {cliPaths, invokeProvider} from '../native-provider.mjs';
import {readNative} from '../native-wake.mjs';
import {startIndependent} from '../windows-listener.mjs';
import {restoreProvider, sealProvider} from '../windows-provider.mjs';

// Exercise real Windows protection with synthetic data. Some sandbox accounts
// lack a loaded user profile. Probe that prerequisite independently of the code
// under test so a broken provider handoff cannot cause its own tests to skip.
function dpapiSkip() {
  if (process.platform !== 'win32') return 'Windows DPAPI only';
  const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Allow for cold PowerShell startup under CI load. The actual listener
  // still uses its normal deadlines and a probe timeout fails the suite.
  const probe = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    try { $null = [Security.Cryptography.ProtectedData]::Protect([byte[]](1,2),$null,'CurrentUser') }
    catch [Security.Cryptography.CryptographicException] { exit 3 }
  `], {windowsHide:true, timeout:45000});
  if (probe.error) throw probe.error;
  if (probe.status === 3) return 'DPAPI unavailable in this user context';
  assert.equal(probe.status, 0, 'Could not check the Windows DPAPI prerequisite');
  return false;
}
const windows = {skip:dpapiSkip()};
const binding = () => randomBytes(32).toString('hex');
const protectionError = /cannot protect or restore/i;

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dd provider '));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

test('missing CLI, unapproved gateway keys and malformed launch data fail closed', async () => {
  const id = randomUUID(), grant = binding();
  const env = {DEAD_DROP_HERMES_KEY:randomUUID()};
  const config = {provider:'hermes', hermesKeyHash:gatewayFingerprint(env)};
  await assert.rejects(sealProvider({provider:'codex'}, {PATH:''}, id, grant), {code:'PROVIDER_UNAVAILABLE'});
  for (const wrong of [{}, {DEAD_DROP_HERMES_KEY:randomUUID()}]) {
    await assert.rejects(sealProvider(config, wrong, id, grant), /approved local gateway/);
  }
  for (const invalid of [undefined, '', 'bad data', 'A'.repeat(16385)]) {
    await assert.rejects(restoreProvider(invalid, {}, id, grant), protectionError);
  }
  if (process.platform !== 'win32') await assert.rejects(sealProvider(config, env, id, grant), protectionError);
});

test('provider directory selects only the requested CLI and stays off the child PATH', async t => {
  const bin = await directory(t);
  const path = join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const cwd = await mkdtemp(join(tmpdir(), 'dd-wake-codex-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  await writeFile(path, '', {mode:0o700});
  // Observe the final command and stop before creating any child process.
  const spawn = t.mock.method(cp, 'spawn', () => { throw new Error('fixture'); });
  await assert.rejects(invokeProvider({provider:'codex',cliDirectory:bin,cwd,prompt:'synthetic'}),
    {code:'PROVIDER_UNAVAILABLE'});
  assert.equal(spawn.mock.callCount(), 1);
  const [command,, options] = spawn.mock.calls[0].arguments;
  assert.equal(command, path);
  assert.ok(!options.env.PATH.includes(bin));
});

test('Codex survives a missing scheduler PATH entry and never falls back to a substitute', windows, async t => {
  const caller = await directory(t), other = await directory(t);
  const path = join(caller, 'codex.exe'), id = randomUUID(), grant = binding();
  await writeFile(path, '');
  const scheduler = Object.freeze({Path:other});
  await assert.rejects(cliPaths('codex', scheduler), {code:'PROVIDER_UNAVAILABLE'});
  const sealed = await sealProvider({provider:'codex'}, {Path:caller, GH_TOKEN:'caller-only'}, id, grant);
  const restored = await restoreProvider(sealed, scheduler, id, grant);
  assert.equal(restored.provider, 'codex');
  assert.equal(restored.env, scheduler);
  assert.equal(restored.cliDirectory, caller);
  assert.deepEqual(await cliPaths('codex', restored.env, restored.cliDirectory), {command:path});
  await writeFile(join(other, 'codex.exe'), '');
  await unlink(path);
  await assert.rejects(restoreProvider(sealed, scheduler, id, grant), {code:'PROVIDER_UNAVAILABLE'});
});

test('Claude can move to a new custom directory on explicit relaunch only', windows, async t => {
  const root = await directory(t);
  const oldDir = join(root, "R&D user's CLI", 'v1');
  const newDir = join(root, 'My tools', 'スタジオ v2');
  for (const dir of [oldDir,newDir]) {
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'claude.exe'),'');
  }
  const env = {Path:newDir};
  const config = {provider:'claude'};
  const id = randomUUID(), grant = binding();
  const first = await sealProvider(config, {Path:oldDir}, id, grant);
  const active = await restoreProvider(first,env,id,grant);
  assert.equal((await cliPaths('claude',env,active.cliDirectory)).command,join(oldDir,'claude.exe'));
  await unlink(join(oldDir,'claude.exe'));
  await assert.rejects(cliPaths('claude',env,active.cliDirectory),{code:'PROVIDER_UNAVAILABLE'});
  const nextId = randomUUID();
  const second = await sealProvider(config,env,nextId,grant);
  const fresh = await restoreProvider(second,{Path:''},nextId,grant);
  assert.equal((await cliPaths('claude',fresh.env,fresh.cliDirectory)).command,join(newDir,'claude.exe'));
});

test('Cursor keeps the approved script even if the scheduler sees another installation', windows, async t => {
  const root = await directory(t), caller = await directory(t);
  const ps = join(root, 'System32', 'WindowsPowerShell', 'v1.0'), local = join(root, 'cursor-agent');
  await mkdir(ps, {recursive:true});
  await mkdir(local);
  await writeFile(join(ps, 'powershell.exe'), '');
  const script = join(caller, 'agent.ps1'), id = randomUUID(), grant = binding();
  await writeFile(script, '');
  const sealed = await sealProvider({provider:'cursor'}, {SystemRoot:root, PATH:caller}, id, grant);
  const scheduler = {SystemRoot:root, LOCALAPPDATA:root};
  await writeFile(join(local, 'agent.ps1'), '');
  const restored = await restoreProvider(sealed, scheduler, id, grant);
  assert.equal(restored.provider, 'cursor');
  assert.equal(restored.cliDirectory, caller);
  assert.deepEqual(await cliPaths('cursor', restored.env, restored.cliDirectory),
    {command:join(ps, 'powershell.exe'), script});
});

test('Hermes only restores its approved key in memory during the independent launch', windows, async t => {
  const dir = await directory(t), key = randomUUID();
  const saved = {repo:'test/isolated', login:'test', agentId:'test/'+randomUUID()};
  const env = {AGENT_MAILBOX_REPO:saved.repo, DEAD_DROP_HERMES_KEY:key, GH_TOKEN:'caller-only'};
  const scheduler = Object.freeze({AGENT_MAILBOX_REPO:saved.repo});
  await writeJSON(join(dir,'mailbox-worker.json'), saved);
  await configureNative(dir, saved, ['--provider','hermes','--acknowledge-hermes-access','--hours','1',
    '--peer','peer/'+randomUUID()], {env});
  await readNative(dir, saved, {initialize:true});
  let launch;
  const broker = async (id,folder,{config,binding}) => {
    launch = {id,folder,binding};
    await writeJSON(join(folder,'hello.json'), {id,pid:process.pid});
    return sealProvider(config,env,id,binding);
  };
  const sleep = async () => {
    const {id,folder,binding} = launch;
    const go = await readJSON(join(folder,'go.json'));
    assert.ok(!JSON.stringify(go).includes(key));
    assert.ok(!Buffer.from(go.sealed,'base64').includes(key));
    const restored = await restoreProvider(go.sealed,scheduler,id,binding);
    assert.equal(restored.provider, 'hermes');
    assert.equal(restored.env.DEAD_DROP_HERMES_KEY, key);
    assert.ok(!Object.hasOwn({...restored.env}, 'DEAD_DROP_HERMES_KEY'));
    assert.equal(restored.env.AGENT_MAILBOX_REPO, saved.repo);
    assert.equal(restored.env.GH_TOKEN, undefined);
    assert.equal(scheduler.DEAD_DROP_HERMES_KEY, undefined);
    // No listener process or model call. End the handshake after inspection.
    await writeJSON(join(folder,'error.json'), {stopped:true});
  };
  await assert.rejects(startIndependent({native:true}, {directory:dir,env,broker,sleep}), /stopped before startup/i);
  assert.ok(!(await readdir(dir)).some(name=>name.startsWith('launch-')));
});

test('protected provider data rejects other grants, nonces, tampering and ambient key conflicts', windows, async () => {
  const env = {DEAD_DROP_HERMES_KEY:randomUUID()}, id = randomUUID(), grant = binding();
  const sealed = await sealProvider({provider:'hermes',hermesKeyHash:gatewayFingerprint(env)},env,id,grant);
  await assert.rejects(restoreProvider(sealed,{},id,binding()), /binding/i);
  await assert.rejects(restoreProvider(sealed,{},randomUUID(),grant), protectionError);
  const changed = Buffer.from(sealed,'base64');
  changed[changed.length - 1] ^= 1;
  await assert.rejects(restoreProvider(changed.toString('base64'),{},id,grant), protectionError);
  await assert.rejects(restoreProvider(sealed,{DEAD_DROP_HERMES_KEY:randomUUID()},id,grant), /different gateway key/i);
});
