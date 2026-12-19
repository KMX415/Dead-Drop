import { isDeepStrictEqual } from 'node:util';
import { validateRepo, validateWorker } from './config.mjs';
import { eligibility, relativePath, validatePolicy, within } from './coordination.mjs';
import { agreementsCover, checkDirectoryScope, checkSelectedDelegate, directoryQuery, trustedCandidates } from './directory.mjs';

function requireAccess(condition, message) {
  if (!condition) throw new Error(message);
}

function registered(state, id, repo) {
  const worker = typeof id === 'string' && Object.hasOwn(state.agents,id) && state.agents[id];
  requireAccess(worker && worker.id === id && /^[\w-]+$/.test(worker.owner) &&
    (!state.room || state.room.participantIds.includes(id)), 'Execution requires exact registered participants');
  validateWorker({agentId:id,login:worker.owner,repo},repo,worker.owner);
  return worker;
}

function checkTaskScope(state, task, path, now) {
  const current = state.tasks?.filter(t => t.id === task?.id);
  requireAccess(task?.id && current?.length === 1 && isDeepStrictEqual(current[0],task),
    'Execution requires one exact current task from this mailbox or room');
  requireAccess(['ready','in_progress'].includes(task.status) && task.assigneeId &&
    ['implementation','testing','documentation'].includes(task.kind), 'Execution requires assigned ready or in-progress work of a supported kind');
  requireAccess(!['goalId','negotiationId','contractId','contractDigest','decisionReceipts',
    'lessonIds','lessons','lessonDecisions','lessonRetryReceipts'].some(key => Object.hasOwn(task,key)) &&
    !(state.decisions ?? []).some(d => d.blockedTaskIds.includes(task.id)),
  'Execution supports plain tasks only. Goals, negotiations, contracts, decisions and lessons need separate handling.');
  requireAccess(Array.isArray(task.paths) && task.paths.length === 1 && task.paths[0] === path,
    'Execution requires the exact single authorized file');
  requireAccess(Array.isArray(task.dependsOn) && Array.isArray(task.requiredCapabilities) &&
    Number.isSafeInteger(task.revision) && task.revision > 0 &&
    Array.isArray(task.history) && task.history.length === task.revision - 1 &&
    task.history.every((h,i) => h.revision === i+2) &&
    (!task.history.length || task.history.at(-1).status === task.status) &&
    (task.status !== 'in_progress' || Number.isSafeInteger(task.startedAt) && task.startedAt <= now),
  'Task history or execution clock is incomplete');
}

// Acceptance removes task.routing. Recover the actual sender from the last
// assignment so a later progress record cannot disguise a third-party handoff.
function checkAssignment(task, now) {
  const assignment = task.history.findLast(h => ['assign','route','handoff'].includes(h.action));
  if (assignment) {
    requireAccess(assignment.actorId === task.createdBy && assignment.assigneeId === task.assigneeId &&
      assignment.status === 'ready', 'Only the original creator can assign execution');
  } else {
    let original;
    try { original = JSON.parse(task.fingerprint); } catch { /* fail closed below */ }
    requireAccess(original?.assigneeId === task.assigneeId, 'Missing direct assignment from the task creator');
  }
  if (assignment?.action === 'route') {
    if (task.status === 'ready') {
      const route = task.routing;
      requireAccess(route?.trustedOnly === true && route.requestedBy === task.createdBy &&
        route.assigneeId === task.assigneeId && Number.isSafeInteger(route.acceptBy) && route.acceptBy > now,
        'Execution requires a current trusted route from the creator to this builder');
    } else {
      let request;
      try { request = JSON.parse(assignment.fingerprint); } catch { /* require recorded trust below */ }
      requireAccess(assignment.trustedOnly === true || (request?.action === 'route' && request.trusted_only === true),
        'Missing trusted route receipt for accepted execution');
    }
  }
  requireAccess(!task.routing || (assignment?.action === 'route' && task.status === 'ready'),
    'Unexpected routing state for this assignment');
  const accepted = task.history.findLast(h => h.action === 'accept');
  if (task.status === 'in_progress') {
    requireAccess(accepted && accepted.revision > (assignment?.revision ?? 1) &&
      accepted.actorId === task.assigneeId && accepted.assigneeId === task.assigneeId,
    'Execution requires acceptance by the assigned builder');
  }
}

function requireWake(book, peer, event, path, now) {
  const matches = book?.contacts.filter(c => c.peerId === peer);
  const grant = matches?.length === 1 && matches[0];
  requireAccess(grant?.wake === true && grant.revokedAt === undefined &&
    Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > now &&
    Array.isArray(grant.kinds) && grant.kinds.includes(event) &&
    Array.isArray(grant.paths) && grant.paths.some(root => typeof root === 'string' && within(path,root)),
  'Current local wake grant required for the exact peer, file and '+event);
}

// Question access is independent of the reviewer's delegation grant. A peer can
// supply advice without acquiring any permission to accept or review the task.
export function authorizeConsultation(scope) {
  authorizeQuestion(scope,'builder');
}

export function authorizeEvidencePeer(scope) {
  authorizeQuestion(scope,'reviewer');
}

// Only local, explicitly trusted question contacts can enter the preview.
// Recheck the approved list at dispatch. Once addressed, a question stays
// with its original recipient even if another expert comes online.
export function eligibleExperts(scope,investigation,policy,approved,{addressed=false}={}) {
  const {state,actorId,login,task,book,now}=scope;
  const source=relativePath(investigation.path);
  requireAccess(!state.room && policy.owner===login && policy.repo===scope.repo &&
    Date.parse(policy.expires_at)>now && policy.allowed_kinds.includes('review') &&
    [source,task.paths[0]].every(p=>policy.allowed_paths.some(root=>within(p,root))),
    'The reviewer needs current local review scope for the proposal and the evidence file');
  const candidates=approved??book?.contacts.map(c=>c.peerId).sort()??[];
  return candidates.filter(peerId=>{
    try {
      authorizeEvidencePeer({...scope,peerId});
      requireWake(book,peerId,'question',source,now);
      const {profile,owner}=state.agents[peerId];
      // A completed lookup must not depend on the expert staying online.
      // Contact, policy, registration and agreements still apply.
      const ready=profile?.availability==='available' && Number.isSafeInteger(profile.availableUntil) &&
        profile.availableUntil>now && Array.isArray(profile.capabilities) &&
        profile.capabilities.includes(investigation.capability) &&
        Array.isArray(profile.paths) && profile.paths.some(p=>typeof p==='string' && within(source,p));
      return peerId!==actorId && (addressed || ready) &&
        agreementsCover(state,login,owner,directoryQuery(null,{kind:'review',paths:[source]}),now);
    } catch {
      // A single expired, revoked or out-of-scope contact cannot qualify.
      return false;
    }
  });
}

function authorizeQuestion({state,actorId,login,repo,peerId,path,book,now,task},role) {
  validateRepo(repo);
  checkDirectoryScope(state,actorId,state.room?.id);
  requireAccess(!state.room || state.room.status === 'open','Room is closed');
  requireAccess(Number.isSafeInteger(now) && now >= 0,'Invalid consultation clock');
  const actor = registered(state,actorId,repo);
  const peer = registered(state,peerId,repo);
  requireAccess(actor.owner === login && actorId.toLowerCase() !== peerId.toLowerCase(),
    'Consultation requires the local '+role+' and a different worker');
  const current = state.tasks?.filter(t => t.id === task?.id);
  requireAccess(task?.id && current?.length === 1 && isDeepStrictEqual(current[0],task) &&
    task.paths?.length === 1 && task.paths[0] === relativePath(path) &&
    (role === 'reviewer' || !task.assigneeId || task.assigneeId === actorId),
    'Check the current task, builder and consultation file');
  if (role === 'reviewer') {
    requireAccess(task.assigneeId,'Assign a builder before selecting an evidence peer');
    const builder = registered(state,task.assigneeId,repo);
    requireAccess(builder.id.toLowerCase() !== peerId.toLowerCase() && builder.id.toLowerCase() !== actorId.toLowerCase(),
      'Select an evidence peer separate from the builder and reviewer');
  }
  requireWake(book,peerId,'question',task.paths[0],now);
  requireAccess(agreementsCover(state,actor.owner,peer.owner,directoryQuery(task,{kind:'review'}),now),
    'Bilateral review agreements required for the consultation peer and file');
}

// Pure, snapshot-scoped gate. The caller verifies the mailbox binding and
// review-cycle revisions and supplies fresh local policy and contacts each time.
export function authorizeExecution({state,actorId,login,task,policy,book,now,role,path,peerId,consultantId}) {
  requireAccess(['builder','reviewer'].includes(role) && Number.isSafeInteger(now) && now >= 0, 'Invalid execution role or clock');
  checkDirectoryScope(state,actorId,state.room?.id);
  requireAccess(!state.room || state.room.status === 'open', 'Room is closed');
  requireAccess(policy && policy.owner === login, 'Execution requires the current owner’s local autonomy policy');
  validateRepo(policy.repo);
  policy = validatePolicy(policy,policy.repo,login);
  requireAccess(Date.parse(policy.expires_at) > now, 'Local autonomy policy expired');
  const actor = registered(state,actorId,policy.repo);
  requireAccess(actor.owner === login, 'Execution identity belongs to another account');
  requireAccess(typeof path === 'string' && path === path.trim() && !path.endsWith('/') && !path.includes('\\'),
    'Invalid execution file path');
  path = relativePath(path);
  checkTaskScope(state,task,path,now);
  checkAssignment(task,now);
  const builder = registered(state,task.assigneeId,policy.repo);
  const creator = registered(state,task.createdBy,policy.repo);
  const profile = actor.profile;
  requireAccess(profile?.availability === 'available' && Number.isSafeInteger(profile.availableUntil) &&
    profile.availableUntil > now && Array.isArray(profile.capabilities) &&
    Array.isArray(profile.paths) && profile.paths.some(root => typeof root === 'string' && within(path,root)),
  'Execution requires an available worker profile covering this file');

  const reviewing = role === 'reviewer';
  const target = reviewing ? {...task,kind:'review',requiredCapabilities:['review'],assigneeId:actorId} : task;
  const decision = eligibility(state,actor,target,policy,now,{contractSource:task});
  requireAccess(decision.allowed,decision.reasons.join('; '));
  const query = directoryQuery(task,{kind:'review'});
  if (reviewing) {
    requireAccess(peerId === builder.id && actorId !== builder.id, 'Reviewer needs the exact independent builder as peer');
    requireWake(book,builder.id,'review_submission',path,now);
    requireAccess(agreementsCover(state,actor.owner,builder.owner,query,now), 'Bilateral review agreements required');
    return {reviewerId:actorId};
  }

  requireAccess(actor.id === builder.id && policy.allowed_kinds.includes('review'),
    'Builder must own this task and have local authorization for review');
  if (creator.id !== actorId) {
    requireWake(book,creator.id,'accept_task',path,now);
    requireAccess(agreementsCover(state,actor.owner,creator.owner,task,now), 'Bilateral task agreements required');
  }
  const cycles = (state.reviewCycles ?? []).filter(c => c.taskId === task.id);
  if (cycles.length) {
    requireAccess(cycles.length === 1 && cycles[0].builderId === actorId &&
      peerId !== undefined && peerId === cycles[0].reviewerId, 'Continue with the original pinned reviewer');
  }
  if (peerId !== undefined) {
    requireAccess(typeof peerId === 'string' && !!peerId, 'Expected an exact pinned reviewer');
    requireAccess(peerId !== consultantId, 'The consultation peer cannot review the same proposal');
    checkSelectedDelegate(state,actor,book,now,query,task,peerId);
    return {reviewerId:peerId};
  }
  const reviewer = trustedCandidates(state,actor,book,now,query,task).find(p=>p.id!==consultantId);
  return {reviewerId:reviewer?.id ?? null};
}
