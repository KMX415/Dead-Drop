import {digest,requireThat,contentHash} from './execution-plan.mjs';
import {builderAdvice,decisionQuestion,operatorAnswer,promptFor} from './execution-model.mjs';
import {readSource} from './execution-files.mjs';
import {readConsultation} from './execution-consult.mjs';
import {runFor} from './execution-store.mjs';

const reasons=['provider_requested_decision','question_budget','repeated_question'];
export const resumedKey=j=>j.decisionReceipt.key+'-resolve';
export function decisionError(code='DECISION_UNAVAILABLE') {
  return Object.assign(new Error('Check the original held decision and its limits.'),{code});
}

// A text-only hold from an older release is inspectable but cannot be resumed.
// Bind the original remaining budget, reviewer and validation context to the
// shared blocked run. No operator answer exists at this point.
function holdProof(j,turn,reason,question,advice) {
  // Preserve existing receipts exactly when the builder offered no suggestion.
  return digest([advice?'dd-hold-v2':'dd-hold-v1',j.id,j.confirm,j.reviewerId,j.sourceHash,j.taskHash,j.initialRevision,
    j.initialAssignee,turn,j.round,j.retry,reason,question,...(advice?[advice]:[])]);
}
export function decisionEvidence(j,pending) {
  if(pending.answer.action!=='hold' || j.config.role!=='builder' || !j.config.consultation ||
    j.cycleId || j.round!==0 || j.resolution || j.decisionUsed || j.turns>=j.config.maxTurns)return;
  const {summary,limit}=pending.answer;
  try { decisionQuestion(summary); } catch { return; }
  return holdProof(j,j.turns,limit??'provider_requested_decision',summary,builderAdvice(pending.answer));
}

export function rememberDecision(j,pending,run) {
  j.decision=pending.answer.summary;
  const proof=decisionEvidence(j,pending);
  if(!proof || run.resultEvidence[1]!==proof)return;
  const advice=builderAdvice(pending.answer);
  j.decisionReceipt={key:pending.id,subject:pending.subject,consultation:pending.consultation,
    ...(advice?{advice}:{}),
    turn:j.turns,reason:pending.answer.limit??'provider_requested_decision',receiptHash:digest(run)};
}

export function canResolve(j) {
  if(!j.decisionReceipt)return false;
  try { decisionQuestion(j.decision); } catch { return false; }
  return j.status==='held' && reasons.includes(j.reason) && j.decisionReceipt?.reason===j.reason &&
    j.config.role==='builder' && !!j.config.consultation && !j.pending && !j.resolution &&
    !j.decisionUsed && !j.cycleId && !j.submitted && !j.approvedHash && j.round===0 &&
    j.turns===j.decisionReceipt.turn && j.turns>0 && j.turns<j.config.maxTurns;
}

export function canReconcile(j) {
  return j.status==='held' && j.reason==='operator_review_required' && j.config.role==='builder' &&
    !!j.config.consultation && !!j.decisionReceipt && !!j.resolution &&
    j.pending?.stage==='result' && j.pending.answer?.action==='propose';
}

// A dismissal has no answer. Keep the existing answer digest intact and
// never let an answer preview confirm a dismissal (or vice versa).
function confirmation(j,{kind,answer}) {
  return digest([kind==='dismiss'?'dd-dismiss-v1':'dd-resolve-v1',j.id,j.confirm,j.config,j.decisionReceipt,j.decision,j.reviewerId,
    j.sourceHash,j.taskHash,j.retry,j.questions,kind==='dismiss'?null:operatorAnswer(answer)]);
}

export function modelResolution(question,resolution) {
  if(resolution.kind==='dismiss') {
    requireThat(!Object.hasOwn(resolution,'answer'),'A dismissal cannot supply an answer');
    return {question,dismissed:true};
  }
  requireThat(!Object.hasOwn(resolution,'kind'),'Unknown decision mode');
  return {question,answer:operatorAnswer(resolution.answer)};
}

// Run on preview, confirmation, reservation, dispatch and publication. Room
// projections omit worker receipts, so always check runs on the root snapshot.
export function verifyDecision(j,root,{task,cycle},conversation,{committed=false}={}) {
  const h=j.decisionReceipt,c=j.config;
  const held=h && runFor(root,c,h.key);
  // A submitted proposal advances the task and creates its review in the same
  // write. Only a matching finished run can stand in for the earlier revision.
  const submitted=committed && j.pending.answer.action==='propose';
  requireThat(h && held?.status==='blocked' && held.revision===2 && held.provider===c.provider &&
    held.finishRequestId===h.key+'-finish' && digest(held)===h.receiptHash &&
    held.resultEvidence[1]===holdProof(j,h.turn,h.reason,j.decision,h.advice) &&
    h.subject===held.evidence[0] && h.subject===(submitted?j.pending.subject:digest([task,cycle])) &&
    h.consultation===held.evidence[1] && h.consultation===conversation?.binding &&
    !conversation.waiting && !conversation.consume && task.status==='in_progress' && (submitted?!!cycle:!cycle) &&
    !j.decisionUsed && !j.cycleId && !j.submitted && !j.approvedHash && j.round===0 &&
    reasons.includes(h.reason) && h.turn>0 && h.turn<c.maxTurns,'Check the original decision receipt');
  const key=resumedKey(j);
  const run=runFor(root,c,key);
  requireThat(!root.archivedWorkerRuns?.some(r=>r.agentId===c.agentId && [key,h.key].includes(r.requestId)) &&
    (committed ? run && run.status!=='running' :
      !run || (j.pending && run.status==='running' && run.evidence[2]===j.resolution?.nonce)),
    'Check the previous decision attempt');
  if(!j.resolution)return;
  const {confirm,nonce}=j.resolution;
  modelResolution(j.decision,j.resolution);
  const spent=j.pending && ['dispatched','result'].includes(j.pending.stage);
  requireThat(((j.reason==='decision_recorded' && j.status==='waiting') || (committed && canReconcile(j))) &&
    j.turns===h.turn+(spent?1:0) && confirm===confirmation(j,j.resolution) &&
    typeof nonce==='string' && /^[a-f0-9-]{36}$/.test(nonce) &&
    (!j.pending || (j.pending.id===key && j.pending.resolution===nonce && j.pending.subject===h.subject)),
    'Check the saved operator answer');
}

export async function previewDecision(ctx,intent) {
  const {journal:j,config:c,store,now}=ctx;
  const source=await readSource(c);
  requireThat(contentHash(source)===j.sourceHash,'Pinned source changed');
  requireThat(await store.verify()===j.login,'Account changed');
  const {state:root}=await store.read();
  const snapshot=await ctx.guard(root);
  const {task,reviewerId}=snapshot;
  requireThat(j.reviewerId && reviewerId===j.reviewerId,'Check the original reviewer');
  const conversation=readConsultation(j,snapshot,now());
  verifyDecision(j,root,snapshot,conversation);
  // Check exactly what the next builder call can receive before saving intent.
  promptFor({role:'builder',path:c.path,source,task,checks:c.checks,candidate:j.retry?.content,
    feedback:j.retry?.summary,consultation:{canAsk:false,exchanges:conversation.exchanges},
    operatorDecision:modelResolution(j.decision,intent)});
  return {role:c.role,repo:c.repo,taskId:c.taskId,roomId:c.roomId,path:c.path,base:c.base,
    provider:c.provider,reviewerId,reason:j.reason,untrustedSummary:j.decision,...intent,
    remainingTurns:c.maxTurns-j.turns,expiresAt:c.expiresAt,confirm:confirmation(j,intent),
    notice:intent.kind==='dismiss'?
      'No answer or approval. On the next turn the builder will use its judgment within the original limits or explain why it must stop. Confirmation alone does not start a listener.':
      'Only the next builder turn receives the clarification. The private mailbox and reviewer receive the proposed file, which may include your answer. Confirmation does not start a listener, change permissions or approve work.'};
}
