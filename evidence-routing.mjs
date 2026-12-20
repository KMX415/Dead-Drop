import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isEvidenceRequest} from './evidence-source.mjs';
import {intactReviewRun} from './execution-store.mjs';

// A pickup or a closure changes delivery state, never the identity of a
// question. Use the same immutable fingerprint as ordinary consultations.
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function fingerprint(m) {
  return digest([m.id,m.sequence,m.createdAt,m.from,m.owner,m.to,m.kind,m.depth,m.replyTo,m.requestId,m.body]);
}
const uuid=id=>typeof id==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const time=n=>Number.isSafeInteger(n) && n>0;
function check(ok) {
  if(!ok)throw Object.assign(new Error('Check the evidence delivery chain before continuing.'),{code:'CONSULTATION_CONFLICT'});
}

// Keep the reserved message shape so older ordinary sessions ignore it.
// The domain-separated digest cannot match a legacy source request. Only
// commitments to the sources, not the alternate paths, go in the offer.
const key=(run,offer)=>run+'-ref-'+digest(['dd-source-offer-v1',offer]);
const source=(task,base,path,hash)=>digest([task,base,path,hash]);
export function firstOffer(j,peerId) {
  const {config:c,investigation:{routes}}=j;
  const index=routes.findIndex(r=>r.peerId===peerId);
  check(index>=0);
  return {taskId:c.taskId,deadline:Date.parse(c.expiresAt),timeoutMinutes:c.investigation.timeoutMinutes,
    capability:c.investigation.capability,
    routes:routes.map(r=>({peerId:r.peerId,source:source(c.taskId,c.base,r.path,r.sourceHash)})),
    index,prior:null};
}
export function offerKey(j,pending) {
  return key(pending.id,firstOffer(j,pending.expertId));
}
export function matchesOffer(evidence,q) {
  const offer=q?.evidenceOffer;
  const target=offer?.routes?.[offer.index];
  return !!evidence && !!target && isEvidenceRequest(q.requestId) &&
    offer.taskId===evidence.taskId && key(q.requestId.slice(0,36),offer)===q.requestId &&
    target.peerId===q.to && target.source===source(evidence.taskId,evidence.base,evidence.path,evidence.sourceHash);
}

const delivery=(q,a)=>digest([fingerprint(q),q.evidencePickup??null,a?fingerprint(a):null]);
const nextOffer=(q,a,reason,at,index)=>({...q.evidenceOffer,index,prior:digest([delivery(q,a),reason,at])});

function verifyDecline(q,a) {
  let body;
  try {body=JSON.parse(a.body);} catch {check(false);}
  check(body?.status==='no_excerpt');
  const {path,base,sha256,status}=body;
  const offer=q.evidenceOffer;
  check(a.body===JSON.stringify({path,base,sha256,status}) &&
    source(offer.taskId,base,path,sha256)===offer.routes[offer.index].source);
}

// Rebuild the chain from the immutable question receipt every time. A later
// attempt must be a child of either an unanswered expiry or an exact refusal.
// The reviewer additionally pins the first fingerprint and its local plan.
export function offerTrail(state,q,now) {
  check(isEvidenceRequest(q?.requestId) && time(now));
  const run=q.requestId.slice(0,36);
  const group=state.messages.filter(m=>m.from===q.from && m.requestId?.startsWith?.(run+'-ref-'));
  const root=group[0], first=root?.evidenceOffer;
  check(first && Array.isArray(first.routes) && first.routes.length>=group.length && first.routes.length<=3 &&
    uuid(first.taskId) && time(first.deadline) && Number.isInteger(first.timeoutMinutes) &&
    typeof first.capability==='string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(first.capability) &&
    first.timeoutMinutes>=1 && first.timeoutMinutes<=1440 && first.prior===null &&
    new Set(first.routes.map(r=>r?.peerId)).size===first.routes.length &&
    first.routes.every(r=>typeof r?.peerId==='string' && r.peerId!==q.from &&
      uuid(r.peerId.split('/')[1]) && typeof r.source==='string' && /^[a-f0-9]{64}$/.test(r.source)) &&
    group.some(m=>m.id===q.id && m.requestId===q.requestId));
  const {deadline,timeoutMinutes}=first;
  let expected=first,priorSequence=0,priorTime=0;
  for(const [i,item] of group.entries()) {
    const offer=item.evidenceOffer, next=group[i+1];
    check(offer && same(offer,expected) && Number.isInteger(offer.index) &&
      offer.routes[offer.index]?.peerId===item.to && key(run,offer)===item.requestId &&
      uuid(item.id) && item.owner===item.from.split('/')[0] && item.body===root.body &&
      item.kind==='question' && item.depth===0 && item.replyTo===null &&
      time(item.createdAt) && item.createdAt>=priorTime && item.createdAt<=now && item.createdAt<deadline &&
      time(item.sequence) && item.sequence>priorSequence &&
      state.messages.filter(m=>m.id===item.id || m.sequence===item.sequence).length===1 &&
      (same(item.acknowledgedBy,[]) || same(item.acknowledgedBy,[item.to])));
    const pickupBy=Math.min(deadline,item.createdAt+timeoutMinutes*60000);
    const pickup=item.evidencePickup,closed=item.evidenceClosed;
    if(pickup!==undefined)check(pickup && uuid(pickup.id) && pickup.by===item.to &&
      time(pickup.at) && pickup.at>=item.createdAt && pickup.at<pickupBy && pickup.at<=now+30000 &&
      same(pickup,{id:pickup.id,at:pickup.at,by:item.to}));
    const replies=state.messages.filter(m=>m.replyTo===item.id ||
      (m.from===item.to && m.requestId==='wake-reply-'+item.id));
    const [a]=replies;
    check(replies.length<=1);
    // Legacy pickups have no dispatch record. New ones can receive an
    // answer only after a listener has won the exclusive provider launch.
    if(item.evidenceDispatch!==undefined) {
      const {prepared,launch}=item.evidenceDispatch??{};
      check(pickup && typeof prepared==='string' && /^[a-f0-9]{64}$/.test(prepared) &&
        (launch===undefined ? !a && same(item.evidenceDispatch,{prepared}) :
          uuid(launch) && same(item.evidenceDispatch,{prepared,launch})));
    }
    if(a)check(pickup && uuid(a.id) && a.from===item.to && a.to===item.from &&
      a.owner===a.from.split('/')[0] && a.replyTo===item.id && a.kind==='answer' && a.depth===1 &&
      a.requestId==='wake-reply-'+item.id && time(a.sequence) && a.sequence>item.sequence &&
      time(a.createdAt) && a.createdAt>=pickup.at && a.createdAt<deadline &&
      same(item.acknowledgedBy,[item.to]) &&
      state.messages.filter(m=>m.id===a.id || m.sequence===a.sequence).length===1 &&
      !state.messages.some(m=>m.replyTo===a.id));
    if(!a)check(same(item.acknowledgedBy,[]));
    if(closed!==undefined) {
      check(closed && time(closed.at) && closed.at<=now && closed.at<deadline &&
        same(closed,{at:closed.at,reason:closed.reason,next:next?.requestId??null}));
      if(closed.reason==='timeout')check(!a && !pickup && closed.at>=pickupBy);
      else {
        check(closed.reason==='no_excerpt' && next && a && a.createdAt<=closed.at && same(a.acknowledgedBy,[item.from]));
        verifyDecline(item,a);
      }
    }
    if(!next)return {root,current:item,answer:a,deadline,pickupBy,attempts:group.length,
      proof:delivery(item,a),expired:!!closed};
    check(closed && next.evidenceOffer?.index>offer.index);
    expected=nextOffer(item,a,closed.reason,closed.at,next.evidenceOffer.index);
    priorSequence=a?.sequence??item.sequence;
    priorTime=closed.at;
  }
  check(false);
}

export function reviewerTrail(j,state,question,now) {
  const trail=offerTrail(state,question,now);
  check(trail.root.id===question.id && same(trail.root.evidenceOffer,firstOffer(j,question.to)));
  // A local copy of the question cannot stand in for its shared receipt.
  // Recheck even when the original expert never woke to perform this check.
  const record=j.questions?.[0]??j.pending;
  const runs=state.workerRuns?.filter(r=>r.agentId===j.config.agentId)??[];
  const ask=runs.find(r=>r.requestId===question.requestId.slice(0,36));
  check(ask?.status==='completed' && ask.summary==='Question sent to approved peer' &&
    ask.provider===j.config.provider && ask.startedAt<=question.createdAt && question.createdAt<=ask.finishedAt &&
    same(ask.evidence,[record.subject]) &&
    same(ask.resultEvidence,[digest({action:'ask',summary:question.body}),fingerprint(question)]) &&
    intactReviewRun(ask,runs,state.archivedWorkerRuns??[],0,now));
  return trail;
}

// Called inside the reviewer's conditional mailbox write. No provider or
// external request is made here. A conflict re-reads the pickup and answer.
export async function stageNextOffer(box,trail,at,index) {
  const {root,current,answer,pickupBy,deadline}=trail;
  check(!current.evidenceClosed && at<deadline && at>=current.createdAt);
  const reason=answer?'no_excerpt':'timeout';
  if(answer) {
    check(index!==undefined && at>=answer.createdAt && !answer.acknowledgedBy.length);
    verifyDecline(current,answer);
    await box.acknowledge({agent_id:root.from,message_id:answer.id},{evidenceQuestionId:current.id});
  }else check(at>=pickupBy && !current.evidencePickup);
  let next=null;
  if(index!==undefined) {
    const offer=nextOffer(current,answer,reason,at,index);
    const target=offer.routes[index];
    check(target && index>current.evidenceOffer.index);
    next=key(root.requestId.slice(0,36),offer);
    const question=await box.send({agent_id:root.from,to:target.peerId,kind:'question',body:root.body,request_id:next});
    question.evidenceOffer=offer;
  }
  current.evidenceClosed={reason,at,next};
}
