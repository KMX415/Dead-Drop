import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {GitHubStore} from './github.mjs';
import {validateRepo,validateWorker} from './config.mjs';
import {localRecord} from './worker-state.mjs';
import {inspectPlan} from './execution-plan.mjs';

const runtimePath=fileURLToPath(new URL('./runtime/',import.meta.url));
const usage='node execute.mjs plan --input FILE | authorize --input FILE --confirm DIGEST | once | watch | status | stop';
function parse([action,...args]) {
  const {values,tokens}=parseArgs({args,options:{input:{type:'string'},confirm:{type:'string'}},tokens:true});
  if(tokens.length!==Object.keys(values).length||!['plan','authorize','once','watch','status','stop'].includes(action))throw new Error(usage);
  if(action==='plan' ? !values.input||tokens.length!==1 : action==='authorize' ? !values.input||!/^[a-f0-9]{64}$/.test(values.confirm??'')||tokens.length!==2 : tokens.length!==0)throw new Error(usage);
  return {action,...values};
}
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
    for(const key of ['turns','round','rounds','attempts','maxTurns','maxRounds','remainingTurns','stopped','authorized'])if(typeof result[key]==='boolean'||Number.isSafeInteger(result[key]))output[key]=result[key];
  }
  return output;
}
export async function manageExecution(argv,{directory=runtimePath,env=process.env,store,now=Date.now,invoke,sleep=delay,runner,inspect=inspectPlan}={}) {
  if(env.DEAD_DROP_TOOLS!==undefined)throw new Error('Execution configuration is unavailable in restricted tool sessions');
  const {action,input,confirm}=parse(argv);
  const saved=await localRecord(join(directory,'mailbox-worker.json'));
  const config=await localRecord(join(directory,'config.json'));
  const repo=env.AGENT_MAILBOX_REPO||config?.repo;
  validateRepo(repo);validateWorker(saved,repo,saved?.login);
  if(config&&config.repo!==repo||store&&store.repo!==repo)throw new Error('Execution mailbox configuration mismatch');
  const api=runner??await import('./execution.mjs');
  if(action==='status')return summary(await api.executionStatus(directory,now()));
  if(action==='stop')return summary(await api.stopExecution(directory));
  store??=new GitHubStore(repo);
  const options={directory,env,store,now,invoke};
  if(action==='plan'||action==='authorize') {
    const proposed=await localRecord(resolve(input));
    if(!proposed)throw new Error('Execution input file missing');
    const plan=await inspect(proposed,options);
    if(action==='plan')return plan;
    if(plan.confirm!==confirm)throw new Error('Plan changed; inspect and confirm the current digest');
    return summary(await api.startExecution(proposed,confirm,options));
  }
  if(action==='once')return summary(await api.executionStep(options));
  // The runner binds this watch to one authorization under its worker lock.
  options.watch={};
  while(true) {
    const result=await api.executionStep(options);
    if(!['waiting','progress'].includes(result?.status))return summary(result);
    await sleep(15000);
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
  if(process.argv.length===3&&process.argv[2]==='--help')console.log(usage);
  else manageExecution(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(()=>{console.error('Execution stopped. Check the local configuration, authorization, and preserved journal; no automatic retry was started. '+usage);process.exitCode=1;});
}
