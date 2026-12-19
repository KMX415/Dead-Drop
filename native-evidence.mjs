import { isDeepStrictEqual as same } from 'node:util';
import { randomUUID } from 'node:crypto';
import { eligibility, relativePath, within } from './coordination.mjs';
import { agreementsCover, checkDirectoryScope, directoryQuery } from './directory.mjs';
import { digest, requireThat, scoped, taskDigest } from './execution-plan.mjs';
import { fingerprint, matchesOffer, offerTrail } from './evidence-routing.mjs';
import { intactReviewRun } from './execution-store.mjs';
import { evidenceRequestId, isEvidenceRequest, readEvidence } from './evidence-source.mjs';

const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);

// A normal message grant does not authorize reading project material.
function scope(config, state, book, policy, now) {
  const {agentId, peers:[peer], evidence} = config;
  requireThat(!state.room && policy && policy.repo === config.repo, 'Evidence requires the original mailbox and a local review policy.');
  const path = state.tasks?.find(t => t.id === evidence.taskId)?.paths?.[0];
  const {task, cycle} = scoped(state,{taskId:evidence.taskId, path});
  const ids = [agentId, peer, task.assigneeId];
  ids.forEach(id => checkDirectoryScope(state,id));
  const {owner,profile} = state.agents[agentId];
  const reference = relativePath(evidence.path);
  const paths = [path, reference];
  requireThat(owner === policy.owner && new Set(ids).size === 3 && path !== reference &&
    ['ready','in_progress'].includes(task.status), 'Evidence requires a distinct expert, reviewer, assigned builder and reference file.');
  const taskHash = digest([taskDigest(task),task.assigneeId]);
  requireThat(!evidence.taskHash || evidence.taskHash === taskHash, 'The authorized evidence task changed.');
  const contact = book?.contacts.find(c => c.peerId === peer);
  requireThat(contact?.wake && contact.revokedAt === undefined && contact.expiresAt > now &&
    contact.kinds.includes('question') && paths.every(p => contact.paths.some(root => within(p,root))),
  'Evidence requires an active question contact with wake access to both the task and reference files.');
  requireThat(agreementsCover(state,owner,state.agents[peer].owner,directoryQuery(null,{kind:'review',paths}),now),
    'Both owners must allow review of the task and reference files.');
  requireThat(profile?.availability === 'available' && Number.isSafeInteger(profile.availableUntil) &&
    profile.availableUntil > now && profile.paths.some(root => within(reference,root)),
  'Report an available expert profile covering the reference file.');
  const review = {...task,kind:'review',paths,assigneeId:agentId,requiredCapabilities:[]};
  requireThat(eligibility(state,state.agents[agentId],review,policy,now,{contractSource:task}).allowed,
    'Check review policy, task deadline, limits and access to both the task and reference files.');
  return {task,cycle,taskHash};
}

export async function bindEvidence(config,state,book,policy,now) {
  const {taskHash} = scope(config,state,book,policy,now);
  const {sha256:sourceHash} = await readEvidence(config.evidence);
  return {taskHash,sourceHash};
}

// Never let an ordinary native session answer a reserved citation request,
// or let an unrelated question consume the one approved source lookup.
export function acceptsMessage(evidence, message, now=Date.now(), pickupId) {
  if (message?.evidenceClosed !== undefined) return false;
  if (message?.evidenceOffer !== undefined) {
    if (!matchesOffer(evidence,message)) return false;
    // Cheap filter only. Authenticate the entire offer chain before pickup.
    const {deadline,timeoutMinutes} = message.evidenceOffer;
    return now < deadline && (pickupId ? message.evidencePickup?.id === pickupId :
      message.evidencePickup === undefined && now < message.createdAt + timeoutMinutes * 60000);
  }
  if (message?.evidencePickup !== undefined) return false;
  const id = message?.requestId;
  return evidence ? isEvidenceRequest(id) &&
    id === evidenceRequestId(id.slice(0,36),evidence.taskId,evidence.base,evidence.path,evidence.sourceHash)
    : !isEvidenceRequest(id);
}

export async function pinnedEvidence(evidence) {
  const source = await readEvidence(evidence);
  requireThat(source.sha256 === evidence.sourceHash,'Evidence source changed. Inspect the approved local commit.');
  return source;
}

// The message and worker-run receipt were published in the same snapshot.
// Bind the exact submission, question and result across model and CAS retries.
export function checkEvidence(config,state,book,policy,now,turn) {
  const {task,cycle} = scope(config,state,book,policy,now);
  const reviewer = config.peers[0], latest = cycle?.history?.at(-1);
  requireThat(task.status === 'in_progress' && cycle?.phase === 'awaiting_review' &&
    cycle.reviewerId === reviewer && cycle.builderId === task.assigneeId &&
    cycle.submittedTaskRevision === task.revision && latest?.taskRevision === task.revision &&
    latest.round === cycle.round && latest.actorId === task.assigneeId &&
    latest.createdAt === cycle.updatedAt && ['submit','resubmit'].includes(latest.action),
  'Evidence requires the current submitted revision and authorized reviewer.');
  const q = state.messages.find(m => m.id === turn.id);
  requireThat(uuid(q?.id) && q.from === reviewer && q.to === config.agentId &&
    q.kind === 'question' && q.owner === state.agents[reviewer].owner && q.depth === 0 && q.replyTo === null &&
    acceptsMessage(config.evidence,q,now,turn.evidence?.pickup?.id) && Number.isSafeInteger(q.sequence) && q.sequence > 0 &&
    Number.isSafeInteger(q.createdAt) && q.createdAt >= Date.parse(config.startsAt) && q.createdAt <= now &&
    state.messages.filter(m => m.id === q.id || m.sequence === q.sequence ||
      (m.from === reviewer && m.requestId === q.requestId)).length === 1,
  'Evidence question is stale, ambiguous or addressed to a different worker.');
  const runs = state.workerRuns?.filter(r => r.agentId === reviewer) ?? [];
  const subject = digest([task,cycle]);
  const matches = runs.filter(r => r.evidence?.[0] === subject);
  const [ask] = matches;
  // The reviewer's one model turn authorized the original question. Each
  // replacement still has to prove its exact link to that first receipt.
  const trail = q.evidenceOffer && offerTrail(state,q,now);
  const root = trail?.root ?? q;
  const hash = fingerprint(q);
  if (trail) {
    const capabilities = state.agents[config.agentId].profile.capabilities;
    requireThat(Array.isArray(capabilities) && capabilities.includes(q.evidenceOffer.capability),
      'The expert no longer reports the required evidence capability.');
    requireThat(trail.current.id === q.id && !trail.expired && now < trail.deadline &&
      same(q.evidencePickup,turn.evidence?.pickup) && (q.evidencePickup || now < trail.pickupBy),
    'The evidence offer expired, moved or belongs to another pickup.');
  }
  requireThat(matches.length === 1 && ask.status === 'completed' && ask.summary === 'Question sent to approved peer' &&
    ask.requestId === root.requestId.slice(0,36) && ask.startedAt <= root.createdAt && root.createdAt <= ask.finishedAt &&
    ask.evidence.length === 1 && ask.resultEvidence?.length === 2 && ask.resultEvidence[1] === fingerprint(root) &&
    ask.resultEvidence[0] === digest({action:'ask',summary:q.body}) &&
    intactReviewRun(ask,runs,state.archivedWorkerRuns??[],latest.createdAt,now),
  'Check the reviewer’s completed evidence request receipt.');
  const record = {binding:digest([subject,hash,ask]), question:hash};
  if (trail) {
    record.deadline = trail.deadline;
    record.pickupBy = trail.pickupBy;
    if (q.evidencePickup) record.pickup = q.evidencePickup;
  }
  requireThat(!turn.evidence || same(turn.evidence,record),'The pending evidence request changed.');
  return record;
}

// A reviewer can retire only an unanswered, unclaimed offer. Compete for
// the same mailbox revision before incurring provider usage. A competing
// process with the same worker ID must never inherit this launch's pickup.
export async function reserveEvidence(store,turn,agentId,now,guard) {
  const id = randomUUID();
  for (let attempt = 0; attempt < 5; attempt++) {
    const {state,sha} = await store.read();
    const q = state.messages.find(m => m.id === turn.id);
    requireThat(q,'The original evidence question is missing.');
    if (q.evidenceClosed !== undefined || q.evidencePickup !== undefined || now() >= turn.evidence.pickupBy) return false;
    const pickup = {id,by:agentId,at:now()};
    if (pickup.at >= turn.evidence.pickupBy) return false;
    q.evidencePickup = {...pickup};
    const reserved = {...turn,evidence:{...turn.evidence,pickup}};
    const beforeWrite = async () => {
      await guard(state,reserved);
      requireThat(now() < turn.evidence.pickupBy,'The evidence pickup window closed.');
    };
    let failure, written;
    try {
      await beforeWrite();
      written = await store.write(state,sha,{beforeWrite});
    }
    catch (error) { failure = error; }
    // The write response may have been lost. Only a fresh read of our
    // precise reservation permits dispatch, even after a successful write.
    let observed = await store.read();
    // GitHub may briefly serve the exact pre-write revision. Retry only
    // that stale read, never the write or a read pinned to the returned
    // commit (which could hide a subsequent revocation or task change).
    const previous = sha?.head ?? sha;
    for (const delay of [200,400,800]) {
      if (!(written?.head || failure?.uncertain) || previous == null ||
          (observed.sha?.head ?? observed.sha) !== previous || now() >= turn.evidence.deadline) break;
      await new Promise(resolve=>setTimeout(resolve,delay));
      observed = await store.read();
    }
    const latest = observed.state;
    const original = latest.messages.find(m => m.id === turn.id);
    if (same(original?.evidencePickup,pickup)) {
      await guard(latest,reserved);
      turn.evidence = reserved.evidence;
      return true;
    }
    if (original?.evidenceClosed !== undefined || original?.evidencePickup !== undefined ||
        now() >= turn.evidence.pickupBy) return false;
    if (![409,422].includes(failure?.status) || attempt===4)
      throw failure ?? new Error('Could not verify the committed evidence pickup.');
  }
}

// A reviewer may already have advanced the task after an uncertain send.
// Reconcile the committed pair only, without another model call or write.
export function checkSentEvidence(config,turn,state,q,a) {
  if (turn.evidence.pickup || q?.evidenceOffer !== undefined) {
    // A refusal may already have triggered a new attempt. Reconcile only
    // this delivery, including its original pickup, without republishing.
    requireThat(matchesOffer(config.evidence,q) && turn.evidence.pickup &&
      same(q.evidencePickup,turn.evidence.pickup) && q.evidencePickup.by === config.agentId && uuid(q.evidencePickup.id) &&
      Number.isSafeInteger(q.evidencePickup.at) && q.evidencePickup.at >= q.createdAt &&
      q.evidencePickup.at < turn.evidence.pickupBy && q.evidenceOffer.deadline === turn.evidence.deadline &&
      a?.createdAt >= q.evidencePickup.at && a.createdAt < turn.evidence.deadline,
    'The committed evidence pickup changed.');
  }
  requireThat(q && fingerprint(q) === turn.evidence.question && q.acknowledgedBy.length === 1 &&
    q.acknowledgedBy[0] === config.agentId && uuid(a?.id) && a.owner === config.agentId.split('/')[0] && a.depth === 1 &&
    Number.isSafeInteger(a.createdAt) && a.createdAt >= q.createdAt && Number.isSafeInteger(a.sequence) &&
    a.from === config.agentId && a.to === q.from && a.kind === 'answer' &&
    a.replyTo === q.id && a.body === turn.payload.body && a.sequence > q.sequence &&
    state.messages.filter(m => m.replyTo === q.id || m.id === a.id || m.sequence === a.sequence).length === 1,
  'The committed citation or its original question changed.');
}
