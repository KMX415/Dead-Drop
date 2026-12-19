import {digest} from './execution-plan.mjs';
import {consultationText} from './execution-model.mjs';
import {evidenceRequestId} from './evidence-source.mjs';
import {fingerprint,firstOffer,offerKey,reviewerTrail} from './evidence-routing.mjs';
export {fingerprint};

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const conflict = () => { throw Object.assign(new Error('Check the original consultation and its linked answer.'),{code:'CONSULTATION_CONFLICT'}); };
const check = ok => { if (!ok) conflict(); };
const normalized = text => text.trim().replace(/\s+/g,' ').toLowerCase();
const questionKey = (j,pending) => j.investigation?.routes ? offerKey(j,pending) : j.investigation
  ? evidenceRequestId(pending.id,j.config.taskId,j.config.base,j.config.investigation.path,j.investigation.sourceHash)
  : pending.id+'-question';

// Builder questions precede submission. Reviewers may ask one different
// worker for a fact about one exact submission, once across all rounds.
export function questionScope(config,j) {
  if(config.investigation)return {peerId:j?.questions?.[0]?.peerId??j?.pending?.expertId,maxQuestions:1};
  return config.evidencePeer ? {peerId:config.evidencePeer,maxQuestions:1} : config.consultation;
}

function validate(messages,m,from,to,kind,parent,now) {
  check(m && typeof m.id==='string' && uuid.test(m.id) && m.from===from &&
    m.owner===from.split('/')[0] && m.to===to && m.kind===kind &&
    m.depth===(parent ? parent.depth+1 : 0) && m.replyTo===(parent?.id??null) &&
    Number.isSafeInteger(m.createdAt) && m.createdAt>=0 && m.createdAt<=now &&
    Number.isSafeInteger(m.sequence) && m.sequence>(parent?.sequence??0) &&
    (!parent || (m.createdAt>=parent.createdAt && messages.indexOf(m)>messages.indexOf(parent))) &&
    typeof m.requestId==='string' && m.requestId.trim()===m.requestId && m.requestId.length>0 && m.requestId.length<=120 &&
    messages.filter(x=>x.id===m.id || x.sequence===m.sequence || (x.from===from && x.requestId===m.requestId)).length===1 &&
    Array.isArray(m.acknowledgedBy) && (!m.acknowledgedBy.length ||
      (m.acknowledgedBy.length===1 && m.acknowledgedBy[0]===to)));
  try { consultationText(m.body,kind==='question'?500:4000); } catch { conflict(); }
}

// Read the task's own chain only. An unrelated answer is never a wake signal.
// On recovery, an already published worker receipt requires the matching ack.
export function readConsultation(j,{state,task,cycle},now,{committed=false}={}) {
  const {agentId}=j.config;
  const evidencePeer=j.config.role==='reviewer';
  const consultation=questionScope(j.config,j);
  if (!consultation) return;
  const {peerId,maxQuestions}=consultation;
  const trail=j.questions??[], exchanges=[], proof=[];
  check(Array.isArray(trail) && trail.length<=maxQuestions && trail.length<=j.turns);
  if(evidencePeer && trail.length) {
    const [entry]=trail;
    // A change request consumes the exchange. Never replay it to a fresh
    // review of a revised file, or restore the question budget.
    if(entry.answer) {
      check(Number.isInteger(entry.round) && entry.round>0 && entry.round<=j.round &&
        entry.cycleId===j.cycleId && cycle?.id===j.cycleId && !j.pending?.consultation);
      if(j.investigation?.routes) {
        const root=state.messages.find(m=>m.from===agentId && m.requestId===entry.requestId);
        check(root && fingerprint(root)===entry.question);
        const trail=reviewerTrail(j,state,root,now);
        check(trail.answer?.acknowledgedBy?.length===1 && trail.answer.acknowledgedBy[0]===agentId &&
          digest([trail.proof,null])===entry.answer);
        return {exchanges:[],trail};
      }
      return {exchanges:[]};
    }
    check(entry.round===j.round+1 && cycle?.id===entry.cycleId);
  }
  const {messages}=state;
  let lastAnswer, consume;
  for (const [index,record] of trail.entries()) {
    let question=messages.find(m=>m.from===agentId && m.requestId===record.requestId);
    validate(messages,question,agentId,peerId,'question',lastAnswer,now);
    check(fingerprint(question)===record.question);
    if (!record.answer) {
      // A published proposal or verdict changes the review. Only a
      // verified finish receipt can stand in for the pre-write snapshot.
      const advanced=committed && ['propose','approve','request_changes'].includes(j.pending.answer.action);
      check(index===trail.length-1 && (advanced ? record.subject===j.pending.subject :
        (evidencePeer ? cycle?.phase==='awaiting_review' : !cycle) && record.subject===digest([task,cycle])));
      if(evidencePeer && j.pending)check(record.proposal===j.pending.proposal);
    }
    if(j.investigation?.routes) {
      const trail=reviewerTrail(j,state,question,now);
      question=trail.current;
      const answer=trail.answer;
      // Keep one logical exchange even when delivery moves. The last
      // question commits to every earlier delivery and its resolution.
      if(!answer && !trail.expired) {
        check(!j.pending && !committed);
        return {waiting:true,trail,checkAt:question.evidencePickup ? undefined : trail.pickupBy};
      }
      if(answer) {
        validate(messages,answer,question.to,agentId,'answer',question,j.pending ? now : now+30000);
        check(Boolean(answer.acknowledgedBy.length)===committed);
        if(answer.createdAt>now)return {waiting:true,trail,checkAt:answer.createdAt};
        exchanges.push({question:question.body,answer:answer.body});
      }
      const answerHash=digest([trail.proof,question.evidenceClosed??null]);
      const binding=digest([[record.question,answerHash]]);
      if(j.pending)check(j.pending.consultation===binding);
      return {trail,binding,consume:committed?undefined:answer?.id,exchanges,lastAnswer:answer,answerHash};
    }
    const key='wake-reply-'+question.id;
    const matches=messages.filter(m=>m.replyTo===question.id || (m.from===peerId && m.requestId===key));
    if (!matches.length) {
      check(!record.answer && !j.pending);
      return {waiting:true};
    }
    check(matches.length===1);
    const [answer]=matches;
    // A peer's clock may be slightly ahead. Wait until local time catches
    // up before spending a turn. Never move the authorized deadline.
    const canWait=!record.answer && !j.pending;
    validate(messages,answer,peerId,agentId,'answer',question,canWait ? now+30000 : now);
    check(!answer.requestId.startsWith('wake-reply-') || answer.requestId===key);
    const hash=fingerprint(answer);
    if (record.answer) check(record.answer===hash);
    else consume=answer.id;
    check(Boolean(answer.acknowledgedBy.length)===Boolean(record.answer || committed));
    // Another consumer may have replied without acknowledging the answer.
    // Only the next recorded question (or its just-committed receipt) belongs here.
    const next=trail[index+1]?.requestId ??
      (committed && j.pending.answer.action==='ask' ? questionKey(j,j.pending) : undefined);
    const children=messages.filter(m=>m.replyTo===answer.id);
    check(next ? children.length===1 && children[0].from===agentId && children[0].requestId===next :
      children.length===0);
    if(answer.createdAt>now)return {waiting:true,checkAt:answer.createdAt};
    exchanges.push({question:question.body,answer:answer.body});
    proof.push([record.question,hash]);
    lastAnswer=answer;
  }
  // Keep the ordinary single-run reviewer receipt until a reply is used.
  const binding=evidencePeer && !proof.length ? undefined : digest(proof);
  if (j.pending) check(j.pending.consultation===binding);
  return {binding,consume,exchanges,lastAnswer,answerHash:proof.at(-1)?.[1]};
}

export function canAsk(j,cycle) {
  return withinQuestionScope(j,cycle) && j.turns+1<j.config.maxTurns;
}

function withinQuestionScope(j,cycle) {
  const scope=questionScope(j.config);
  return !!scope && !j.resolution && !j.decisionUsed && (j.questions?.length??0)<scope.maxQuestions &&
    (j.config.role==='reviewer' ? cycle?.phase==='awaiting_review' && cycle.reviewerId===j.config.agentId : !cycle);
}

// Called after the current turn is charged. A question always needs another
// authorized turn for the response. No question may bypass independent review.
export function askLimit(j,cycle,exchanges,summary) {
  if (!withinQuestionScope(j,cycle) || exchanges.length>=questionScope(j.config).maxQuestions ||
      j.turns>=j.config.maxTurns) return 'question_budget';
  if (exchanges.some(e=>normalized(e.question)===normalized(summary))) return 'repeated_question';
}

// Stage both the inbound receipt and any follow-up in the same snapshot as
// the run result and claim release. A CAS retry never calls a model.
export async function stageConsultation(j,scope,box,now) {
  const {agentId,role}=j.config;
  const consultation=questionScope(j.config,j);
  const {pending}=j;
  const {consume,answerHash,lastAnswer,exchanges,trail}=readConsultation(j,scope,now);
  if (consume) await box.acknowledge({agent_id:agentId,message_id:consume},
    trail ? {evidenceQuestionId:trail.current.id} : undefined);
  if(role==='reviewer' && pending.answer.action==='hold')return answerHash;
  if (pending.answer.action!=='ask') return;
  const body=pending.answer.summary;
  check(!askLimit(j,scope.cycle,exchanges,body));
  const request_id=questionKey(j,pending);
  check(!scope.state.messages.some(m=>m.from===agentId && m.requestId===request_id));
  const question=await box.send({agent_id:agentId,to:consultation.peerId,kind:'question',body,
    request_id,reply_to:lastAnswer?.id});
  if(j.investigation?.routes)question.evidenceOffer=firstOffer(j,question.to);
  return fingerprint(question);
}

export function reconcileConsultation(j,snapshot,run,now) {
  const {consume,answerHash,lastAnswer,exchanges}=readConsultation(j,snapshot,now,{committed:true});
  const pending=j.pending;
  if(j.config.role==='reviewer' && pending.answer.action==='hold')check(run.resultEvidence[1]===answerHash);
  if (consume || (j.investigation?.routes && answerHash)) j.questions.at(-1).answer=answerHash;
  if (pending.answer.action!=='ask') return;
  const {state,task,cycle}=snapshot, {agentId,role}=j.config;
  const consultation=questionScope(j.config,j);
  check(run.status==='completed' && pending.subject===digest([task,cycle]) &&
    !askLimit(j,cycle,exchanges,pending.answer.summary));
  const requestId=questionKey(j,pending);
  const question=state.messages.find(m=>m.from===agentId && m.requestId===requestId);
  validate(state.messages,question,agentId,consultation.peerId,'question',lastAnswer,now);
  if(j.investigation?.routes)reviewerTrail(j,state,question,now);
  check(question.body===pending.answer.summary && fingerprint(question)===run.resultEvidence[1]);
  j.questions??=[];
  j.questions.push({subject:pending.subject,requestId,question:fingerprint(question),
    ...(j.investigation && {peerId:consultation.peerId}),
    ...(role==='reviewer' && {round:cycle.round,cycleId:cycle.id,proposal:pending.proposal})});
}
