import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {acquireListener,listenerOwner,writeJSON} from './listener-state.mjs';
import {localRecord,saveNew} from './worker-state.mjs';
import {validateWorker} from './config.mjs';
import {validatePolicy,relativePath,within} from './coordination.mjs';
import {contactReader} from './contacts.mjs';
import {Mailbox} from './mailbox.mjs';
import {roomTarget} from './room-tools.mjs';
import {authorizeExecution,authorizeConsultation,authorizeEvidencePeer,eligibleExperts} from './execution-access.mjs';
import {readEvidence,evidenceOutcome} from './evidence-source.mjs';
import {questionScope,readConsultation} from './execution-consult.mjs';
import {safeNativeText} from './native-selection.mjs';
import {builderAdvice,fileText,operatorAnswer} from './execution-model.mjs';
import {wakeDirectory} from './native-config.mjs';
import {canReconcile,canResolve,decisionError,previewDecision,verifyDecision} from './execution-resolution.mjs';
import {digest,inspectPlan,scoped,taskDigest,validateJob,requireThat} from './execution-plan.mjs';
import {reconcileProposal,runCycle} from './execution-cycle.mjs';

const terminal = new Set(['held','expired','stopped','completed']);
// Status is displayed offline, before the normal execution guards run.
// Treat journal fields as untrusted even when the immutable plan matches.
const reasons = {
  waiting: ['authorized','awaiting_assignment','awaiting_acceptance','awaiting_submission','awaiting_revision',
    'awaiting_verdict','no_trusted_reviewer','no_trusted_builder','no_trusted_expert','awaiting_answer','decision_recorded'],
  progress: ['accepted','routed','repair_validation','review_requested','changes_requested'],
  completed: ['proposal_approved','review_approved','delivery_accepted'],
  held: ['provider_requested_decision','validation_budget','review_budget','invalid_submission','review_cancelled',
    'review_exhausted','task_unavailable','unexpected_review_phase','turn_budget','delivery_budget',
    'unknown_provider_outcome','operator_review_required','invalid_provider_input',
    'question_budget','repeated_question','consultation_conflict','no_supporting_excerpt','evidence_timeout'],
  expired: ['deadline'],
  stopped: ['operator_stop'],
};
function validateProgress(j) {
  const c=j.config;
  const routing=c.role==='dispatcher';
  if(c.investigation) {
    const peers=j.investigation?.peers;
    const routes=j.investigation?.routes;
    if(routes!==undefined || c.investigation.timeoutMinutes!==undefined) {
      requireThat(Number.isInteger(c.investigation.timeoutMinutes) && Array.isArray(routes) &&
        routes.length===peers?.length && routes.every((r,i)=>r.peerId===peers[i] &&
          typeof r.path==='string' && [c.investigation.path,c.investigation.fallbackPath].includes(r.path) &&
          /^[0-9a-f]{64}$/.test(r.sourceHash)),'Check the approved evidence routes');
    }
    requireThat(c.role==='reviewer' && !j.decisionReceipt && !j.resolution &&
      Array.isArray(peers) && peers.length>=1 && peers.length<=3 && new Set(peers).size===peers.length &&
      /^[0-9a-f]{64}$/.test(j.investigation.sourceHash) &&
      (!j.questions?.length || peers.includes(j.questions[0].peerId)) &&
      (j.pending?.expertId===undefined || j.pending.answer?.action==='ask' && peers.includes(j.pending.expertId)),
      'Check the selected evidence source and expert list');
  }
  const integer=(value,min,max)=>Number.isSafeInteger(value) && value>=min && value<=max;
  requireThat(['builder','reviewer','dispatcher'].includes(c.role) &&
    typeof j.status==='string' && Object.hasOwn(reasons,j.status) && reasons[j.status].includes(j.reason) &&
    (routing ? j.turns===0 && j.round===0 && c.maxTurns===undefined && c.maxRounds===undefined :
      integer(c.maxTurns,1,20) && integer(c.maxRounds,1,5) &&
      integer(j.turns,0,c.maxTurns) && integer(j.round,0,c.maxRounds)) &&
    (c.consultation===undefined || (c.role==='builder' && integer(c.consultation?.maxQuestions,1,2))) &&
    (c.evidencePeer===undefined || (c.role==='reviewer' && typeof c.evidencePeer==='string' && !!c.evidencePeer &&
      !j.decisionReceipt && !j.resolution)) &&
    (j.questions===undefined || (questionScope(c) && Array.isArray(j.questions) &&
      j.questions.length<=questionScope(c).maxQuestions && j.questions.length<=j.turns)) &&
    (j.reason!=='awaiting_answer' || j.questions?.length && !j.questions.at(-1).answer) &&
    (j.reason!=='decision_recorded' || (j.resolution && j.decisionReceipt && !j.decisionUsed)) &&
    (!j.pending?.resolution || j.resolution?.nonce===j.pending.resolution) &&
    (!j.decisionReceipt || j.status==='held' || j.resolution) &&
    (j.approvedHash===undefined || typeof j.approvedHash==='string' && /^[a-f0-9]{64}$/.test(j.approvedHash)),
    'Invalid execution progress. Inspect the saved journal.');
}
const root = directory => join(directory,'execution');
async function active(directory) {
  const folder=root(directory);
  const pointer=await localRecord(join(folder,'active.json'));
  if(!pointer)return;
  requireThat(typeof pointer.id==='string' && /^[0-9a-f]{64}$/.test(pointer.id),'Invalid execution pointer');
  const file=join(folder,pointer.id+'.json');
  const journal=await localRecord(file);
  requireThat(journal?.id===pointer.id && binding(journal)===pointer.binding,'Execution authorization changed');
  validateProgress(journal);
  return {file,journal,stop:join(folder,pointer.id+'.stop')};
}
const binding = j=>digest([j.id,j.config,j.login,j.taskHash,j.sourceHash,j.confirm,j.initialRevision,j.initialAssignee,
  ...(j.investigation?[j.investigation]:[])]);
const reviewWaitKey = j=>digest([binding(j),j.reviewerId,j.cycleId,j.round,j.submitted]);

// Only expose the current actionable hold. The event key changes with the
// authorized plan and the receipt, never with a read or listener restart.
export async function pendingExecutionAlert(directory,saved,at) {
  const job=await active(directory);
  if(!job)return;
  const j=job.journal,c=j.config;
  requireThat(c.agentId===saved.agentId && c.repo===saved.repo && j.login===saved.login,
    'Check the current worker before inspecting alerts');
  if(j.status!=='held' || await localRecord(job.stop))return;
  const kind=canResolve(j)?'clarification':canReconcile(j)?'receipt':null;
  if(!kind)return;
  validateJob(c,saved);
  if(at>=Date.parse(c.expiresAt))return;
  // Suppress stale notices on local revocation. Only the execution guard
  // can check remote agreements, live profiles and the current task.
  const policy=validatePolicy(await localRecord(join(directory,'autonomy.json')),c.repo,j.login);
  const path=relativePath(c.path);
  if(at>=Date.parse(policy.expires_at) || !policy.allowed_kinds.includes('review') ||
    !policy.allowed_paths.some(root=>within(path,root)))return;
  const book=contactReader(c.repo,j.login,directory)(c.agentId);
  const granted=(peer,kind,access)=>book?.contacts.some(grant=>grant.peerId===peer &&
    grant[access] && grant.revokedAt===undefined && grant.expiresAt>at &&
    grant.kinds.includes(kind) && grant.paths.some(root=>within(path,root)));
  if(!granted(c.consultation.peerId,'question','wake') || !granted(j.reviewerId,'review','delegate'))return;
  const proof=j.decisionReceipt.receiptHash;
  requireThat(typeof proof==='string' && /^[a-f0-9]{64}$/.test(proof),'Invalid decision receipt');
  const id=digest(['dd-alert-v1',binding(j),kind,j.decisionReceipt,j.decision,j.pending?.id,j.pending?.answerHash]);
  return {id,kind,remainingTurns:c.maxTurns-j.turns,expiresAt:c.expiresAt,next:'node execute.mjs decision'};
}

export async function executionTarget(directory) {
  const job=await active(directory);
  if(!job)return;
  return checkedTarget(directory,job);
}

async function checkedTarget(directory,job) {
  const {journal}=job;
  const saved=await localRecord(join(directory,'mailbox-worker.json'));
  validateWorker(saved,journal.config.repo,journal.login);
  validateJob(journal.config,saved);
  return {binding:binding(journal),config:journal.config,login:journal.login};
}

// A monitor owns all steps between probes, separately from the per-step lock.
async function checkMonitor(directory,monitorRun) {
  const owner=await listenerOwner(join(root(directory),'monitor'));
  if(monitorRun===undefined) {
    requireThat(!owner?.running,'An execution monitor is running. Stop it before running another consumer.');
  } else {
    requireThat(owner?.running && owner.name===monitorRun && owner.pid===process.pid,
      'Execution monitor ownership changed. Inspect the active listener.');
  }
}
function view(j) {
  return {status:j.status,role:j.config.role,turns:j.turns,maxTurns:j.config.maxTurns,
    round:j.round,maxRounds:j.config.maxRounds,reason:j.reason,sha256:j.approvedHash,
    ...(questionScope(j.config) && {questions:j.questions?.length??0,maxQuestions:questionScope(j.config).maxQuestions}),
    ...(j.approvedHash && {output:'runtime/execution/'+j.id+'.approved.json'})};
}
// Only an explicit local inspection can display a model's decision request.
// Keep the ordinary status, listener logs and mailbox receipts free of this text.
function decisionDetails(report,j) {
  const reviewerHold=j.config.role==='reviewer' && report.status==='held' &&
    ['provider_requested_decision','question_budget','consultation_conflict','no_supporting_excerpt','evidence_timeout'].includes(report.reason);
  if(!reviewerHold && (!j.config.consultation || !['held','expired'].includes(report.status)))return report;
  const next=reviewerHold?'The reviewer stopped without a verdict. Inspect the proposal and its acceptance criteria. You cannot resume this review with a builder answer.':
    report.status==='expired'?'Review the deadline and any unanswered question. No further turns are authorized.':
    report.reason==='consultation_conflict'?'Check the task revision, linked messages and receipts before taking any action.':
    'Review the task and local journal. The builder stopped. Do not reset the budget or resend the question.';
  const result={...report,next};
  if(report.status==='held' && canResolve(j) && j.decisionReceipt.advice) {
    try {result.untrustedAdvice=builderAdvice(j.decisionReceipt.advice);} catch { /* No usable suggestion. */ }
  }
  if(report.status==='held' && canResolve(j))
    result.next='Preview an answer with node execute.mjs resolve --input FILE or let the builder decide with node execute.mjs dismiss. The original permissions, deadline and remaining turns still apply.';
  if(report.status==='held' && canReconcile(j))
    result.next='Run node execute.mjs reconcile to check for an already posted proposal. This only updates the local journal.';
  if(['question_budget','repeated_question','provider_requested_decision'].includes(report.reason) &&
      safeNativeText(j.decision,500) && j.decision.isWellFormed()) {
    try { result.untrustedSummary=fileText(j.decision); } catch { /* Omit unsafe local text. */ }
  }
  return result;
}
export async function executionStatus(directory,at=Date.now(),{decision=false}={}) {
  let job;
  try {
    job=await active(directory);
    if(!job)return {status:'unset'};
    const saved=await localRecord(join(directory,'mailbox-worker.json'));
    const {config,login}=job.journal;
    if(!saved || saved.repo!==config.repo || saved.agentId!==config.agentId || saved.login!==login)
      return {status:'different_scope'};
  } catch {return {status:'invalid_state'};}
  const report=await reportAt(job,at);
  return decision ? decisionDetails(report,job.journal) : report;
}

async function reportAt(job,at) {
  const report=view(job.journal);
  if(!terminal.has(report.status) || canResolve(job.journal) || canReconcile(job.journal)) {
    if(await localRecord(job.stop))return {...report,status:'stopped',reason:'operator_stop'};
    if(at>=Date.parse(job.journal.config.expiresAt))Object.assign(report,{status:'expired',reason:'deadline'});
  }
  return report;
}

// Internal comparison keys are local to a scan. The CLI publishes only the
// allowlisted fields in row, never a journal, model text, or opaque hashes.
export async function executionObservation(directory,at) {
  const job=await active(directory);
  if(!job)return;
  const {config:c}=await checkedTarget(directory,job);
  const j=job.journal;
  requireThat(j.id===digest([c.repo,c.agentId,c.roomId,c.taskId]),'Invalid job identity');
  const {role,status,reason,turns,maxTurns}=await reportAt(job,at);
  const row={role,status,reason,expiresAt:c.expiresAt,
    ...(role!=='dispatcher' && {provider:c.provider,remainingTurns:maxTurns-turns})};
  if(role==='builder' && status==='waiting' && reason==='awaiting_verdict' && !j.pending &&
      j.reportedReviewHold && j.reportedReviewHold===reviewWaitKey(j))row.reviewerReportedHold=true;
  // The saved reason may date from before a provider turn. A pending
  // result can also mean the publish succeeded but its receipt was lost.
  if(j.pending!==undefined) {
    const phases={prepared:'turn_prepared',dispatched:'turn_dispatched',result:'result_recorded'};
    requireThat(role!=='dispatcher' && typeof j.pending?.stage==='string' &&
      Object.hasOwn(phases,j.pending.stage),'Invalid pending turn');
    if(!terminal.has(status)) {
      row.status='progress';
      row.reason=phases[j.pending.stage];
    }
  }
  // Never associate two jobs by filename, model, owner or task ID alone.
  // A reviewer authorized before assignment may have no known builder.
  const builder=role==='builder'?c.agentId:j.initialAssignee;
  const reviewer=role==='builder'?j.reviewerId:c.agentId;
  let pair;
  if(role!=='dispatcher' && typeof builder==='string' && typeof reviewer==='string' &&
      (j.round===0 ? j.cycleId===undefined :
        typeof j.cycleId==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(j.cycleId)) &&
      [j.taskHash,j.sourceHash].every(h=>typeof h==='string' && /^[0-9a-f]{64}$/.test(h))) {
    const {syntax,contains,excludes,jsonEquals}=c.checks;
    // The builder records its submitted round, while a reviewer records
    // the last round it finished. A first hold has no local cycle ID yet.
    const round=role==='builder'?j.round:j.round+1;
    pair=digest(['dd-local-review-v1',c.repo,c.roomId,c.taskId,builder,reviewer,c.path,c.base,
      j.taskHash,j.sourceHash,syntax,contains,excludes,jsonEquals?.map(({key,value})=>[key,value]),
      round,round>1?j.cycleId:null]);
  }
  return {row,pair,revision:digest([j,status,reason])};
}
export async function stopExecution(directory) {
  const job=await active(directory);
  if(job && (!terminal.has(job.journal.status) || canResolve(job.journal) || canReconcile(job.journal)))await writeJSON(job.stop,{stopped:true});
  return executionStatus(directory);
}

export {exclusive as withExecutionLock};
async function exclusive(directory,action) {
  const folder=root(directory);
  await mkdir(folder,{recursive:true,mode:0o700});
  await localRecord(join(folder,'active.json')); // reject a redirected runtime before locking
  const lock=await acquireListener(folder);
  try { return await action(); } finally { await lock.release(); }
}
export async function startExecution(config,confirm,options) {
  const {directory,env}=options;
  requireThat(env.DEAD_DROP_TOOLS===undefined,'Restricted sessions cannot authorize execution');
  return exclusive(directory,async()=>{
    const id=digest([config.repo,config.agentId,config.roomId,config.taskId]);
    const existing=await active(directory);
    if(existing?.journal.id===id && existing.journal.confirm===confirm && digest(existing.journal.config)===digest(config))
      return executionStatus(directory,options.now());
    await checkMonitor(directory);
    requireThat(!existing || terminal.has((await executionStatus(directory,options.now())).status),'Stop or finish the active job first');
    const plan=await inspectPlan(config,options);
    requireThat(plan.confirm===confirm,'Inspect and confirm this exact plan first');
    const file=join(root(directory),id+'.json');
    const prior=await localRecord(file);
    const journal={id,config,confirm,taskHash:plan.taskHash,sourceHash:plan.sourceHash,
      ...(plan.investigation && {investigation:plan.investigation}),
      login:config.agentId.split('/')[0],initialRevision:plan.task.revision,initialAssignee:plan.task.assigneeId,
      status:'waiting',reason:'authorized',turns:0,round:0};
    // If publication of active.json was interrupted, only the original,
    // pristine job can be made active. A spent turn must never be reset.
    if(prior)requireThat(digest(prior)===digest(journal),'Retain the previous execution budget and inspect its receipts');
    else await saveNew(file,journal);
    // Recheck after the potentially slow remote plan inspection.
    await checkMonitor(directory);
    await writeJSON(join(root(directory),'active.json'),{id,binding:binding(journal)});
    return view(journal);
  });
}

async function dispatch(ctx,initial) {
  const {config:c,journal:j,login,policy,contacts,store,now,save,local}=ctx;
  const {task}=initial;
  function acceptedDelivery(current) {
    if(!['in_progress','completed'].includes(current.status) || taskDigest(current)!==j.taskHash) return false;
    const accepted=current.history.findLast(h=>h.action==='accept');
    const route=current.history.findLast(h=>['assign','route','handoff'].includes(h.action));
    return route?.action==='route' && route.actorId===c.agentId && route.revision>j.initialRevision &&
      route.requestId===j.id+'-'+(route.revision-1) && route.assigneeId===current.assigneeId &&
      accepted?.actorId===route.assigneeId && accepted.assigneeId===current.assigneeId &&
      accepted.revision>route.revision && accepted.status==='in_progress';
  }
  if(task.status==='in_progress'||task.status==='completed') {
    requireThat(acceptedDelivery(task),'Assignment changed outside this delivery');
    return save('completed','delivery_accepted');
  }
  requireThat(task.status==='ready' && task.createdBy===c.agentId &&
    (!task.assigneeId || (task.routing?.requestedBy===c.agentId && task.routing.trustedOnly &&
      task.history.at(-1)?.requestId===j.id+'-'+(task.revision-1))),'Assignment changed outside this delivery');
  if(task.routing && now()<task.routing.acceptBy) {
    const waiting=await save('waiting','awaiting_acceptance');
    return ctx.monitorRun ? {...waiting,checkAt:task.routing.acceptBy} : waiting;
  }
  if(task.routing?.attempted.length>=c.maxAttempts)return save('held','delivery_budget');
  const revision=task.revision;
  // A builder can accept the exact previous delivery while a fallback route
  // is being staged. End the retry before another assignment can be selected.
  const acceptedDuringRetry=new Error('Delivery already accepted');
  const checked={
    repo:c.repo,
    async read() {
      const fresh=await store.read();
      const {task:current}=scoped(fresh.state,c,login);
      if(acceptedDelivery(current))throw acceptedDuringRetry;
      requireThat(digest(current)===digest(task),'Task changed during delegation');
      return fresh;
    },
    async write(state,sha,{beforeWrite}={}) {
      const guard=async()=>{
        requireThat(await store.verify()===login,'Active GitHub account changed');
        await local();
        await beforeWrite?.();
      };
      await guard();
      return store.write(state,sha,{beforeWrite:guard});
    },
  };
  const rootBox=new Mailbox(checked,login,now,policy,undefined,contacts);
  const args={agent_id:c.agentId,task_id:c.taskId,expected_revision:revision,request_id:j.id+'-'+revision,
    trusted_only:true,timeout_minutes:c.timeoutMinutes,max_attempts:c.maxAttempts,
    summary:'Route the scoped proposal to a trusted builder',next_steps:['Verify local authorization before accepting'],
    ...(c.roomId && {room_id:c.roomId})};
  try {
    const result=await roomTarget(rootBox,'route_task',args).routeTask(args);
    return result.routed?save('progress','routed'):save('waiting','no_trusted_builder');
  } catch(error) {
    if(error!==acceptedDuringRetry)throw error;
    return save('completed','delivery_accepted');
  }
}

function executionContext(options,job) {
  const {directory,env,store,now}=options;
  const {journal:j,file,stop}=job, c=j.config, login=j.login;
  const policy=async()=>validatePolicy(await localRecord(join(directory,'autonomy.json')),c.repo,login);
  const contacts=contactReader(c.repo,login,directory);
  const persist=()=>writeJSON(file,j);
  const save=async(status,reason,reportedHold=false)=>{
    j.status=status;
    j.reason=reason;
    if(reportedHold && reason==='awaiting_verdict')j.reportedReviewHold=reviewWaitKey(j);
    else delete j.reportedReviewHold;
    await persist();
    return view(j);
  };
  const local=async()=>{
    if(options.monitorRun!==undefined)await checkMonitor(directory,options.monitorRun);
    await options.checkChannel?.();
    requireThat(!await localRecord(stop) && now()<Date.parse(c.expiresAt),'Execution stopped or expired');
    const saved=await localRecord(join(directory,'mailbox-worker.json'));
    const config=await localRecord(join(directory,'config.json'));
    requireThat(store.repo===c.repo && (!config||config.repo===c.repo) &&
      (env.AGENT_MAILBOX_REPO || config?.repo)===c.repo && saved?.agentId===c.agentId,
      'Execution mailbox or worker changed');
    validateWorker(saved,c.repo,login);
    validateJob(c,saved);
    requireThat(digest((await active(directory))?.journal)===digest(j),'Local execution journal changed');
    const scope=await policy();
    requireThat(Date.parse(scope.expires_at)>now(),'Local policy expired');
    return scope;
  };
  // The reference is an immutable Git blob. Cache it for this step only,
  // never in the journal or mailbox. Always recheck grants on retries.
  const references=new Map();
  const guard=async (rootState,{committed=false}={})=>{
    const currentPolicy=await local();
    const {state,task,cycle}=scoped(rootState,c,login);
    requireThat(taskDigest(task)===j.taskHash && task.revision>=j.initialRevision,'Task purpose or revision changed');
    const book=contacts(c.agentId);
    if(c.role==='dispatcher')return {state,task,cycle};
    const reviewer=c.role==='reviewer';
    const peerId=reviewer?task.assigneeId:j.reviewerId;
    const {reviewerId}=authorizeExecution({state,actorId:c.agentId,login,task,policy:currentPolicy,
      book,now:now(),role:c.role,path:c.path,peerId,consultantId:c.consultation?.peerId});
    let expertId,evidenceStatus,nextExpert,trail,conversation;
    if(questionScope(c)) {
      if(reviewer)requireThat(task.assigneeId===j.initialAssignee,'Evidence requires the original builder');
      const scope={state,actorId:c.agentId,login,repo:c.repo,peerId:questionScope(c,j).peerId,
        path:c.path,book,now:now(),task};
      conversation=readConsultation(j,{state,task,cycle},now(),{committed});
      trail=conversation.trail;
      let sourcePath=c.investigation?.path,sourceHash=j.investigation?.sourceHash;
      if(j.investigation?.routes) {
        const routes=j.investigation.routes;
        const eligible=(r,addressed=false)=>eligibleExperts(scope,
          {path:r.path,capability:c.investigation.capability},currentPolicy,[r.peerId],{addressed}).length>0;
        const chosen=trail?.current.to??scope.peerId;
        const index=chosen ? routes.findIndex(r=>r.peerId===chosen) : routes.findIndex(r=>eligible(r));
        const route=routes[index];
        if(chosen || j.pending)requireThat(route && eligible(route,!!trail),'Source expert no longer authorized');
        if(route) {
          expertId=route.peerId;
          sourcePath=route.path;
          sourceHash=route.sourceHash;
        }
        if(trail && !trail.expired && !j.questions[0].answer) {
          const next=routes.findIndex((r,i)=>i>index && eligible(r));
          if(next!==-1)nextExpert=next;
        }
        if(trail?.expired)evidenceStatus='timed_out';
      } else if(c.investigation) {
        const peers=eligibleExperts(scope,c.investigation,currentPolicy,j.investigation.peers,
          {addressed:!!j.questions?.length});
        expertId=scope.peerId??peers[0];
        if(scope.peerId || j.pending)requireThat(peers.includes(expertId),'Source expert no longer authorized');
      } else {
        const authorize=reviewer ? authorizeEvidencePeer : authorizeConsultation;
        authorize(scope);
      }
      if(c.investigation && conversation.exchanges?.length) {
        try {
          if(!references.has(sourcePath))references.set(sourcePath,await readEvidence({project:c.project,base:c.base,path:sourcePath}));
          const reference=references.get(sourcePath);
          requireThat(reference.sha256===sourceHash,'Evidence source changed');
          evidenceStatus=evidenceOutcome(conversation.exchanges[0].answer,reference);
        } catch {
          throw Object.assign(new Error('Cannot verify the evidence against the approved source'),{code:'CONSULTATION_CONFLICT'});
        }
      }
      if(j.resolution)verifyDecision(j,rootState,{task,cycle},conversation,{committed});
    }
    if(cycle) {
      requireThat(cycle.reviewerId===reviewerId && cycle.builderId===task.assigneeId &&
        cycle.round>=1 && cycle.round<=cycle.maxRounds && cycle.maxRounds<=c.maxRounds &&
        cycle.submittedTaskRevision===task.revision,'Check exact cycle participants, budgets and revisions');
    }
    if(!reviewer && cycle?.phase==='changes_requested') {
      const grant=book.contacts.find(item=>item.peerId===reviewerId);
      requireThat(grant?.wake && grant.kinds.includes('revise_submission') &&
        grant.paths.some(p=>within(relativePath(c.path),p)),'Revision requires a revise_submission wake grant');
    }
    return {state,task,cycle,reviewerId,expertId,evidenceStatus,nextExpert,trail,conversation};
  };
  return {...options,journal:j,config:c,login,guard,local,contacts,policy,persist,save,
    spent:join(root(directory),j.id+'.decision-spent.json'),
    scope:state=>scoped(state,c,login),
    output:join(root(directory),j.id+'.approved.json')};
}

// This operation only verifies and saves private intent. It cannot run a
// provider or start a background listener. Share the normal job and inbox
// locks so an existing consumer cannot pick up a newly confirmed answer.
export async function resolveExecution(answer,confirm,options) {
  try { operatorAnswer(answer); } catch { throw decisionError('DECISION_INPUT'); }
  return saveIntent({answer},confirm,options);
}

export async function dismissExecution(confirm,options) {
  return saveIntent({kind:'dismiss'},confirm,options);
}

async function saveIntent(intent,confirm,options) {
  const {directory,env}=options;
  if(env.DEAD_DROP_TOOLS!==undefined)throw decisionError();
  return exclusive(directory,async()=>{
    const job=await active(directory);
    if(!job || !canResolve(job.journal))throw decisionError();
    await options.checkAlert?.();
    const j=job.journal;
    const ctx=executionContext(options,job);
    if(await localRecord(ctx.spent))throw decisionError();
    await checkMonitor(directory);
    const lock=await acquireListener(wakeDirectory(directory,j.config.roomId??undefined));
    try {
      await ctx.local();
      const preview=await previewDecision(ctx,intent);
      await checkMonitor(directory);
      await ctx.local();
      if(confirm===undefined)return preview;
      if(confirm!==preview.confirm)throw decisionError('DECISION_CHANGED');
      await options.checkAlert?.();
      j.resolution={...intent,confirm,nonce:randomUUID()};
      return await ctx.save('waiting','decision_recorded');
    } finally { await lock.release(); }
  });
}

export async function reconcileExecution(options) {
  const {directory,env,store}=options;
  requireThat(env.DEAD_DROP_TOOLS===undefined,'Restricted sessions cannot reconcile execution');
  return exclusive(directory,async()=>{
    const job=await active(directory);
    requireThat(job && canReconcile(job.journal),'Inspect the held proposal first');
    await options.checkAlert?.();
    const ctx=executionContext(options,job);
    await checkMonitor(directory);
    const lock=await acquireListener(wakeDirectory(directory,ctx.config.roomId??undefined));
    try {
      await ctx.local();
      requireThat(await store.verify()===ctx.login,'Account changed');
      const {state}=await store.read();
      await checkMonitor(directory);
      await options.checkAlert?.();
      return await reconcileProposal(ctx,state);
    } finally { await lock.release(); }
  });
}

async function advance(options,job) {
  const ctx=executionContext(options,job);
  const {journal:j,config:c,login,local,save,store,now}=ctx;
  const {stop}=job;
  if(terminal.has(j.status))return canResolve(j)||canReconcile(j)?executionStatus(options.directory,now()):view(j);
  if(await localRecord(stop))return save('stopped','operator_stop');
  if(now()>=Date.parse(c.expiresAt))return save('expired','deadline');
  if(j.pending?.stage==='dispatched')return save('held','unknown_provider_outcome');
  await local();
  requireThat(await store.verify()===login,'Active GitHub account changed');
  const {state}=await store.read();
  const snapshot=scoped(state,c,login);
  requireThat(taskDigest(snapshot.task)===j.taskHash,'Execution task changed');
  if(c.role==='dispatcher')return dispatch(ctx,snapshot);
  if(!snapshot.task.assigneeId && snapshot.task.status==='ready') {
    requireThat(!j.pending && !j.questions?.length,'Task reassigned during execution');
    return save('waiting','awaiting_assignment');
  }
  if(c.role==='reviewer' && !snapshot.cycle && ['ready','in_progress'].includes(snapshot.task.status)) {
    requireThat(!j.questions?.length && !j.pending && !j.cycleId,'Missing the active review');
    return save('waiting','awaiting_submission');
  }
  return runCycle(ctx,state,snapshot);
}

export async function executionStep(options) {
  requireThat(options.env.DEAD_DROP_TOOLS===undefined,'Restricted sessions cannot run execution');
  return exclusive(options.directory,async()=>{
    await checkMonitor(options.directory,options.monitorRun);
    const job=await active(options.directory);
    requireThat(job,'Authorize an execution plan first');
    if(options.watch) {
      const target=binding(job.journal);
      options.watch.target??=target;
      if(options.watch.target!==target)return {status:'stopped',reason:'plan_changed'};
    }
    const wasActive=!terminal.has(job.journal.status);
    let result;
    try { result=await advance(options,job); }
    catch(error) {
      // An interrupted transport can lose its response after publication.
      // Preserve the exact on-disk intent for an explicit receipt check.
      if(error?.uncertain===true || error?.status===0 || error?.status>=500 ||
        [408,429].includes(error?.status) || error?.retryAfterMs>0 ||
        /^(?:ENET|ECONN|EHOST|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|EPIPE|UND_ERR_)/.test(error?.code) ||
        /\b(?:network|timeout|timed out|socket hang up|fetch failed|failed to fetch|connection (?:reset|lost)|lost (?:response|receipt|acknowledgement)|(?:response|receipt) lost|github (?:api|unavailable|rate limit))\b/i.test(error?.message))throw error;
      if(await localRecord(job.stop))return {status:'stopped',reason:'operator_stop'};
      // advance() may have changed its local copy before a check failed.
      // Only change the status of the last durably persisted job.
      const fresh=await active(options.directory);
      requireThat(fresh?.file===job.file && binding(fresh.journal)===binding(job.journal),'Execution authorization changed');
      const saved=fresh.journal;
      if(terminal.has(saved.status))return view(saved);
      const expired=options.now()>=Date.parse(saved.config.expiresAt);
      saved.status=expired?'expired':'held';
      saved.reason=expired?'deadline':saved.pending?.stage==='dispatched'?'unknown_provider_outcome':
        error?.code==='CONSULTATION_CONFLICT'?'consultation_conflict':'operator_review_required';
      await writeJSON(fresh.file,saved);
      result=view(saved);
    }
    // The hold is already durable. Notification failures must never change
    // its reason or cause the model call or mailbox action to run again.
    if(wasActive && result.status==='held' && job.journal.config.consultation) {
      try {
        const {notifyExecutionHold}=await import('./execution-alerts.mjs');
        await notifyExecutionHold(options);
      } catch { /* The operator can still inspect the journal offline. */ }
    }
    return result;
  });
}
