import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, rmdir, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {configuredRepo, validateRepo} from './config.mjs';
import {identity, runListener} from './listener.mjs';
import {workerKey} from './listener-core.mjs';
import {listenerOwner, listenerStatus, readJSON, writeJSON} from './listener-state.mjs';
import {wakeDirectory} from './native-config.mjs';
import {openNative, readNative} from './native-wake.mjs';
import {validateRoomId} from './rooms.mjs';
import {normalizeAllowedTools} from './tool-access.mjs';
import {sealProvider, restoreProvider} from './windows-provider.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const runtime = join(root, 'runtime');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const timeout = 'Independent listener startup timed out. Check status before starting again.';

// An interactive, least-privilege task is only a launch broker. It has no
// triggers. The task unregisters itself before starting Node, even if the
// launching desktop closes mid-handshake. Never put credentials or a
// command supplied by a peer into a Windows task.
const launchScript = String.raw`
$ErrorActionPreference = 'Stop'
$id = $env:DD_LAUNCH_ID
$node = $env:DD_LAUNCH_NODE
$cwd = $env:DD_LAUNCH_DIR
$name = 'DeadDrop-Launch-' + $id
$who = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$svc = New-Object -ComObject Schedule.Service
$svc.Connect()
$folder = $svc.GetFolder('\')
$def = $svc.NewTask(0)
$def.RegistrationInfo.Description = 'Dead Drop interactive listener launch (one use, no triggers)'
$def.Principal.UserId = $who
$def.Principal.LogonType = 3
$def.Principal.RunLevel = 0
$def.Settings.ExecutionTimeLimit = 'PT0S'
$def.Settings.DisallowStartIfOnBatteries = $false
$def.Settings.StopIfGoingOnBatteries = $false
$action = $def.Actions.Create(0)
$action.Path = (Join-Path $PSHOME 'powershell.exe')
$action.WorkingDirectory = $cwd
$command = @'
-NoProfile -NonInteractive -WindowStyle Hidden -Command $ErrorActionPreference='Stop'; $s=New-Object -ComObject Schedule.Service; $s.Connect(); $s.GetFolder('\').DeleteTask('{0}',0); & '{1}' '.\windows-listener.mjs' '{2}'
'@
$action.Arguments = $command -f $name,$node,$id
$hello = Join-Path $cwd ('runtime\launch-' + $id + '\hello.json')
$task = $folder.RegisterTaskDefinition($name,$def,2,$who,$null,3)
try {
  $entry = $task.Run($null)
  for ($i=0; $i -lt 350; $i++) {
    if (Test-Path -LiteralPath $hello) { break }
    Start-Sleep -Milliseconds 100
  }
  if (-not (Test-Path -LiteralPath $hello)) { throw 'No listener handshake' }
} catch {
  # If the task never ran, there was no child to unregister it.
  try { $folder.DeleteTask($name,0) } catch {}
  throw
}
`;

export function windowsLaunchOptions(id, node, cwd, env) {
  // Task Scheduler expands environment references. Only the validated node
  // binary is inserted into the single-quoted PowerShell invocation.
  if (!uuid.test(id) || ![node,cwd].every(v => /^[a-z]:[\\/]/i.test(v) && !/[%"\r\n\0]/.test(v)) ||
      /['\u2018-\u201b]/.test(node) || !/\\node\.exe$/i.test(node)) {
    throw new Error('Independent start needs a local Node installation and checkout without path expansions.');
  }
  return {windowsHide:true,timeout:50000,env:{...env,DD_LAUNCH_ID:id,DD_LAUNCH_NODE:node,DD_LAUNCH_DIR:cwd}};
}

async function launch(id,folder,{config,env,binding}) {
  const options = windowsLaunchOptions(id,process.execPath,root,process.env);
  const sealed = config ? await sealProvider(config,env,id,binding) : undefined;
  const ps = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  try {
    await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',launchScript],options);
    return sealed;
  } catch {
    throw new Error('Windows could not complete the one-time launch. Check Task Scheduler and DeadDrop-Launch-' + id + '. No fallback was started.');
  }
}

// Fail closed if an interactive launch would use a different worker, subset,
// provider grant, GitHub credential override or Hermes key. Only compare hashes.
async function scope(directory, native, roomId, id, env, current) {
  if (typeof native !== 'boolean' || (roomId !== undefined && !native)) throw new Error('Invalid listener mode.');
  if (roomId !== undefined) validateRoomId(roomId);
  const repo = configuredRepo(env);
  validateRepo(repo);
  const saved = current ?? await identity(directory,repo);
  if (saved.repo!==repo) throw new Error('Mailbox changed before startup.');
  const allowed = normalizeAllowedTools(env.DEAD_DROP_TOOLS);
  const grant = native ? await readNative(wakeDirectory(directory,roomId),saved,{roomId}) : null;
  const auth = grant?.journal.binding ?? null;
  const profile = [
    env.HOME || env.USERPROFILE, env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA,
    env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.XDG_RUNTIME_DIR,
    env.GH_CONFIG_DIR, env.GH_TOKEN, env.GITHUB_TOKEN, env.GH_HOST, env.DEAD_DROP_HERMES_KEY,
  ];
  const binding = createHash('sha256').update(JSON.stringify([id,native,roomId,repo,saved.login,saved.agentId,allowed,auth,profile])).digest('hex');
  return {binding,auth,worker:workerKey(saved),config:grant?.config};
}

export async function launchBinding(directory,native,roomId,id,env=process.env) {
  return (await scope(directory,native,roomId,id,env)).binding;
}

export async function startIndependent({native=false,roomId}={}, {
  platform=process.platform,directory=runtime,broker=launch,now=Date.now,sleep=delay,env=process.env,
}={}) {
  if (platform !== 'win32') throw new Error('--independent is for Windows. Use start on this platform.');
  const id = randomUUID();
  const target = wakeDirectory(directory,roomId);
  const {binding,auth,worker,config} = await scope(directory,native,roomId,id,env);
  const prior = await listenerOwner(target);
  if (prior?.running) throw new Error('Listener already running in this checkout');
  const folder = join(directory,'launch-'+id);
  await mkdir(folder);
  try {
    const sealed = await broker(id,folder,{config,env,binding});
    const hello = await readJSON(join(folder,'hello.json'));
    if (hello?.id !== id || !Number.isSafeInteger(hello.pid) || hello.pid <= 0) throw new Error('Invalid Windows launch handshake.');
    await writeJSON(join(folder,'go.json'),{native,roomId,binding,until:now()+10000,sealed});
    const end = now()+90000;
    while (now()<end) {
      const error = await readJSON(join(folder,'error.json'));
      if (error?.stopped) throw new Error('Listener stopped before startup was confirmed. Check status and any completed turns.');
      if (error) throw new Error(error.mismatch
        ? 'Windows user environment differs from this checkout. Check the mailbox, tool restrictions and saved credentials.'
        : 'Independent listener exited during startup. Check status and run in the foreground for diagnostics.');
      const {run,nativeBinding,binding:workerBinding,...status} = await listenerStatus(target,{includeBindings:true});
      if (status.pid === hello.pid && run && run !== prior?.name && status.nativeWake === native &&
          workerBinding === worker && Number.isFinite(status.observedAt) && Number.isFinite(status.nextCheckAt) &&
          (!native || nativeBinding === auth) && ['running','backoff'].includes(status.status)) {
        return {...status,independent:true};
      }
      await sleep(100);
    }
    throw new Error(timeout);
  } finally {
    for (const name of ['hello.json','go.json','error.json']) {
      await unlink(join(folder,name)).catch(err=>{if(err.code!=='ENOENT')throw err;});
    }
    await rmdir(folder).catch(err=>{if(err.code!=='ENOTEMPTY')throw err;});
  }
}

async function boot(id) {
  if (process.platform!=='win32' || !uuid.test(id)) throw new Error('Invalid startup');
  const folder = join(runtime,'launch-'+id);
  let mismatch = false;
  try {
    await writeJSON(join(folder,'hello.json'),{id,pid:process.pid});
    const deadline = Date.now()+30000;
    let go;
    while (!(go=await readJSON(join(folder,'go.json')))) {
      if(Date.now()>=deadline) throw new Error(timeout);
      await delay(100);
    }
    // The launching app might disappear immediately after authorization.
    // Consume the envelope before opening the listener, even on rejection.
    await unlink(join(folder,'go.json')).catch(err=>{if(err.code!=='ENOENT')throw err;});
    const {native,roomId,binding,until,sealed} = go;
    mismatch = true;
    if (!Number.isSafeInteger(until) || until<Date.now() || until>deadline+10000) throw new Error(timeout);
    const launchContext = native ? await restoreProvider(sealed,process.env,id,binding) : null;
    const env = launchContext?.env ?? process.env;
    // Check the effective identity inside the listener lock, before its first probe.
    await runListener({directory:runtime,roomId,emit:()=>{},openConsumer:async context=>{
      const live = await scope(runtime,native,roomId,id,env,context.saved);
      if (binding!==live.binding || live.config?.provider!==launchContext?.provider || Date.now()>until) {
        throw new Error('Different Windows launch environment');
      }
      mismatch = false;
      if (!native) return;
      const consumer = await openNative({...context,env},{cliDirectory:launchContext.cliDirectory});
      if (consumer.binding!==live.auth) throw new Error('Wake authorization changed before launch');
      return consumer;
    }});
    // A closed room or a final completed turn can release the lock before the
    // starter's first status read. Never launch a replacement in that case.
    await writeJSON(join(folder,'error.json'),{stopped:true}).catch(()=>{});
  } catch {
    await writeJSON(join(folder,'error.json'),{mismatch}).catch(()=>{});
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  boot(process.argv[2]).catch(()=>{process.exitCode=1;});
}
