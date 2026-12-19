import {executionObservation} from './execution.mjs';
import {digest} from './execution-plan.mjs';
import {decisionSources,verifySource} from './decision-sources.mjs';

const nextSteps={
  inspect_review:'Check the reviewer’s explanation privately with node execute.mjs decision. No verdict was recorded.',
  inspect_hold:'Inspect the hold privately with node execute.mjs decision. Check the original limits before acting.',
  verify_outcome:'Check the original run and receipts before doing anything else. Do not resend the work.',
  check_access:'Check the original assignment, contacts and authorized paths. Do not expand access.',
  review_limits:'Inspect the original deadline and budget. No further turns are authorized under the exhausted limit.',
  inspect_status:'Check node execute.mjs status and the original task before taking action.',
};

function nextStep({role,reason,status}) {
  if(reason==='unknown_provider_outcome'||reason==='operator_review_required')return 'verify_outcome';
  if(reason==='provider_requested_decision' && role==='reviewer')return 'inspect_review';
  if(['provider_requested_decision','question_budget','repeated_question','consultation_conflict'].includes(reason))return 'inspect_hold';
  if(['no_trusted_reviewer','no_trusted_builder'].includes(reason))return 'check_access';
  if(status==='expired'||['turn_budget','review_budget','review_exhausted','delivery_budget','validation_budget'].includes(reason))
    return 'review_limits';
  return 'inspect_status';
}

const order=(a,b)=>Date.parse(a.expiresAt)-Date.parse(b.expiresAt) ||
  (a.name<b.name?-1:a.name>b.name?1:0);

// A held job can lack an actionable alert. Treat a change during inspection
// as unavailable, rather than attaching a stale decision to another job.
async function observe(source,options,inspect) {
  const read=async()=>{
    const scope=await verifySource(source,options.env);
    return executionObservation(scope.directory,options.now());
  };
  const before=await read();
  const alert=await inspect(source,options);
  const after=await read();
  await verifySource(source,options.env);
  if(before?.revision!==after?.revision || (alert && after?.row.status!=='held'))
    throw new Error('Execution changed during inspection');
  return {alert:alert?.row,observation:after};
}

export async function decisionBrief(options,inspect) {
  const sources=await decisionSources(options);
  const decisions=[],blockers=[],pending=[],stopped=[],clear=[],unavailable=[];
  const reviews=new Map(),builders=[];
  for(const source of sources) {
    const {name}=source;
    try {
      const {alert,observation}=await observe(source,options,inspect);
      if(alert) { decisions.push(alert); continue; }
      if(!observation || observation.row.status==='completed') { clear.push(name); continue; }
      const {pair}=observation;
      const row={name,...observation.row};
      const {status,role,reason}=row;
      if(status==='stopped')stopped.push(row);
      else if(status==='held' || status==='expired' || ['no_trusted_reviewer','no_trusted_builder'].includes(reason)){
        blockers.push({...row,next:nextStep(row)});
        if(role==='reviewer' && pair)reviews.set(pair,name);
      }else{
        pending.push(row);
        if(role==='builder' && pair && ['awaiting_verdict','review_requested'].includes(reason))
          builders.push({pair,row});
      }
    } catch { unavailable.push(name); }
  }
  // Link only precise, locally observed review pairs. Do not report internal
  // match keys, paths, worker IDs, untrusted text or arbitrary saved commands.
  for(const {pair,row} of builders)if(reviews.has(pair))row.waitingOn=reviews.get(pair);
  if(digest(sources)!==digest(await decisionSources(options)))throw new Error('Decision sources changed');
  for(const group of [decisions,blockers,pending,stopped])group.sort(order);
  return {decisions,blockers,pending,stopped,clear,unavailable};
}

const reasonText={
  provider_requested_decision:'needs inspection',
  unknown_provider_outcome:'unconfirmed provider result',
  operator_review_required:'outcome needs verification',
  awaiting_answer:'waiting for a peer reply',
  awaiting_verdict:'waiting for review',
  awaiting_submission:'waiting for a proposal',
  turn_prepared:'turn prepared, dispatch unconfirmed',
  turn_dispatched:'turn dispatched, outcome unconfirmed',
  result_recorded:'result saved, delivery unconfirmed',
  decision_recorded:'decision saved',
  authorized:'authorized, no progress recorded',
  deadline:'deadline passed',
};

function describe(row) {
  const reason=reasonText[row.reason]??row.reason.replaceAll('_',' ');
  const label=row.reason==='provider_requested_decision' && row.role==='reviewer'?'review held without a verdict':reason;
  const deadline=new Date(row.expiresAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
  const wait=row.waitingOn?'reviewer blocked at '+row.waitingOn:row.reviewerReportedHold && 'reviewer reported a hold';
  return [row.name,row.role,label,wait,
    'deadline '+deadline,row.remainingTurns!==undefined && row.remainingTurns+' turn'+(row.remainingTurns===1?'':'s')+' left']
    .filter(Boolean).join(' | ');
}

export function formatBrief({blockers,pending,stopped}) {
  const lines=[];
  if(blockers.length){
    lines.push('Blocked  /  Inspect in the named checkout');
    for(const row of blockers)lines.push(describe(row),'  '+nextSteps[row.next]);
  }
  if(pending.length)lines.push('Pending  /  Last saved state, listener activity unknown',...pending.map(describe));
  if(pending.some(row=>row.reviewerReportedHold && !row.waitingOn))
    lines.push('  This reflects the last builder check. The reviewer can inspect the hold privately. Check for a newer verdict before acting.');
  if(pending.some(row=>['turn_prepared','turn_dispatched','result_recorded'].includes(row.reason)))
    lines.push('  Check the original listener and receipts before any retry.');
  if(stopped.length)lines.push('Stopped by operator  '+stopped.map(row=>row.name).join(', '));
  return lines;
}
