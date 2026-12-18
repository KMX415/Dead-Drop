import {unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {GitHubStore,accessDiagnostic} from './github.mjs';
import {executionTarget,executionStatus,executionStep} from './execution.mjs';
import {wakeDirectory} from './native-config.mjs';
import {listenerOptions,workerKey,interval,failure} from './listener-core.mjs';
import {acquireListener,listenerOwner,listenerStatus,readJSON,writeJSON} from './listener-state.mjs';
import {localRecord} from './worker-state.mjs';

const pending = s=>s==='waiting'||s==='progress';
const monitorRoot = directory=>join(directory,'execution','monitor');

// Fixed polling and single steps share the channel with native and
// revision-driven listeners, including the gaps between watch steps.
async function reserveChannel(scope) {
  const lock=await acquireListener(scope);
  const marker=join(scope,lock.name+'.stop');
  return {
    name:lock.name,marker,
    async checkChannel() {
      const owner=await listenerOwner(scope);
      if (!owner?.running || owner.name!==lock.name || await readJSON(marker))
        throw new Error('Execution channel stopped or changed');
    },
    async release() {
      try {await unlink(marker).catch(error=>{if (error.code!=='ENOENT') throw error;});}
      finally {if ((await listenerOwner(scope))?.name===lock.name) await lock.release();}
    },
  };
}

export async function fixedExecution(action,api,options,sleep) {
  const target=await api.executionTarget?.(options.directory);
  if (api.executionTarget && !target) throw new Error('Authorize an execution plan first');
  const scope=wakeDirectory(options.directory,target?.config.roomId??undefined);
  const channel=await reserveChannel(scope);
  try {
    const step={...options,watch:{target:target?.binding},checkChannel:channel.checkChannel};
    await writeJSON(join(scope,'listener-state.json'),{run:channel.name,fixedExecution:action,observedAt:options.now()});
    for (;;) {
      if (await readJSON(channel.marker)) return {status:'stopped',reason:'listener_stop'};
      const result=await api.executionStep(step);
      if (action==='once' || !pending(result?.status)) return result;
      await sleep(15000);
    }
  } finally {await channel.release();}
}

// An execution listener owns one existing plan. It does not discover, assign
// or authorize more work from arbitrary messages in this mailbox.
export async function executionMonitoring(directory,at=Date.now(),channel) {
  const status=await executionStatus(directory,at);
  if (!pending(status.status)) return;
  const target=await executionTarget(directory);
  if (!target) return;
  const scope=wakeDirectory(directory,target.config.roomId??undefined);
  if (channel && channel!==scope) return;
  const monitor=await listenerOwner(monitorRoot(directory));
  const state=await listenerStatus(scope,{includeBindings:true,at});
  const worker=workerKey({...target.config,login:target.login});
  if (state.status==='stopped') {
    const previous=await localRecord(join(scope,'listener-state.json'));
    if (previous?.executionWake && previous.binding===worker && previous.executionBinding===target.binding)
      return {monitoring:false,listener:previous.attention?'needs_attention':'stopped'};
    return;
  }
  if (!state.executionWake) return;
  if (!monitor?.running || state.monitorRun!==monitor.name || state.pid!==monitor.pid ||
      state.executionBinding!==target.binding || state.binding!==worker)
    return {monitoring:false,listener:'different_scope'};
  if (!Number.isSafeInteger(state.observedAt) || state.observedAt>at ||
      !Number.isSafeInteger(state.nextCheckAt) || state.nextCheckAt<state.observedAt ||
      !Number.isSafeInteger(state.failures) || state.failures<0)
    return {monitoring:false,listener:'invalid_state'};
  return {monitoring:state.status==='running',listener:state.status,pid:state.pid,nextCheckAt:state.nextCheckAt};
}

export async function listenExecution({directory,env=process.env,store,now=Date.now,sleep=delay,invoke,desktopNotify,
  expectedBinding,cliDirectory,verifyLaunch,onReady}={}) {
  if (env.DEAD_DROP_TOOLS!==undefined) throw new Error('Restricted sessions cannot listen for execution');
  const target=await executionTarget(directory);
  if (!target || (expectedBinding!==undefined && expectedBinding!==target.binding)) throw new Error('Check the approved execution plan');
  const {config,binding}=target;
  const {repo,agentId}=config;
  const scope=wakeDirectory(directory,config.roomId??undefined);
  const deadline=Date.parse(config.expiresAt);
  const options=listenerOptions(await localRecord(join(directory,'listener.json')));
  const saved={repo,agentId,login:target.login};
  store??=new GitHubStore(repo);
  const checkScope=async()=>{
    const file=await localRecord(join(directory,'config.json'));
    if (store.repo!==repo || env.DEAD_DROP_TOOLS!==undefined || (file && file.repo!==repo) ||
        (env.AGENT_MAILBOX_REPO||file?.repo)!==repo || (await executionTarget(directory))?.binding!==binding)
      throw new Error('Execution scope changed');
  };
  await checkScope();
  const monitor=await acquireListener(monitorRoot(directory));
  let channel,marker;
  try {
    // Use the same channel lock as inbox and room wakes. The separate
    // execution lock also excludes once/watch between observations.
    channel=await reserveChannel(scope);
    await checkScope();
    await verifyLaunch?.();
    marker=channel.marker;
    const state=join(scope,'listener-state.json');
    const {checkChannel}=channel;
    const step={directory,env,store,now,invoke,desktopNotify,cliDirectory,monitorRun:monitor.name,checkChannel,watch:{target:binding}};
    let failures=0,revision,refreshAt=0,progress=false,activeAt=now();
    const publish=async (nextCheckAt,reason)=>{
      if ((await listenerOwner(scope))?.name!==channel.name ||
          (await listenerOwner(monitorRoot(directory)))?.name!==monitor.name)
        throw new Error('Execution listener ownership changed');
      await writeJSON(state,{
        run:channel.name,monitorRun:monitor.name,binding:workerKey(saved),executionBinding:binding,
        executionWake:true,nativeWake:false,messagesOnly:false,options,observedAt:now(),nextCheckAt,failures,reason,
      });
      // A window can report startup only after the listener is observable.
      // verifyLaunch is an earlier authorization check for independent hosts.
      if(onReady){const ready=onReady;onReady=undefined;ready();}
    };
    for (;;) {
      const current=await executionStatus(directory,now());
      if (!pending(current.status)) return current;
      if (await readJSON(marker)) return {status:'stopped',reason:'listener_stop'};
      await checkScope();
      let head;
      try {
        head=(await store.probeRevision()).revision;
      } catch (error) {
        // Only retry an observation. Failures after a model call or mailbox
        // write require the operator to inspect the existing journal.
        if (accessDiagnostic(error) || ([401,403,404].includes(error.status) && !(error.retryAfterMs>0))) throw error;
        const problem=failure(error,++failures,options);
        const next=Math.min(deadline,now()+problem.seconds*1000);
        await publish(next,problem.reason);
        await idleUntil(next);
        continue;
      }
      if (typeof head!=='string'||!/^[a-f0-9]{40}$/.test(head)) throw new Error('Invalid mailbox revision');
      failures=0;
      // No full task reads for an unchanged mailbox except a bounded refresh
      // for local policy, time-based delivery and contact changes.
      if (progress || head!==revision || now()>=refreshAt) {
        if (await readJSON(marker)) return {status:'stopped',reason:'listener_stop'};
        await publish(Math.min(deadline,now()+120000));
        const result=await executionStep(step);
        if (!pending(result.status)) return result;
        progress=result.status==='progress';
        if (progress || head!==revision) activeAt=now();
        revision=head;
        refreshAt=Math.min(now()+300000,result.checkAt??Infinity);
      }
      const next=Math.min(deadline,refreshAt,now()+(progress?1000:interval(options,now()-activeAt)*1000));
      await publish(next);
      await idleUntil(next);
    }

    // Honor local stops promptly, including during a remote backoff.
    async function idleUntil(due) {
      while (now()<due) {
        await sleep(Math.max(1,Math.min(1000,due-now())));
        if (await readJSON(marker) || !pending((await executionStatus(directory,now())).status)) break;
      }
    }
  } catch (error) {
    // Preserve a bounded diagnostic after an independent process exits.
    // Never copy a remote error, token, provider response or path to status.
    if (marker && (await listenerOwner(scope))?.name===channel.name) {
      await writeJSON(join(scope,'listener-state.json'),{
        run:channel.name,binding:workerKey(saved),executionBinding:binding,
        executionWake:true,attention:true,observedAt:now(),
      });
    }
    throw error;
  } finally {
    try {await channel?.release();} finally {
      if ((await listenerOwner(monitorRoot(directory)))?.name===monitor.name) await monitor.release();
    }
  }
}
