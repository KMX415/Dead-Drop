import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {digest} from './execution-plan.mjs';
import {decisionBrief,formatBrief} from './decision-brief.mjs';
import {executionTarget} from './execution.mjs';
import {inspectExecutionAlerts} from './execution-alerts.mjs';
import {panelState,openDecisionWindow} from './decision-window.mjs';
import {focusDecision} from './focus-decision.mjs';
import {decisionSources,verifySource,addSource,removeSource,DecisionSourceError} from './decision-sources.mjs';

const home=join(dirname(fileURLToPath(import.meta.url)),'runtime');
const usage=[
  'node decision-inbox.mjs brief [--json]      Check decisions, blockers and pending work across local workers.',
  'node decision-inbox.mjs list [--json]       Find actionable alerts only, earliest deadline first.',
  'The default display uses brief. Bare --json keeps the original alert list.',
  'node decision-inbox.mjs add NAME CHECKOUT   Remember one local Dead Drop checkout here.',
  'node decision-inbox.mjs remove NAME         Forget a checkout without changing its worker.',
  'node decision-inbox.mjs show ID             Read one private question, suggestion or receipt check.',
  'node decision-inbox.mjs open ID             Request the matching Windows window.',
  'Use --json last for structured output. The current checkout is called here.',
  'No mailbox request, answer, acknowledgement or model call is made by these commands.',
].join('\n');

class InboxError extends Error {}
const stale=()=>new InboxError('That decision is no longer available. Run npm run decisions for the current list.');

function parse(argv) {
  const args=[...argv];
  const json=args.at(-1)==='--json';
  if(json)args.pop();
  const [action=json?'list':'brief',value,path]=args;
  if(!args.includes('--json') && (
    ['list','brief'].includes(action) && args.length<=1 ||
    action==='add' && args.length===3 && path && !path.startsWith('-') ||
    action==='remove' && args.length===2 ||
    ['show','open'].includes(action) && args.length===2 && /^[0-9a-f]{16}$/.test(value)
  ))return {action,value,path,json};
  throw new InboxError(usage);
}

// The short selector is a lookup key, never a grant. It refers to the same
// event when the operator switches from the inbox to the original checkout.
async function inspect(source,{env,now}) {
  const scope=await verifySource(source,env);
  const read=()=>inspectExecutionAlerts(scope.directory,scope.env,now());
  const first=await read();
  if(first.status==='none')return;
  if(!first.event)throw stale();
  const target=await executionTarget(scope.directory);
  await verifySource(source,env);
  const {status,event}=await read();
  if(!target || event?.id!==first.event.id)throw stale();
  const {kind,expiresAt,remainingTurns,delivery}=event;
  const id=digest(['dd-inbox-v1',source.directory,source.binding,event.id]).slice(0,16);
  const row={id,name:source.name,kind,status,provider:target.config.provider,expiresAt,remainingTurns,delivery};
  return {source,scope,event,row};
}

async function scan(options) {
  const sources=await decisionSources(options);
  const waiting=[],unavailable=[],clear=[];
  for(const source of sources) {
    try {
      const item=await inspect(source,options);
      if(item)waiting.push(item);
      else clear.push(source.name);
    } catch { unavailable.push(source.name); }
  }
  waiting.sort((a,b)=>Date.parse(a.row.expiresAt)-Date.parse(b.row.expiresAt) ||
    (a.row.name<b.row.name?-1:a.row.name>b.row.name?1:0));
  return {waiting,unavailable,clear};
}

// Never follow a renamed link or a replacement decision between selection
// and disclosure. Recheck the registry as well as the active event.
async function recheck(item,options) {
  const registered=async()=> {
    const sources=await decisionSources(options);
    if(!sources.some(s=>s.name===item.source.name && s.directory===item.source.directory &&
        s.binding===item.source.binding))throw stale();
  };
  await registered();
  const current=await inspect(item.source,options);
  if(current?.event.id!==item.event.id)throw stale();
  await registered();
  return current;
}

async function select(action,item,options) {
  const current=await recheck(item,options);
  const {row,scope,event}=current;
  const checkout=dirname(scope.directory);
  if(action==='open') {
    // A linked checkout is a data source, never a program or working
    // directory. Only its already-running window can receive this signal.
    if(options.platform==='win32'){
      if(row.name==='here') {
        // The trusted local launcher filters its own desktop and CLI
        // environment. The read-only scope above contains no OS settings.
        if(await options.open({...scope,env:options.env},event,'open'))return {id:row.id,window:'requested'};
      }else if(await options.focus(event.id,{env:{SystemRoot:options.env.SystemRoot},platform:options.platform})){
        return {id:row.id,window:'signalled'};
      }
    }
    await recheck(item,options);
    return {id:row.id,window:'unavailable',checkout,
      next:options.platform==='win32' && row.name!=='here'
        ? 'node decision-inbox.mjs open '+row.id : 'node decision-inbox.mjs show '+row.id};
  }
  const details=await panelState({...scope,now:options.now},event.id,'open',true);
  if(!details)throw stale();
  const verified=await recheck(item,options);
  const result={...verified.row,checkout,path:details.path,taskId:details.taskId};
  if(row.kind==='clarification'){
    result.untrustedSummary=details.summary;
    if(details.suggestion)result.untrustedAdvice={suggestion:details.suggestion,why:details.why};
  }
  return result;
}

const title=p=>p==='codex'?'Codex':'Claude Code';
// JSON escapes ASCII control characters. Also escape Unicode formatting
// and line separators so model text cannot create fake terminal rows.
function quote(value) {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    ch=>ch.split('').map(unit=>'\\u'+unit.charCodeAt(0).toString(16).padStart(4,'0')).join(''));
}
function line(row) {
  return [row.name,title(row.provider),
    row.kind==='receipt'?'Check receipt':'Builder question',
    row.status==='acknowledged'?'Seen, still paused':'Pending',
    'due '+new Date(row.expiresAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}),
    row.remainingTurns+(row.remainingTurns===1?' turn left':' turns left')].join(' | ');
}

function format(action,result) {
  if(action==='add')return 'Added '+result.name+' to this local inbox.';
  if(action==='remove')return 'Removed '+result.name+' from this inbox. The worker is unchanged.';
  if(action==='list'||action==='brief') {
    const {decisions,clear,unavailable}=result;
    const brief=action==='brief';
    return [
      brief?'Dead Drop  /  Local work  /  Local time':'Dead Drop  /  Builder decisions  /  Local time',
      ...decisions.map(row=>line(row)+'\n  node decision-inbox.mjs show '+row.id),
      ...(!decisions.length && !result.blockers?.length && !result.pending?.some(row=>row.reviewerReportedHold) ? [unavailable.length?
        'No active alerts found in the checkouts that could be read.':'No active clarification or receipt alerts.']:[]),
      ...(brief?formatBrief(result):[]),
      ...(clear.length?[(brief?'No open job  ':'No active alert  ')+clear.join(', ')]:[]),
      ...(unavailable.length?['Could not check  '+unavailable.join(', '),'Check the local identity, access and checkout location.']:[]),
      ...(decisions.length?['Run show privately. On Windows, replace show with open to request the window.']:[]),
    ].join('\n');
  }
  if(action==='open'){
    if(result.window==='signalled')return 'Sent a request to the existing Dead Drop window. Check the Windows taskbar.';
    if(result.window==='requested')return 'Requested the Dead Drop window. Check the Windows taskbar.';
    return ['Window unavailable. Use the original trusted checkout.',quote(result.checkout),result.next].join('\n');
  }
  const text=[line(result),'Checkout  '+quote(result.checkout),'File  '+quote(result.path)];
  if(result.kind==='receipt')text.push('The submission receipt needs checking. Do not resend the proposal.');
  else {
    text.push('Builder question (untrusted)  '+quote(result.untrustedSummary));
    if(result.untrustedAdvice)text.push('Suggestion  '+quote(result.untrustedAdvice.suggestion),
      'Why  '+quote(result.untrustedAdvice.why));
  }
  text.push('Work is paused. Review the current decision in the original checkout with node execute.mjs decision.');
  if(result.kind==='clarification')text.push('No preference? Preview node execute.mjs dismiss in that checkout to let the builder decide within its limits.');
  return text.join('\n');
}

export async function runDecisions(argv,{directory=home,env=process.env,now=Date.now,
  platform=process.platform,focus=focusDecision,open=openDecisionWindow}={}) {
  if(argv.length===1 && argv[0]==='--help')return usage;
  if(env.DEAD_DROP_TOOLS!==undefined)throw new InboxError('Decision inbox unavailable in a restricted session.');
  const {action,value,path,json}=parse(argv);
  const options={directory,env,now,platform,focus,open};
  let result;
  try {
    if(action==='add')result={name:await addSource(value,path,options)};
    else if(action==='remove')result={name:await removeSource(value,options)};
    else if(action==='brief')result=await decisionBrief(options,inspect);
    else {
      const {waiting,unavailable,clear}=await scan(options);
      if(action==='list')result={decisions:waiting.map(w=>w.row),unavailable,clear};
      else {
        const matches=waiting.filter(w=>w.row.id===value);
        if(matches.length!==1)throw stale();
        result=await select(action,matches[0],options);
      }
    }
  } catch(error) {
    if(error instanceof InboxError || error instanceof DecisionSourceError)throw error;
    throw new InboxError('Check your local Dead Drop setup and read the decision list again.');
  }
  return json?quote(result):format(action,result);
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {console.log(await runDecisions(process.argv.slice(2)));}
  catch(error) {
    console.error(error instanceof InboxError || error instanceof DecisionSourceError ? error.message : 'Decision inbox unavailable.');
    process.exitCode=1;
  }
}
