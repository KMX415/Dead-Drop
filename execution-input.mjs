import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {assertContent, resolveHead} from './execution-files.mjs';
import {validateJob} from './execution-plan.mjs';
import {workflowDefaults} from './workflow-defaults.mjs';

export const executionUsage = [
  'node execute.mjs plan --role builder|reviewer|dispatcher --task ID --path FILE --expires-at UTC [--room ID]',
  '  Builders and reviewers also need --project DIR --base HEAD|FULL_SHA --provider codex|claude --syntax json|javascript|text --share-file',
  '  Builders may opt in with --consult-peer WORKER_ID [--max-questions 1|2]. Each question uses one turn. Reserve another for the proposal.',
  '  Reviewers may use --evidence-peer WORKER_ID to ask a third worker one factual question per job. Reserve at least two turns.',
  '  Or use --evidence-source FILE --evidence-capability NAME to verify a quote from a committed file in the original mailbox.',
  '  Add --evidence-timeout-minutes N (1 to 1440) to retry an unaccepted lookup with another approved expert.',
  '  With that timeout, --evidence-fallback FILE allows a different expert to check a second committed reference.',
  '  Optional limits --max-turns 3 --max-rounds 2. Text requires at least one assertion.',
  '  Repeat --contains TEXT, --excludes TEXT, --json-equals count=2 or --json-string label=demo.',
  '  Dispatcher limits default to --max-attempts 3 --timeout-minutes 30.',
  '  Alternatively, use node execute.mjs plan --input FILE for a complete JSON plan.',
  'Review the plan, then repeat the same options with authorize in place of plan and add --confirm DIGEST.',
  'node execute.mjs once | watch | status | stop',
  'node execute.mjs decision   Inspect a held consultation or review locally. May show private, untrusted model text.',
  'node execute.mjs alerts   Check the current local alert and its event ID offline.',
  'node execute.mjs alerts --open   Reopen the pending Dead Drop window on Windows.',
  'node execute.mjs alerts --desktop on|off   Opt in or out of generic notices for this worker.',
  'node execute.mjs alerts --ack ID   Mark this alert seen locally. No answer or restart.',
  'node execute.mjs alerts --notify ID   Request desktop delivery for a pending alert.',
  'node execute.mjs resolve --input FILE [--confirm DIGEST]',
  '  Preview a held builder decision privately with a JSON file containing only {"answer":"..."}.',
  '  Repeat with the preview digest to save the answer locally. Run listen separately to continue.',
  'node execute.mjs dismiss [--confirm DIGEST]   Leave the choice to the builder. Preview, confirm, then listen.',
  'node execute.mjs reconcile   Check a held decision proposal against its shared receipt. Local recovery only.',
  'node execute.mjs listen   Follow just the locally authorized plan until it stops or expires.',
  'node execute.mjs start --independent   Windows only. Continue after the launching app closes.',
  'node execute.mjs start --recover   Windows only. Resume the same plan after a crash or sign-in, up to three restarts.',
  'Only once, watch, listen and start run work. Proposals share file content with the provider and private mailbox.',
  'Keep secrets out of shell history, checks and shared files. See docs/EXECUTION.md.',
].join('\n');

// Only messages constructed from fixed text and known option names are safe to print.
export class ExecutionInputError extends Error {}
function check(ok, message) {
  if (!ok) throw new ExecutionInputError(message);
}

const common = ['role','task','path','expires-at','room'];
const dispatch = ['max-attempts','timeout-minutes'];
const model = ['project','base','provider','syntax','max-turns','max-rounds','evidence-peer',
  'evidence-source','evidence-capability','evidence-timeout-minutes','evidence-fallback'];
const consultation = ['consult-peer','max-questions'];
const assertions = ['contains','excludes','json-equals','json-string'];
const options = {
  ...Object.fromEntries(['input','confirm',...common,...dispatch,...model,...consultation].map(k => [k,{type:'string'}])),
  ...Object.fromEntries(assertions.map(k => [k,{type:'string',multiple:true}])),
  'share-file':{type:'boolean'},
};

export function parseExecutionArgs([action,...args]) {
  if (action==='alerts') {
    if (!args.length) return {action};
    if(args.length===1 && args[0]==='--open')return {action,alert:{operation:'open'}};
    const [flag,value]=args;
    check(args.length===2 && (flag==='--desktop' ? ['on','off'].includes(value) :
      ['--ack','--notify'].includes(flag) && /^[0-9a-f]{64}$/.test(value)),
      'Use alerts alone or with one of --open, --desktop on|off, --ack ID or --notify ID.');
    return {action,alert:{operation:flag.slice(2),value}};
  }
  if (action==='start') {
    check(args.length===1&&['--independent','--recover'].includes(args[0]),'Use start --independent or start --recover on Windows.');
    return args[0]==='--recover'?{action,recover:true}:{action};
  }
  if (['once','watch','listen','status','decision','reconcile','stop'].includes(action)) {
    check(!args.length,'This command accepts no options.');
    return {action};
  }
  check(['plan','authorize','resolve','dismiss'].includes(action),'Choose plan, authorize, once, watch, listen, start, status, decision, resolve, dismiss or stop.');
  let parsed;
  try { parsed = parseArgs({args,options,tokens:true}); }
  catch { throw new ExecutionInputError('Unknown option or missing value.'); }
  const seen = new Set();
  for (const token of parsed.tokens) {
    const name = token.name;
    check(token.kind==='option' && Object.hasOwn(options,name),'Expected named options only.');
    check(!seen.has(name) || options[name].multiple,'Only assertions can repeat.');
    seen.add(name);
  }
  const {input,confirm,...flags} = parsed.values;
  if (action==='dismiss') {
    check(input===undefined && !Object.keys(flags).length,'Use dismiss with an optional --confirm DIGEST only.');
    check(confirm===undefined || /^[0-9a-f]{64}$/.test(confirm),'Use the full digest from the dismissal preview.');
    return {action,confirm};
  }
  if (action==='resolve') {
    check(input?.trim() && !Object.keys(flags).length,'Use resolve --input FILE with an optional --confirm DIGEST.');
    check(confirm===undefined || /^[a-f0-9]{64}$/.test(confirm),'Use the full digest from the decision preview.');
    return {action,input,confirm};
  }
  if (action==='authorize') check(/^[a-f0-9]{64}$/.test(confirm??''),'Supply --confirm with the full digest returned by plan.');
  else check(confirm===undefined,'Only authorize accepts --confirm.');
  if (input!==undefined) {
    check(input.trim() && !Object.keys(flags).length,'Use --input with a file or use individual plan flags. Choose one.');
    return {action,input,confirm};
  }
  check(['builder','reviewer','dispatcher'].includes(flags.role),'Choose --role builder, reviewer or dispatcher.');
  const routing = flags.role==='dispatcher';
  if (consultation.some(k=>seen.has(k))) {
    check(flags.role==='builder','Only builders may use --consult-peer and --max-questions.');
    check(flags['consult-peer']?.trim(),'Specify --consult-peer with an exact worker ID.');
  }
  if (seen.has('evidence-peer')) {
    check(flags.role==='reviewer','Only reviewers may use --evidence-peer.');
    check(flags['evidence-peer'].trim(),'Specify --evidence-peer with an exact worker ID.');
  }
  if (seen.has('evidence-source') || seen.has('evidence-capability') ||
      seen.has('evidence-timeout-minutes') || seen.has('evidence-fallback')) {
    check(flags.role==='reviewer' && !seen.has('evidence-peer') && !seen.has('room'),
      'Use source evidence for a reviewer in the original mailbox without --room or --evidence-peer.');
    check(flags['evidence-source']?.trim() && flags['evidence-capability']?.trim(),
      'Specify both --evidence-source FILE and --evidence-capability NAME.');
    if (seen.has('evidence-fallback')) {
      check(flags['evidence-fallback'].trim() && seen.has('evidence-timeout-minutes'),
        'Specify --evidence-fallback FILE together with --evidence-timeout-minutes N.');
    }
  }
  const allowed = routing ? dispatch : [...model,...assertions,...consultation,'share-file'];
  check(Object.keys(flags).every(k=>common.includes(k)||allowed.includes(k)),
    routing ? 'Dispatchers only take task, path, expiry, room and delivery limits.' : 'Only dispatchers take delivery limits.');
  for (const key of ['task','path','expires-at',...(routing?[]:['project','base','provider','syntax'])]) {
    check(flags[key]?.trim(),'Supply --'+key+' for this role.');
  }
  if (!routing) {
    check(flags['share-file'],'Review file sharing with the provider and private mailbox before using --share-file.');
    flags.checks=assertionsFor(flags,parsed.tokens);
  }
  return {action,flags,confirm};
}

function number(flags,key,fallback,max) {
  const raw = flags[key];
  if (raw===undefined) return fallback;
  check(/^[1-9]\d*$/.test(raw) && Number(raw)<=max,'--'+key+' must be a whole number from 1 to '+max+'.');
  return Number(raw);
}

function assertionsFor(flags,tokens) {
  const checks = {syntax:flags.syntax,contains:flags.contains??[],excludes:flags.excludes??[]};
  const keys = new Set();
  // The proposal digest includes the order, including mixed string and numeric checks.
  for (const {name,value:raw} of tokens) {
    if (name!=='json-equals' && name!=='json-string') continue;
    check(checks.syntax==='json','Use --syntax json for top-level JSON assertions.');
    const index = raw.indexOf('=');
    const key = raw.slice(0,index);
    check(index>0 && key.trim()===key,'Supply a top-level JSON assertion as key=value.');
    check(!keys.has(key),'Choose one assertion per JSON key.');
    keys.add(key);
    try { assertContent(raw); }
    catch { throw new ExecutionInputError('Remove sensitive or unsupported assertion content.'); }
    let value = raw.slice(index+1);
    if (name==='json-equals') {
      try { value = JSON.parse(value); }
      catch { throw new ExecutionInputError('Use --json-equals for numbers, true, false or null. Use --json-string for text.'); }
      check(value===null || typeof value==='boolean' ||
        typeof value==='number' && Number.isFinite(value) && (!Number.isInteger(value)||Number.isSafeInteger(value)),
        'Use a finite number, true, false or null. For text use --json-string.');
    }
    (checks.jsonEquals??=[]).push({key,value});
  }
  return checks;
}

export async function jobFromFlags(flags,saved) {
  const job = {version:1,role:flags.role,repo:saved.repo,agentId:saved.agentId,roomId:flags.room??null,
    taskId:flags.task,path:flags.path,expiresAt:flags['expires-at']};
  if (job.role==='dispatcher') {
    job.maxAttempts = number(flags,'max-attempts',workflowDefaults.route_task.max_attempts,10);
    job.timeoutMinutes = number(flags,'timeout-minutes',workflowDefaults.route_task.timeout_minutes,1440);
  } else {
    job.provider = flags.provider;
    job.project = resolve(flags.project);
    job.shareFile = flags['share-file'];
    job.maxTurns = number(flags,'max-turns',3,20);
    job.maxRounds = number(flags,'max-rounds',2,5);
    if (flags['consult-peer']!==undefined) {
      job.consultation = {peerId:flags['consult-peer'],maxQuestions:number(flags,'max-questions',1,2)};
    }
    if (flags['evidence-peer']!==undefined) job.evidencePeer=flags['evidence-peer'];
    if (flags['evidence-source']!==undefined) {
      job.investigation={path:flags['evidence-source'],capability:flags['evidence-capability']};
      if (flags['evidence-timeout-minutes']!==undefined) {
        job.investigation.timeoutMinutes=number(flags,'evidence-timeout-minutes',undefined,1440);
      }
      if (flags['evidence-fallback']!==undefined) job.investigation.fallbackPath=flags['evidence-fallback'];
    }
    job.checks = flags.checks;
    check(flags.base==='HEAD' || /^[a-f0-9]{40}$/.test(flags.base),'Use --base HEAD or a full lowercase commit SHA.');
    job.base = flags.base;
    if (job.base==='HEAD') {
      try { job.base = await resolveHead(job.project); }
      catch { throw new ExecutionInputError('Check that --project points to a Git repository root with a committed HEAD.'); }
    }
  }
  // Reuse the same local validation as the file path before any GitHub reads.
  try { validateJob(job,saved); }
  catch (error) {
    if (error.code==='PROVIDER_INPUT') throw new ExecutionInputError('Check the path and assertions for sensitive or unsupported values.');
    throw new ExecutionInputError(error.message);
  }
  return job;
}
