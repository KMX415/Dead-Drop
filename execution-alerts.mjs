import {join} from 'node:path';
import {validateRepo,validateWorker} from './config.mjs';
import {localRecord} from './worker-state.mjs';
import {writeJSON} from './listener-state.mjs';
import {digest,exactFields,requireThat} from './execution-plan.mjs';
import {pendingExecutionAlert,withExecutionLock} from './execution.mjs';
import {sendDesktopAlert} from './desktop-alert.mjs';

const folder=directory=>join(directory,'execution');
const preferences=directory=>join(folder(directory),'alert-settings.json');
const receipt=directory=>join(folder(directory),'alert-receipt.json');
const deliveries=new Set(['pending','accepted','failed','uncertain']);

// Match both the worker and mailbox. A copied preference or a different
// environment override cannot enable desktop delivery for a new identity.
async function scope(directory,env) {
  requireThat(env.DEAD_DROP_TOOLS===undefined,'Restricted tool session');
  const config=await localRecord(join(directory,'config.json'));
  const worker=await localRecord(join(directory,'mailbox-worker.json'));
  const repo=env.AGENT_MAILBOX_REPO||config?.repo;
  validateRepo(repo);
  validateWorker(worker,repo,worker?.login);
  requireThat(!config||config.repo===repo,'Alert mailbox mismatch');
  return {worker,binding:digest(['dd-desktop-v1',repo,worker.login,worker.agentId])};
}

async function current(directory,env,at) {
  const {worker,binding}=await scope(directory,env);
  const settings=await localRecord(preferences(directory));
  if(settings) {
    exactFields(settings,['version','binding','enabled']);
    requireThat(settings.version===1 && typeof settings.enabled==='boolean' &&
      typeof settings.binding==='string' && /^[a-f0-9]{64}$/.test(settings.binding),'Check alert settings');
  }
  const desktop=settings?.binding===binding && settings.enabled===true;
  const hold=await pendingExecutionAlert(directory,worker,at);
  if(!hold)return {desktop,status:'none'};
  const record=await localRecord(receipt(directory));
  if(record) {
    exactFields(record,['version','id','delivery','acknowledged']);
    requireThat(record.version===1 && typeof record.id==='string' && /^[a-f0-9]{64}$/.test(record.id) &&
      deliveries.has(record.delivery) && typeof record.acknowledged==='boolean','Check the alert receipt');
  }
  const prior=record?.id===hold.id?record:undefined;
  const delivery=prior?.delivery??'pending';
  return {desktop,status:prior?.acknowledged?'acknowledged':'pending',
    event:{...hold,delivery:(!desktop || prior?.acknowledged) && delivery==='pending'?'off':delivery}};
}

export async function inspectExecutionAlerts(directory,env=process.env,at=Date.now()) {
  try { return await current(directory,env,at); }
  catch { return {desktop:false,status:'unavailable'}; }
}

function save(directory,event,delivery,acknowledged=false) {
  return writeJSON(receipt(directory),{version:1,id:event.id,delivery,acknowledged});
}

// Record intent before calling the OS. An interruption leaves an uncertain
// receipt, which only an explicit operator retry can deliver again.
async function openWindow(options,event,mode){
  if(process.platform!=='win32')return false;
  try {
    const {openDecisionWindow}=await import('./decision-window.mjs');
    return await openDecisionWindow(options,event,mode);
  } catch { return false; }
}

async function deliver(options,event) {
  const {directory,env,now,desktopNotify}=options;
  await save(directory,event,'uncertain');
  const latest=await current(directory,env,now());
  requireThat(latest.desktop && latest.status==='pending' && latest.event.id===event.id &&
    latest.event.delivery==='uncertain','Alert changed before notification');
  let result;
  try {
    if(desktopNotify)result=await desktopNotify(event.kind);
    else {
      const panel=await openWindow(options,event,'auto');
      const check=await current(directory,env,now());
      if(!check.desktop||check.status!=='pending'||check.event.id!==event.id)return;
      result=await sendDesktopAlert(event.kind,{panel});
    }
  } catch { return; }
  if(typeof result==='boolean')await save(directory,event,result?'accepted':'failed');
}

// executionStep already owns this worker's execution lock. Only a new hold
// can call the adapter automatically. Reads and restarts never deliver.
export async function notifyExecutionHold(options) {
  const {directory,env,now}=options;
  const report=await current(directory,env,now());
  if(report.desktop && report.status==='pending' && report.event.delivery==='pending')
    await deliver(options,report.event);
}

export async function manageExecutionAlerts(change,options) {
  const {directory,env,now}=options;
  if(!change)return inspectExecutionAlerts(directory,env,now());
  if(change.operation==='open'){
    const report=await inspectExecutionAlerts(directory,env,now());
    if(!report.event)return report;
    const opened=await openWindow(options,report.event,'open');
    return {...report,window:opened?'opened':'unavailable',
      next:opened?'Continue in the Dead Drop window on your taskbar.':'Run node execute.mjs decision privately here.'};
  }
  return withExecutionLock(directory,async()=>{
    const {operation,value}=change;
    if(operation==='desktop') {
      const {binding}=await scope(directory,env);
      await writeJSON(preferences(directory),{version:1,binding,enabled:value==='on'});
    } else {
      const report=await current(directory,env,now());
      const event=report.event;
      requireThat(event && event.id===value,'Read the current alert first');
      if(operation==='ack') {
        if(report.status==='pending')await save(directory,event,event.delivery==='off'?'pending':event.delivery,true);
      } else {
        requireThat(operation==='notify' && report.desktop && report.status==='pending','Check desktop delivery settings');
        if(event.delivery!=='accepted')await deliver(options,event);
      }
    }
    return inspectExecutionAlerts(directory,env,now());
  });
}
