import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireListener,listenerOwner,listenerStatus,readJSON,writeJSON} from './listener-state.mjs';
import {runListener} from './listener.mjs';
import {wakeDirectory} from './native-config.mjs';
import {openNative} from './native-wake.mjs';
import {recoveryScope} from './windows-listener.mjs';
import {sealProvider,restoreProvider} from './windows-provider.mjs';
import {recoveryTask} from './windows-recovery.mjs';

const runtime=fileURLToPath(new URL('./runtime/',import.meta.url));
const maxRestarts=3;
const day=24*60*60*1000;
const path=directory=>join(directory,'listener-recovery.json');
const validId=id=>typeof id==='string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
const modeOf=mode=>mode.execution?'execute':mode.native?'wake':'listener';
const matches=(row,kind,roomId)=>row && (kind==='execute'?row.mode.execution:
  row.mode.roomId===roomId && (kind==='channel'||kind===modeOf(row.mode)));

async function locked(directory,fn) {
  const guard=join(directory,'recovery-control');
  let lock;
  for(let i=0;!lock;i++) {
    try { lock=await acquireListener(guard); }
    catch(error) {
      if(i>=100)throw error;
      await delay(40);
    }
  }
  try { return await fn(await readJSON(path(directory))); }
  finally { await lock.release(); }
}

function describe(row,now) {
  const state=row.state==='armed' && now>=row.until?'expired':row.state;
  return {recovery:{state,mode:modeOf(row.mode),expiresAt:new Date(row.until).toISOString(),
    ...(row.cleanupPending && {cleanupPending:true}),
    ...(row.failedAt && {failedAt:row.failedAt}),
    restarts:Math.max(0,row.starts-1),maxRestarts,task:'DeadDrop-Recover-'+row.id}};
}

export async function recoveryStatus(directory,kind,roomId) {
  const row=await readJSON(path(directory));
  return matches(row,kind,roomId)?describe(row,Date.now()):{};
}

// Revoke locally before removing the trigger. A late start must fail even
// if Windows is still launching the old task or task deletion fails.
async function finish(directory,id,state,task,failedAt) {
  const remove=await locked(directory,async row=>{
    // Stop can win before RegisterTaskDefinition returns. The original
    // starter still owns cleanup of its unique task, never a successor.
    if(!row || row.id!==id)return failedAt==='startup';
    if(row.state==='armed') {
      const {sealed,pid,...rest}=row;
      await writeJSON(path(directory),{...rest,state,failedAt});
      // Deleting a task does not stop its running process. If it already
      // owns the channel, post a stop addressed to that exact lock. If
      // it has not acquired the lock yet, verify() sees the revocation.
      if(pid && (state==='stopped'||failedAt==='startup')) {
        const channel=wakeDirectory(directory,row.mode.roomId);
        const owner=await listenerOwner(channel);
        if(owner?.running && owner.pid===pid)await writeJSON(join(channel,owner.name+'.stop'),true);
      }
    }
    return row.state==='armed'||row.cleanupPending||failedAt==='startup'||state==='limit_reached'||state==='expired';
  });
  if(remove) {
    try {
      await task('remove',id);
      if((await readJSON(path(directory)))?.cleanupPending)await locked(directory,async row=>{
        if(row?.id===id)await writeJSON(path(directory),{...row,cleanupPending:undefined});
      });
    }
    catch {
      // Keep stop usable even when the scheduler service is unavailable.
      await locked(directory,async row=>{
        if(row?.id===id)await writeJSON(path(directory),{...row,cleanupPending:true});
      });
    }
  }
}

export async function cancelRecovery(directory,kind,roomId,task=recoveryTask) {
  const row=await readJSON(path(directory));
  if(matches(row,kind,roomId) && (row.state==='armed'||row.cleanupPending))await finish(directory,row.id,'stopped',task);
}

const scopeKey=(directory,id,until)=>JSON.stringify([resolve(directory),id,until]);

function checkGrant(grant,now) {
  if(grant.wake && !['configured','pending_delivery'].includes(grant.wake.status)) {
    throw new Error('Check wake status and reconcile interrupted turns before starting recovery.');
  }
  const end=grant.expiresAt===undefined?now+day:Date.parse(grant.expiresAt);
  if(!Number.isSafeInteger(end)||end<=now)throw new Error('Listener authorization expired.');
  return end;
}

export async function startRecovery({native=false,execution=false,executionBinding,roomId}={},{
  directory=runtime,platform=process.platform,env=process.env,now=Date.now,sleep=delay,
  task=recoveryTask,seal=sealProvider,
}={}) {
  if(platform!=='win32')throw new Error('--recover requires Windows Task Scheduler.');
  const mode={native,execution,executionBinding,roomId};
  const id=randomUUID();
  const target=wakeDirectory(directory,roomId);
  const initial=await recoveryScope(directory,mode,id,env,undefined,now());
  const until=checkGrant(initial,now());
  const live=await recoveryScope(directory,mode,scopeKey(directory,id,until),env,undefined,now());
  if(live.auth!==initial.auth || live.worker!==initial.worker || checkGrant(live,now())<until)
    throw new Error('Listener authorization changed.');
  const sealed=live.config?await seal(live.config,env,id,live.binding):undefined;
  await locked(directory,async previous=>{
    if(previous?.state==='armed' && previous.until>now())
      throw new Error('Automatic recovery already enabled for '+modeOf(previous.mode)+'. Stop it first.');
    if((await listenerOwner(target))?.running || (execution && (await listenerOwner(join(directory,'execution','monitor')))?.running))
      throw new Error('Listener already running. Stop it before enabling recovery.');
    await writeJSON(path(directory),{id,mode,binding:live.binding,until,sealed,state:'armed',starts:0});
  });
  try {
    await task('create',id,until);
    const timeout=now()+150000;
    while(now()<timeout) {
      const row=await readJSON(path(directory));
      if(row?.id!==id || row.state!=='armed') {
        if(row?.id===id && row.state==='finished')return {status:'finished',...describe(row,now())};
        throw new Error('Recovery did not start. Inspect status and check the Windows account, provider and journal.');
      }
      const status=await listenerStatus(target,{includeBindings:true});
      if(row.pid && status.pid===row.pid && status.binding===live.worker && status.nativeWake===native &&
          (execution ? status.executionWake && status.executionBinding===live.auth : !status.executionWake) &&
          (!native || status.nativeBinding===live.auth) && ['running','backoff'].includes(status.status)) {
        if(execution && (await listenerOwner(join(directory,'execution','monitor')))?.name!==status.monitorRun) {
          throw new Error('Execution monitor changed.');
        }
        return {status:status.status,pid:row.pid,monitoring:status.status==='running',...describe(row,now())};
      }
      await sleep(150);
    }
    throw new Error('Automatic listener startup timed out. Inspect status before retrying.');
  } catch(error) {
    await finish(directory,id,'failed',task,'startup');
    throw error;
  }
}

async function listen({directory,mode,env,cliDirectory,verify,until}) {
  if(mode.execution) {
    const {listenExecution}=await import('./execution-listener.mjs');
    return listenExecution({directory,env,expectedBinding:mode.executionBinding,cliDirectory,verifyLaunch:()=>verify()});
  }
  // Signal-only registrations end after a day. Native grants can shorten
  // their own deadlines during pickup, which the consumer enforces as well.
  await runListener({directory,env,roomId:mode.roomId,emit:()=>{},
    signal:{get aborted(){return Date.now()>=until;}},
    openConsumer:async context=>{
      const grant=await verify(context.saved);
      if(!mode.native)return;
      const consumer=await openNative(context,{cliDirectory});
      if(consumer.binding!==grant.auth)throw new Error('Wake authorization changed.');
      return consumer;
    }});
}

// Only an abrupt loss leaves an armed registration. Reserve the attempt
// before opening the provider. The original listener journals, never this
// receipt, decide whether previously interrupted work can be resumed.
export async function recover(id,{directory=runtime,env=process.env,now=Date.now,task=recoveryTask,
  restore=restoreProvider,run=listen}={}) {
  if(!validId(id))throw new Error('Invalid recovery ID.');
  const row=await locked(directory,async current=>{
    if(current?.id!==id || current.state!=='armed')return;
    if(current.pid!==undefined) {
      if(!Number.isSafeInteger(current.pid)||current.pid<=0)throw new Error('Invalid recovery PID.');
      try { process.kill(current.pid,0); return; }
      catch(error) { if(error.code!=='ESRCH')throw error; }
    }
    if(!Number.isSafeInteger(current.starts)||current.starts<0 || current.starts>maxRestarts ||
        !Number.isSafeInteger(current.until) || now()>=current.until) {
      const state=now()>=current.until?'expired':'limit_reached';
      await writeJSON(path(directory),{...current,state,sealed:undefined,pid:undefined});
      return {terminal:state};
    }
    const next={...current,starts:current.starts+1,pid:process.pid};
    await writeJSON(path(directory),next);
    return next;
  });
  if(!row)return;
  if(row.terminal)return finish(directory,id,row.terminal,task);
  let state='failed';
  let stage='provider_restore';
  try {
    const {binding,mode,sealed,until}=row;
    const provider=sealed===undefined?undefined:await restore(sealed,env,id,binding,{recovery:true});
    stage='authorization';
    const effective=provider?.env??env;
    const verify=async saved=>{
      const grant=await recoveryScope(directory,mode,scopeKey(directory,id,until),effective,saved,now());
      const current=await readJSON(path(directory));
      if(current?.id!==id || current.state!=='armed' || current.starts!==row.starts ||
          current.binding!==binding || grant.binding!==binding || grant.config?.provider!==provider?.provider ||
          now()>=until)throw new Error('Recovery scope changed.');
      checkGrant(grant,now());
      return grant;
    };
    await verify();
    stage='listener';
    await run({directory,mode,env:effective,cliDirectory:provider?.cliDirectory,verify,until});
    state='finished';
  } finally {
    await finish(directory,id,state,task,state==='failed'?stage:undefined);
  }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  if(process.platform!=='win32')process.exitCode=1;
  else recover(process.argv[2]).catch(()=>{process.exitCode=1;});
}
