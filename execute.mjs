import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {GitHubStore} from './github.mjs';
import {validateRepo,validateWorker} from './config.mjs';
import {localRecord} from './worker-state.mjs';
import {inspectPlan} from './execution-plan.mjs';
import {executionUsage,ExecutionInputError,parseExecutionArgs,jobFromFlags} from './execution-input.mjs';

const runtimePath=fileURLToPath(new URL('./runtime/',import.meta.url));
// Status allows only fixed reason codes and the generated relative output name.
function summary(result) {
  const output={};
  if(result&&typeof result==='object') {
    if(typeof result.status==='string'&&/^[a-z_]{1,40}$/.test(result.status))output.status=result.status;
    if(['builder','reviewer','dispatcher'].includes(result.role))output.role=result.role;
    if(typeof result.reason==='string' && /^[a-z_]{1,48}$/.test(result.reason))output.reason=result.reason;
    if(typeof result.sha256==='string' && /^[a-f0-9]{64}$/.test(result.sha256) &&
      /^runtime\/execution\/[a-f0-9]{64}\.approved\.json$/.test(result.output)) {
      output.sha256=result.sha256;
      output.output=result.output;
    }
    for(const key of ['turns','round','rounds','attempts','maxTurns','maxRounds','questions','maxQuestions','remainingTurns','stopped','authorized'])if(typeof result[key]==='boolean'||Number.isSafeInteger(result[key]))output[key]=result[key];
  }
  return output;
}

async function resolveDecision(api,input,confirm,options) {
  const invalid='Use --input with a private JSON file containing only {"answer":"..."} and no secrets.';
  let record;
  try { record=await localRecord(resolve(input)); }
  catch { throw new ExecutionInputError(invalid); }
  if(!record || Object.keys(record).length!==1 || !Object.hasOwn(record,'answer') ||
      typeof record.answer!=='string' || !record.answer.trim())throw new ExecutionInputError(invalid);
  try {
    const result=await api.resolveExecution(record.answer,confirm,options);
    return confirm===undefined ? result : summary(result);
  } catch (error) {
    if(error?.code==='DECISION_INPUT')throw new ExecutionInputError(invalid);
    if(error?.code==='DECISION_CHANGED')throw new ExecutionInputError('The decision changed. Preview it again without --confirm.');
    if(error?.code==='DECISION_UNAVAILABLE')throw new ExecutionInputError('This decision cannot be resumed. Check node execute.mjs decision and the original limits.');
    throw error;
  }
}

export async function manageExecution(argv,{directory=runtimePath,env=process.env,store,now=Date.now,invoke,desktopNotify,sleep=delay,runner,inspect=inspectPlan}={}) {
  if(env.DEAD_DROP_TOOLS!==undefined)throw new Error('Execution configuration is unavailable in restricted tool sessions');
  const {action,input,flags,confirm,alert,recover}=parseExecutionArgs(argv);
  const saved=await localRecord(join(directory,'mailbox-worker.json'));
  const config=await localRecord(join(directory,'config.json'));
  const repo=env.AGENT_MAILBOX_REPO||config?.repo;
  if(!saved || !repo)throw new ExecutionInputError('Use a configured Dead Drop checkout with a saved worker and mailbox.');
  validateRepo(repo);validateWorker(saved,repo,saved?.login);
  if(config&&config.repo!==repo||store&&store.repo!==repo)throw new Error('Execution mailbox configuration mismatch');
  const api=runner??await import('./execution.mjs');
  if(action==='alerts') {
    const {manageExecutionAlerts}=await import('./execution-alerts.mjs');
    return manageExecutionAlerts(alert,{directory,env,now,desktopNotify});
  }
  if(action==='decision')return api.executionStatus(directory,now(),{decision:true});
  if(action==='status') {
    const result=summary(await api.executionStatus(directory,now()));
    const {executionMonitoring}=await import('./execution-listener.mjs');
    const {inspectExecutionAlerts}=await import('./execution-alerts.mjs');
    const alerts=await inspectExecutionAlerts(directory,env,now());
    if(alerts.event) {
      const {kind,next,delivery,expiresAt}=alerts.event;
      result.alert={kind,next,delivery,expiresAt,status:alerts.status};
    }
    const {recoveryStatus}=await import('./listener-recovery.mjs');
    return {...result,...await executionMonitoring(directory,now()),...await recoveryStatus(directory,'execute')};
  }
  if(action==='stop') {
    const {cancelRecovery}=await import('./listener-recovery.mjs');
    const result=await api.stopExecution(directory);
    await cancelRecovery(directory,'execute');
    return summary(result);
  }
  store??=new GitHubStore(repo);
  const options={directory,env,store,now,invoke,desktopNotify};
  if(action==='resolve')return resolveDecision(api,input,confirm,options);
  if(action==='dismiss') {
    try {
      const result=await api.dismissExecution(confirm,options);
      return confirm===undefined?result:summary(result);
    }catch(error){
      if(error?.code==='DECISION_CHANGED')throw new ExecutionInputError('The decision changed. Preview dismiss again without --confirm.');
      if(error?.code==='DECISION_UNAVAILABLE')throw new ExecutionInputError('This decision cannot be dismissed. Check node execute.mjs decision and the original limits.');
      throw error;
    }
  }
  if(action==='reconcile')return summary(await api.reconcileExecution(options));
  if(action==='plan'||action==='authorize') {
    const proposed=flags?await jobFromFlags(flags,saved):await localRecord(resolve(input));
    if(!proposed)throw new ExecutionInputError('Execution input file missing.');
    if(flags&&Date.parse(proposed.expiresAt)<=now())throw new ExecutionInputError('Choose a future UTC deadline with --expires-at.');
    const plan=await inspect(proposed,options);
    if(action==='plan')return plan;
    if(plan.confirm!==confirm)throw new ExecutionInputError('Plan changed. Run plan again and review the task, commit and limits before confirming.');
    return summary(await api.startExecution(proposed,confirm,options));
  }
  if(action==='listen') {
    const {listenExecution}=await import('./execution-listener.mjs');
    return summary(await listenExecution({...options,sleep}));
  }
  if(action==='start') {
    const target=await api.executionTarget(directory);
    if(!target)throw new ExecutionInputError('Authorize a plan before starting the execution listener.');
    if(recover) {
      const {startRecovery}=await import('./listener-recovery.mjs');
      return startRecovery({execution:true,roomId:target.config.roomId??undefined,executionBinding:target.binding},{directory,env});
    }
    const {startIndependent}=await import('./windows-listener.mjs');
    const launched=await startIndependent({execution:true,roomId:target.config.roomId??undefined,
      executionBinding:target.binding},{directory,env});
    return {...summary(launched),independent:true,monitoring:launched.monitoring??true,
      ...(Number.isSafeInteger(launched.pid)&&{pid:launched.pid})};
  }
  const {fixedExecution}=await import('./execution-listener.mjs');
  return summary(await fixedExecution(action,api,options,sleep));
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
  if(process.argv.length===3&&process.argv[2]==='--help')console.log(executionUsage);
  else manageExecution(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(error=>{
      console.error(error instanceof ExecutionInputError ? error.message+' Run node execute.mjs --help for usage.'
        : 'Execution stopped. Check the local configuration, authorization, and preserved journal. No automatic retry was started.');
      process.exitCode=1;
    });
}
