import {randomUUID} from 'node:crypto';
import {localRecord,saveNew} from './worker-state.mjs';
import {digest,contentHash,packet,submission,requireThat} from './execution-plan.mjs';
import {validateCandidate,readSource} from './execution-files.mjs';
import {promptFor,requestChange} from './execution-model.mjs';
import {publish,reserve,verifyLease,runFor,receipt,finish,reviewerReportedHold,holdSummary} from './execution-store.mjs';
import {askLimit,canAsk,questionScope,readConsultation,reconcileConsultation,stageConsultation} from './execution-consult.mjs';
import {decisionEvidence,modelResolution,rememberDecision,resumedKey,verifyDecision} from './execution-resolution.mjs';
import {offerTrail,stageNextOffer} from './evidence-routing.mjs';

const subject=({task,cycle})=>digest([task,cycle]);
function restrict(ctx,snapshot,lease=false) {
  return {...ctx,guard:async root=>{
    const checked=await ctx.guard(root);
    requireThat(subject(checked)===subject(snapshot),'Task or review changed. Inspect the pending step.');
    if(lease)verifyLease(root,ctx.config,ctx.journal.pending,ctx.now());
    return checked;
  }};
}
async function verifiedSource(ctx) {
  const source=await readSource(ctx.config);
  requireThat(contentHash(source)===ctx.journal.sourceHash,'Pinned source changed');
  return source;
}
function approved(c,j,task,cycle) {
  const proposal=submission(c,j,task,cycle);
  const verdict=cycle.history.at(-1);
  requireThat(cycle.phase==='approved' && cycle.id===j.cycleId && proposal.id===j.submitted &&
    cycle.round===j.round && cycle.reviewerId===j.reviewerId && verdict.action==='approve' &&
    verdict.round===cycle.round && verdict.actorId===j.reviewerId && verdict.taskRevision===task.revision &&
    digest(verdict.artifacts)===digest(['checked:'+proposal.id]),'Approval does not verify the exact last proposal');
  return proposal;
}
async function complete(ctx,snapshot,recovered=false) {
  const {config:c,journal:j,save,output}=ctx;
  const {task,cycle}=snapshot;
  // The terminal task is one revision later than the reviewed proposal.
  const proposal=approved(c,j,recovered?{...task,revision:task.revision-1}:task,cycle);
  await verifiedSource(ctx);
  requireThat((await validateCandidate(c,proposal.content)).passed,'Approved proposal failed local revalidation');
  const key=j.id+'-complete';
  if(recovered) {
    const last=task.history.at(-1);
    requireThat(last?.requestId===key && last.action==='complete' && last.actorId===c.agentId &&
      last.artifacts?.[0]===proposal.id,'Task completed outside this execution');
  } else {
    await publish(restrict(ctx,snapshot),({box})=>box.updateTask({agent_id:c.agentId,task_id:c.taskId,
      action:'complete',expected_revision:task.revision,request_id:key,
      summary:'Proposal independently reviewed and validated. Project checkout unchanged.',
      artifacts:[proposal.id,'sha256:'+proposal.sha]}));
  }
  const result={base:c.base,path:c.path,sha256:proposal.sha,content:proposal.content};
  const previous=await localRecord(output);
  if(previous)requireThat(digest(previous)===digest(result),'Local approved output changed');
  else await saveNew(output,result);
  j.approvedHash=proposal.sha;
  return save('completed','proposal_approved');
}

// Persist the response before a mailbox mutation. If the response to that
// mutation is lost, its worker receipt identifies the exact effect.
async function reconcile(ctx,snapshot,root) {
  const {journal:j,save,config:c}=ctx;
  const pending=j.pending;
  const run=runFor(root,c,pending.id);
  receipt(run,pending);
  const answer=pending.answer;
  const {cycle}=snapshot;
  if(j.resolution) {
    const conversation=readConsultation(j,snapshot,ctx.now(),{committed:true});
    verifyDecision(j,root,snapshot,conversation,{committed:true});
  }
  if(questionScope(c))reconcileConsultation(j,snapshot,run,ctx.now());
  if(j.resolution) {
    // Retain the local answer only until this exact turn is reconciled.
    j.decisionUsed=true;
    if(j.resolution.kind==='dismiss')j.decisionDismissed=true;
    delete j.resolution;
    delete j.decisionReceipt;
    delete j.decision;
  }
  delete j.pending;
  if(answer.action==='ask') {
    const waiting=await save('waiting','awaiting_answer');
    // Recovering a committed question may not change the mailbox head.
    // Arm the first pickup timer even when the write response was lost.
    if(!ctx.monitorRun || !j.investigation?.routes)return waiting;
    const conversation=readConsultation(j,snapshot,ctx.now());
    return {...waiting,checkAt:conversation.checkAt??ctx.now()+1000};
  }
  if(answer.action==='hold') {
    if(c.consultation)rememberDecision(j,pending,run);
    else if(c.role==='reviewer')j.decision=answer.summary; // Local explanation only, no resolution receipt.
    return save('held',answer.limit??'provider_requested_decision');
  }
  if(answer.action==='retry') {
    j.retry=answer;
    return j.turns>=c.maxTurns?save('held','validation_budget'):save('progress','repair_validation');
  }
  const record=cycle?.history.find(h=>h.requestId===pending.id+'-review' && h.actorId===c.agentId);
  const initial=cycle?.requestId===pending.id+'-review' && cycle.builderId===c.agentId;
  requireThat(initial || record,'Missing exact review receipt');
  delete j.retry;
  j.cycleId=cycle.id;
  j.round=initial?1:record.round;
  if(answer.action==='propose') {
    const expected=packet(c,j,answer.content,j.round);
    requireThat(digest((initial?cycle.history[0]:record).artifacts)===digest(expected.artifacts),'Submission receipt changed');
    j.submitted=expected.id;
    return save('progress','review_requested');
  }
  requireThat(record.action===answer.action && record.summary===answer.summary.trim() &&
    digest(record.artifacts)===digest(['checked:'+pending.proposal]),'Verdict receipt changed');
  if(answer.action==='approve')return save('completed','review_approved');
  // Fresh provider sessions have no previous conversation. Pin only this
  // reviewer's own recorded correction for the next round.
  j.reviewDigest=digest([cycle.id,record]);
  return cycle.phase==='exhausted'?save('held','review_budget'):save('progress','changes_requested');
}

async function deliver(ctx,snapshot) {
  const {config:c,journal:j}=ctx;
  const {task,cycle}=snapshot;
  const pending=j.pending,answer=pending.answer;
  requireThat(pending.subject===subject(snapshot) && pending.answerHash===digest(answer),'Pending result changed');
  const builder=c.role==='builder';
  const retry=answer.action==='retry', hold=answer.action==='hold';
  const ask=answer.action==='ask';
  requireThat(!ask || questionScope(c),'Unexpected consultation');
  if(!retry && !hold && !ask) {
    const content=builder?answer.content:submission(c,j,task,cycle).content;
    requireThat((await validateCandidate(c,content)).passed,'Candidate did not pass independent checks');
  }
  const guarded=restrict(ctx,snapshot,true);
  if(ask && c.investigation && !pending.expertId) {
    // The model result is already durable. A failed refresh can retry it
    // without another turn. Pin the recipient before the first write.
    const fresh=await guarded.guard((await ctx.store.read()).state);
    pending.expertId=fresh.expertId;
    await ctx.persist();
  }
  const head=await publish(guarded,async({original,root,box})=>{
    const run=verifyLease(original,c,pending,ctx.now());
    const exchangeHash=questionScope(c) ? await stageConsultation(j,ctx.scope(original),box,ctx.now()) : undefined;
    if(!retry && !hold && !ask) {
      const request_id=pending.id+'-review';
      const common={agent_id:c.agentId,request_id,summary:answer.summary};
      if(builder) {
        requireThat(answer.action==='propose','Expected proposal');
        const proposal=packet(c,j,answer.content,(cycle?.round??0)+1);
        const changed=await box.updateTask({agent_id:c.agentId,task_id:c.taskId,action:'progress',
          expected_revision:task.revision,request_id:pending.id+'-progress',summary:'Scoped candidate passed local checks',
          artifacts:[proposal.id]});
        const submit={...common,expected_task_revision:changed.revision,artifacts:proposal.artifacts};
        if(!cycle)await box.startReviewCycle({...submit,reviewer_id:j.reviewerId,task_id:c.taskId,max_rounds:c.maxRounds});
        else await box.advanceReviewCycle({...submit,cycle_id:cycle.id,expected_revision:cycle.revision,action:'resubmit'});
      } else {
        requireThat(['approve','request_changes'].includes(answer.action) &&
          pending.proposal===submission(c,j,task,cycle).id,'Wrong reviewer result');
        await box.advanceReviewCycle({...common,cycle_id:cycle.id,expected_revision:cycle.revision,
          expected_task_revision:task.revision,action:answer.action,artifacts:['checked:'+pending.proposal]});
      }
    }
    await finish(root,c,pending,run,hold?'blocked':retry?'failed':'completed',
      hold?holdSummary:retry?'Local checks failed':ask?'Question sent to approved peer':'Review transition recorded',
      exchangeHash??decisionEvidence(j,pending));
  },{returnHead:true});
  // A branch read may still show the reservation, or a later review.
  // Verify our own write first. The next step reads current state again.
  const {state}=await ctx.store.read(head);
  return reconcile(ctx,ctx.scope(state),state);
}

// Explicit recovery only. Never enter deliver(), reserve a turn or redispatch.
export async function reconcileProposal(ctx,root) {
  const {journal:j,config:c}=ctx;
  const {pending}=j;
  const snapshot=await ctx.guard(root,{committed:true});
  const {task,cycle}=snapshot;
  const progress=task.history.at(-1);
  const spent=await localRecord(ctx.spent);
  requireThat(spent?.requestId===pending.id && pending.answerHash===digest(pending.answer) &&
    cycle?.requestId===pending.id+'-review' && cycle.round===1 &&
    ['awaiting_review','changes_requested','approved'].includes(cycle.phase) &&
    cycle.history[0].action==='submit' && cycle.history[0].summary===pending.answer.summary &&
    task.assigneeId===c.agentId && progress?.actorId===c.agentId &&
    progress.requestId===pending.id+'-progress' && progress.revision===task.revision &&
    progress.action==='progress' && digest(progress.artifacts)===digest([submission(c,j,task,cycle).id]),
    'Check the submitted proposal and its review');
  await verifiedSource(ctx);
  await ctx.local();
  return reconcile(ctx,snapshot,root);
}

function priorCorrection(c,j,task,cycle) {
  if(c.role!=='reviewer')return;
  const current=cycle.history.at(-1);
  requireThat(current?.actorId===cycle.builderId && current.round===cycle.round &&
    current.taskRevision===task.revision && cycle.round===j.round+1,'Unexpected review sequence');
  if(cycle.round===1) {
    requireThat(current.action==='submit' && cycle.history.length===1,'Expected first submission');
    return;
  }
  const prior=cycle.history.at(-2);
  requireThat(current.action==='resubmit' && cycle.id===j.cycleId && prior?.action==='request_changes' &&
    prior.actorId===c.agentId && prior.round===j.round && prior.taskRevision===task.revision-1 &&
    digest([cycle.id,prior])===j.reviewDigest,'Previous review does not match the local receipt');
  const checked=submission(c,j,{revision:prior.taskRevision},{
    ...cycle,history:cycle.history.slice(0,-2),round:prior.round,submittedTaskRevision:prior.taskRevision,
  });
  requireThat(digest(prior.artifacts)===digest(['checked:'+checked.id]),'Previous proposal changed');
  return {round:prior.round,action:prior.action,summary:prior.summary};
}

async function modelTurn(ctx,snapshot,previous,previousReview,consultation) {
  const {config:c,journal:j,now,persist,store,save}=ctx;
  const pending=j.pending;
  const guarded=restrict(ctx,snapshot,true);
  const {task}=snapshot;
  const source=await verifiedSource(ctx);
  if(previous && !(await validateCandidate(c,previous.content)).passed)return save('held','invalid_submission');
  const feedback=snapshot.cycle?.phase==='changes_requested'?snapshot.cycle.history.at(-1).summary:undefined;
  const input={role:c.role,path:c.path,source,task,previousReview,candidate:j.retry?.content??previous?.content,
    ...(c.role==='reviewer' ? {reviewEvidence:consultation} : {consultation}),
    ...(j.resolution && {operatorDecision:modelResolution(j.decision,j.resolution)}),
    feedback:j.retry?.summary??feedback,checks:c.checks};
  // A new candidate or review may contain rejected data even after a safe plan.
  // Check the complete prompt before starting a shared run or acquiring a claim.
  try { promptFor(input); }
  catch { return save('held','invalid_provider_input'); }
  const lease=await reserve(restrict(ctx,snapshot),pending);
  const timeoutMs=Math.min(120000,lease.leaseUntil-now(),Date.parse(c.expiresAt)-now());
  const abort=new AbortController();
  let timer,checking,preflightError;
  const beforeDispatch=async()=>{
    let latest;
    try {
      requireThat(await store.verify()===ctx.login,'Account changed before dispatch');
      latest=(await store.read()).state;
      await guarded.guard(latest);
    } catch (error) {
      // The provider boundary redacts guard errors. Keep our own read failure
      // for the engine to classify without trusting an error from the model.
      preflightError=error;
      throw error;
    }
    ctx.reservedState=latest;
    requireThat(pending.stage==='prepared' && j.turns<c.maxTurns,'Turn already spent');
    pending.stage='dispatched';
    j.turns++;
    await persist();
    // A restored prepared journal must not reuse a still-running lease after
    // a provider was dispatched. The marker contains no clarification text.
    if(j.resolution)await saveNew(ctx.spent,{requestId:pending.id},{beforePublish:ctx.local});
    // The guard compares the in-memory journal with disk. Start only once
    // the dispatch is durable and finish any in-flight check before saving
    // the result, so it cannot mistake our own transition for an edit.
    timer=setInterval(()=>{
      checking??=guarded.guard(latest).catch(()=>abort.abort()).finally(()=>{checking=undefined;});
    },1000);
    timer.unref();
  };
  let answer;
  try {
    answer=await requestChange({...input,provider:c.provider,
      signal:abort.signal,timeoutMs,invoke:ctx.invoke,cliDirectory:ctx.cliDirectory,beforeDispatch});
  } catch (error) {
    if(error?.code==='DISPATCH_BLOCKED' && preflightError)throw preflightError;
    throw error;
  } finally {
    clearInterval(timer);
    await checking;
  }
  requireThat(!abort.signal.aborted && pending.stage==='dispatched','Dispatch interrupted');
  await guarded.guard(ctx.reservedState);
  if(answer.action==='ask') {
    const limit=askLimit(j,snapshot.cycle,consultation.exchanges,answer.summary);
    if(limit)answer={action:'hold',limit,summary:answer.summary};
    else if(c.investigation)answer={action:'ask',summary:answer.summary};
  }
  if(answer.action==='propose') {
    // Never relay the model's free-form summary of a private clarification.
    // The candidate itself still goes to the reviewer and the mailbox.
    if(j.resolution)answer.summary='Submitted the checked proposal for independent review.';
    const {failures}=await validateCandidate(c,answer.content);
    if(answer.content===source)failures.push('File did not change');
    if(failures.length)answer={action:'retry',content:answer.content,summary:failures.join('. ').slice(0,500)};
  }
  pending.answer=answer;
  pending.answerHash=digest(answer);
  pending.stage='result';
  // A failed GitHub check must not erase a validated response. An explicit
  // retry rechecks the account, task and lease before publishing this result.
  await persist();
  requireThat(await store.verify()===ctx.login,'Account changed during provider turn');
  return deliver(ctx,snapshot);
}

function recoveryDue({trail,evidenceStatus,nextExpert},now) {
  if(!trail || trail.expired)return false;
  if(trail.answer)return evidenceStatus==='unavailable' && nextExpert!==undefined;
  return !trail.current.evidencePickup && now>=trail.pickupBy;
}

// Serialise the handoff against a native pickup on the same mailbox head.
// An intervening pickup wins, even if the reviewer first saw a timeout.
async function recoverOffer(ctx,snapshot,checked) {
  const scoped=restrict(ctx,snapshot);
  let selected;
  const guarded={...scoped,guard:async state=>{
    const live=await scoped.guard(state);
    if(selected?.state===state)requireThat(live.nextExpert===selected.next,'Evidence route changed');
    return live;
  }};
  const head=await publish(guarded,async({original,box})=>{
    const live=await scoped.guard(original);
    const at=ctx.now();
    if(live.trail?.current.id!==checked.trail.current.id || !recoveryDue(live,at))return;
    selected={state:original,next:live.nextExpert};
    const {state}=await box.store.read();
    const question=state.messages.find(m=>m.id===live.trail.current.id);
    await stageNextOffer(box,offerTrail(state,question,at),at,live.nextExpert);
  },{returnHead:true});
  const {state}=await ctx.store.read(head);
  const updated=await scoped.guard(state);
  if(updated.trail.expired)return runCycle(ctx,state,ctx.scope(state));
  const waiting=await ctx.save('waiting','awaiting_answer');
  if(!ctx.monitorRun)return waiting;
  const {answer,current,pickupBy}=updated.trail;
  if(answer || current.id===checked.trail.current.id)return {...waiting,checkAt:ctx.now()+1000};
  return current.evidencePickup ? waiting : {...waiting,checkAt:pickupBy};
}

export async function runCycle(ctx,root,snapshot) {
  const {config:c,journal:j,save,persist}=ctx;
  const {task,cycle}=snapshot;
  const builder=c.role==='builder';
  if(j.pending?.stage==='result') {
    const run=runFor(root,c,j.pending.id);
    if(run && run.status!=='running')return reconcile(ctx,snapshot,root);
    return deliver(ctx,snapshot);
  }
  if(builder && task.status==='completed' && j.submitted)return complete(ctx,snapshot,true);
  if(cycle && ['cancelled','exhausted'].includes(cycle.phase))return save('held','review_'+cycle.phase);
  if(!['ready','in_progress'].includes(task.status))return save('held','task_unavailable');
  const checked=await ctx.guard(root);
  const {reviewerId,expertId,evidenceStatus}=checked;
  if(!reviewerId)return save('waiting','no_trusted_reviewer');
  if(builder && !j.reviewerId) {
    j.reviewerId=reviewerId;
    await persist();
  }
  if(j.cycleId)requireThat(cycle?.id===j.cycleId,'Missing or replaced review');
  if(builder && task.status==='ready') {
    requireThat(!cycle && !j.pending,'Unexpected task reset');
    await publish(restrict(ctx,snapshot),({box})=>box.updateTask({agent_id:c.agentId,task_id:c.taskId,
      action:'accept',expected_revision:task.revision,request_id:j.id+'-accept',summary:'Accepted isolated proposal work'}));
    return save('progress','accepted');
  }
  if(builder && cycle?.phase==='approved')return complete(ctx,snapshot);
  if(builder && cycle?.phase==='awaiting_review') {
    // A receipt is optional. Never spend a turn or change the review outcome
    // because one is missing, ambiguous, stale or malformed.
    const last=Array.isArray(cycle.history) && cycle.history.at(-1);
    const reported=cycle.id===j.cycleId && cycle.round===j.round && cycle.reviewerId===j.reviewerId &&
      cycle.builderId===c.agentId && ['submit','resubmit'].includes(last?.action) &&
      reviewerReportedHold(root,j.reviewerId,subject(snapshot),last.createdAt,ctx.now());
    let matched=false;
    if(reported) {
      try { matched=submission(c,j,task,cycle).id===j.submitted; }
      catch { /* An unverifiable proposal cannot identify this wait. */ }
    }
    return save('waiting','awaiting_verdict',matched);
  }
  if(!builder && cycle?.phase==='changes_requested')return save('waiting','awaiting_revision');
  if(!builder && cycle?.phase!=='awaiting_review')return save('held','unexpected_review_phase');
  if(c.investigation && !expertId)return save('waiting','no_trusted_expert');
  const previous=cycle?submission(c,j,task,cycle):undefined;
  if(builder && cycle) {
    const verdict=cycle.history.at(-1);
    requireThat(cycle.phase==='changes_requested' && j.submitted===previous.id && cycle.round===j.round &&
      verdict.action==='request_changes' && verdict.actorId===j.reviewerId &&
      verdict.taskRevision===task.revision && verdict.round===j.round &&
      digest(verdict.artifacts)===digest(['checked:'+previous.id]),'Wrong feedback for the current proposal');
  }
  if(j.turns>=c.maxTurns)return save('held','turn_budget');
  const previousReview=priorCorrection(c,j,task,cycle);
  // Use the exact exchange classified by guard. A clock tick must not turn
  // a future-dated reply into an unchecked model input.
  const {conversation}=checked;
  if(!j.pending && !j.questions?.[0]?.answer && recoveryDue(checked,ctx.now()))
    return recoverOffer(ctx,snapshot,checked);
  if(conversation?.waiting) {
    const waiting=await save('waiting','awaiting_answer');
    return ctx.monitorRun && conversation.checkAt ? {...waiting,checkAt:conversation.checkAt} : waiting;
  }
  const consultation=conversation && {canAsk:canAsk(j,cycle),exchanges:conversation.exchanges};
  const version=subject(snapshot);
  if(j.pending)requireThat(j.pending.subject===version && j.pending.stage==='prepared','Check the interrupted turn');
  else {
    j.pending={stage:'prepared',id:j.resolution?resumedKey(j):randomUUID(),subject:version,proposal:previous?.id,
      ...(j.resolution && {resolution:j.resolution.nonce}),
      ...(conversation?.binding && {consultation:conversation.binding})};
    await persist();
  }
  if(evidenceStatus==='unavailable' || evidenceStatus==='timed_out') {
    // Publish the ordinary blocked review receipt and acknowledge any
    // refusal atomically. No provider call or model turn is needed.
    const pending=j.pending;
    await reserve(restrict(ctx,snapshot),pending);
    pending.answer=evidenceStatus==='timed_out'
      ? {action:'hold',limit:'evidence_timeout',summary:'No remaining approved expert picked up the question in time.'}
      : {action:'hold',limit:'no_supporting_excerpt',summary:'The expert found no supporting excerpt in the approved reference.'};
    pending.answerHash=digest(pending.answer);
    pending.stage='result';
    await persist();
    return deliver(ctx,snapshot);
  }
  return modelTurn(ctx,snapshot,previous,previousReview,consultation);
}
