import {fork,spawn} from 'node:child_process';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {listenerOwner} from './listener-state.mjs';
import {inspectExecutionAlerts} from './execution-alerts.mjs';
import {executionStatus,executionTarget,resolveExecution,dismissExecution,reconcileExecution} from './execution.mjs';
import {listenExecution} from './execution-listener.mjs';
import {GitHubStore} from './github.mjs';
import {localCliEnvironment} from './native-provider.mjs';
import {decisionPanelScript} from './decision-panel.mjs';

const file=fileURLToPath(import.meta.url),root=dirname(file),directory=join(root,'runtime');
const valid=(key,mode)=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key) && (mode==='auto'||mode==='open');
function minimal(env) {
  const keys=['SystemRoot','WINDIR','TMP','TEMP'];
  return Object.fromEntries(keys.filter(k=>typeof env[k]==='string').map(k=>[k,env[k]]));
}

// No inherited flags, provider credentials, shell, model output or URLs.
// Only a ready signal goes back to the caller. A listener can exit normally.
export async function openDecisionWindow({directory:dir,env=process.env,cliDirectory},event,mode,
  {platform=process.platform,launch=fork}={}) {
  if(platform!=='win32'||env.DEAD_DROP_TOOLS!==undefined||resolve(dir)!==directory||
    !valid(event?.id,mode))return false;
  const session=localCliEnvironment(env);
  if(cliDirectory)session.DD_CLI_DIR=cliDirectory;
  if(env.GH_CONFIG_DIR)session.GH_CONFIG_DIR=env.GH_CONFIG_DIR;
  if(env.AGENT_MAILBOX_REPO)session.AGENT_MAILBOX_REPO=env.AGENT_MAILBOX_REPO;
  return new Promise(done=>{
    let child;
    try {
      child=launch(file,[event.id,mode],{cwd:root,env:session,execArgv:[],windowsHide:true,
        detached:true,stdio:['ignore','ignore','ignore','ipc']});
    }catch{return done(false);}
    let settled=false;
    const finish=success=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(child.connected)child.disconnect();
      child.unref();
      done(success);
    };
    const timer=setTimeout(()=>finish(false),6000);
    child.once('message',msg=>finish(msg==='ready'));
    child.once('exit',()=>finish(false));
    child.on('error',()=>finish(false));
  });
}

// Recheck both sides of a private read. A window for one hold must never
// reveal a different decision if the active job changes during inspection.
export async function panelState({directory:dir,env=process.env,now=Date.now},key,mode,details=false) {
  if(!valid(key,mode))return;
  const current=async()=>{
    const value=await inspectExecutionAlerts(dir,env,now());
    if(value.event?.id===key && (mode==='open'||value.desktop))return value.event;
  };
  const event=await current();
  if(!event)return;
  if(!details)return {kind:event.kind};
  const target=await executionTarget(dir);
  const report=await executionStatus(dir,now(),{decision:true});
  if(!target || report.status!=='held'||!(await current()))return;
  return {provider:target.config.provider==='codex'?'Codex':'Claude Code',
    ...(event.kind==='clarification'?report.untrustedAdvice:{}),
    summary:event.kind==='receipt'?'The builder needs to check whether its proposal was submitted.':
      report.untrustedSummary??'Inspect the decision privately in the builder checkout.',
    next:event.kind==='receipt'?'Check receipt and resume':'Preview answer',
    path:target.config.path,taskId:target.config.taskId,remainingTurns:event.remainingTurns,
    checkout:dirname(dir),expiresAt:event.expiresAt};
}

// Only a confirmed answer, explicit dismissal or verified receipt can resume the same
// listener. The display never supplies a digest, checkout, program or task ID.
export function decisionActions(options,key,mode,resume=listenExecution){
  const state=details=>panelState(options,key,mode,details);
  let viewed=false,preview,spent=false,busy=false;
  const fail=error=>({ok:false,error});
  return async line=>{
    if(spent||busy)return null;
    busy=true;
    try {
      const event=await state(false);
      if(!event)return null;
      if(line==='details'){
        preview=undefined;
        const data=await state(true);
        viewed=!!data;
        return data??null;
      }
      if(!viewed)return null;
      // A fast answer can arrive while the old listener is still delivering
      // its banner. Wait for it to finish without replaying any user action.
      const locks=join(options.directory,'execution');
      for(let i=0;(await listenerOwner(locks))?.running ||
          (await listenerOwner(join(locks,'monitor')))?.running;i++){
        if(i>=40)return fail('The previous listener is still finishing. Try again shortly.');
        await delay(250);
      }
      if(!await state(false))return null;
      const target=await executionTarget(options.directory);
      const checkAlert=async()=>{if(!await state(false))throw Error('Check the active alert');};
      const context={...options,checkAlert,store:options.store??new GitHubStore(target.config.repo)};
      if(event.kind==='clarification' && line.startsWith('preview ')){
        preview=undefined;
        const bytes=line.slice(8);
        const answer=Buffer.from(bytes,'base64').toString('utf8');
        if(!bytes||bytes.length>2700||Buffer.from(answer).toString('base64')!==bytes)
          return fail('Enter a one-line answer of up to 500 characters.');
        preview=await resolveExecution(answer,undefined,context);
        if(!await state(false)){preview=undefined;return null;}
        return {ok:true,answer:preview.answer};
      }
      if(event.kind==='clarification' && line==='dismiss'){
        // This explicit button ignores all drafts, including any prior preview.
        // Recheck this exact event both before and under the execution lock.
        preview=undefined;
        const intent=await dismissExecution(undefined,context);
        const result=await dismissExecution(intent.confirm,context);
        if(result.reason!=='decision_recorded')return null;
      }else if(event.kind==='clarification' && line==='confirm' && preview){
        const {answer,confirm}=preview;
        preview=undefined;
        const result=await resolveExecution(answer,confirm,context);
        if(result.reason!=='decision_recorded')return null;
      }else if(event.kind==='receipt' && line==='recover'){
        const result=await reconcileExecution(context);
        if(result.reason!=='review_requested')return fail('The receipt could not be verified. Work remains paused.');
      }else{
        preview=undefined;
        return fail('Review this decision again.');
      }
      spent=true;
      return await new Promise(resolve=>{
        const failed=()=>resolve({ok:false,saved:true,
          error:'Ask your agent to check Dead Drop status and restart the original listener if needed. Do not submit the decision again.'});
        Promise.resolve().then(()=>resume({...context,expectedBinding:target.binding,
          onReady:()=>resolve({ok:true})})).then(failed,failed);
      });
    } catch (error) {
      preview=undefined;
      if(error.code==='DECISION_INPUT')return fail('Use one line up to 500 characters, without surrounding spaces or secrets.');
      return fail('Check the original decision, access and remaining time. No automatic retry was started.');
    } finally {busy=false;}
  };
}

async function serve(key,mode){
  const options={directory,now:Date.now,env:process.env,cliDirectory:process.env.DD_CLI_DIR};
  const event=await panelState(options,key,mode);
  const home=process.env.SystemRoot;
  if(!event||process.platform!=='win32'||!/^[a-z]:[\\/]/i.test(home)||/(^|[\\/])\.{1,2}([\\/]|$)/.test(home))return;
  const shell=join(home,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const ui=spawn(shell,['-NoLogo','-NoProfile','-NonInteractive','-STA','-WindowStyle','Hidden','-Command',decisionPanelScript],
    {windowsHide:true,shell:false,cwd:dirname(shell),stdio:['pipe','pipe','ignore'],
     env:{...minimal(process.env),DD_ALERT_PARENT:String(process.pid),DD_ALERT_KEY:key,DD_ALERT_MODE:mode,DD_ALERT_KIND:event.kind}});
  const stop=()=>{if(ui.exitCode===null && !ui.killed)ui.kill();};
  const startup=setTimeout(stop,5500);
  const act=decisionActions(options,key,mode);
  let checking=false,busy=false,saved=false;
  const check=setInterval(async()=>{
    if(checking||busy)return;
    checking=true;
    try { if(!await panelState(options,key,mode)&&!busy&&!saved)stop(); }
    catch {stop();}
    finally {checking=false;}
  },2000);
  const close=()=>{clearInterval(check);clearTimeout(startup);};
  ui.once('error',close);
  ui.once('exit',close);
  ui.stdin.on('error',stop);
  const input=createInterface({input:ui.stdout});
  try{
    for await(const line of input){
      if(line==='ready'){
        clearTimeout(startup);
        if(process.connected)process.send('ready',err=>{if(err)stop();});
      }else{
        busy=true;
        const reply=await act(line);
        if(reply?.saved){saved=true;clearInterval(check);}
        busy=false;
        if(!reply){stop();break;}
        ui.stdin.write(Buffer.from(JSON.stringify(reply)).toString('base64')+'\n');
      }
    }
  }catch{stop();}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url && process.send)
  serve(...process.argv.slice(2)).catch(()=>{process.exitCode=1;});
