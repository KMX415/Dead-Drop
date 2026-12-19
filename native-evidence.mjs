import { eligibility, relativePath, within } from './coordination.mjs';
import { agreementsCover, checkDirectoryScope, directoryQuery } from './directory.mjs';
import { digest, requireThat, scoped, taskDigest } from './execution-plan.mjs';
import { fingerprint } from './execution-consult.mjs';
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
export function acceptsMessage(evidence, message) {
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
    acceptsMessage(config.evidence,q) && Number.isSafeInteger(q.sequence) && q.sequence > 0 &&
    Number.isSafeInteger(q.createdAt) && q.createdAt >= Date.parse(config.startsAt) && q.createdAt <= now &&
    state.messages.filter(m => m.id === q.id || m.sequence === q.sequence ||
      (m.from === reviewer && m.requestId === q.requestId)).length === 1,
  'Evidence question is stale, ambiguous or addressed to a different worker.');
  const runs = state.workerRuns?.filter(r => r.agentId === reviewer) ?? [];
  const subject = digest([task,cycle]);
  const matches = runs.filter(r => r.evidence?.[0] === subject);
  const [ask] = matches;
  const hash = fingerprint(q);
  requireThat(matches.length === 1 && ask.status === 'completed' && ask.summary === 'Question sent to approved peer' &&
    ask.requestId === q.requestId.slice(0,36) && ask.startedAt <= q.createdAt && q.createdAt <= ask.finishedAt &&
    ask.evidence.length === 1 && ask.resultEvidence?.length === 2 && ask.resultEvidence[1] === hash &&
    ask.resultEvidence[0] === digest({action:'ask',summary:q.body}) &&
    intactReviewRun(ask,runs,state.archivedWorkerRuns??[],latest.createdAt,now),
  'Check the reviewer’s completed evidence request receipt.');
  const binding = digest([subject,hash,ask]);
  requireThat(!turn.evidence || (turn.evidence.binding === binding && turn.evidence.question === hash),
    'The pending evidence request changed.');
  return {binding,question:hash};
}

// A reviewer may already have advanced the task after an uncertain send.
// Reconcile the committed pair only, without another model call or write.
export function checkSentEvidence(config,turn,state,q,a) {
  requireThat(q && fingerprint(q) === turn.evidence.question && q.acknowledgedBy.length === 1 &&
    q.acknowledgedBy[0] === config.agentId && uuid(a?.id) && a.owner === config.agentId.split('/')[0] && a.depth === 1 &&
    Number.isSafeInteger(a.createdAt) && a.createdAt >= q.createdAt && Number.isSafeInteger(a.sequence) &&
    a.from === config.agentId && a.to === q.from && a.kind === 'answer' &&
    a.replyTo === q.id && a.body === turn.payload.body && a.sequence > q.sequence &&
    state.messages.filter(m => m.replyTo === q.id || m.id === a.id || m.sequence === a.sequence).length === 1,
  'The committed citation or its original question changed.');
}
