import { boundedText, eligibility, profileView, relativePath, strings, taskKinds, within } from './coordination.mjs';
import { assertCollaborationTaskAction } from './collaboration.mjs';
import { contractTaskReasons } from './contracts.mjs';
import { goalReasons } from './goals.mjs';
import { skillDigest } from './skills.mjs';

// These facts are needed to filter candidates. Never serialize the global
// agreement registry, reviews or another room's history into a room snapshot.
const roomDirectory = Symbol('room directory');
function reviewed(skill) {
  return skill.status === 'published' && skillDigest(skill) === skill.digest &&
    Array.isArray(skill.reviews) && skill.reviews.some(r => r.actorId && r.actorId !== skill.createdBy && r.verdict === 'approve') &&
    !skill.reviews.some(r => r.verdict === 'request_changes');
}
export function bindRoomDirectory(projected, root, room, agentId) {
  const owner = projected.agents[agentId].owner;
  const peers = new Set(room.participantIds.map(id => projected.agents[id].owner));
  const labels = new Map(room.participantIds.map(id => [id,root.agents[id].label]));
  const agreements = (root.collaborationAgreements ?? []).filter(a =>
    (a.owner === owner && peers.has(a.peerOwner)) || (a.peerOwner === owner && peers.has(a.owner)))
    .map(({owner,peerOwner,status,expiresAt,allowedKinds,allowedPaths}) =>
      ({owner,peerOwner,status,expiresAt,allowedKinds,allowedPaths}));
  const pinned = new Set(projected.skills.map(s => s.id));
  const reviewedIds = new Set((root.skills ?? []).filter(s => pinned.has(s.id) && reviewed(s)).map(s => s.id));
  Object.defineProperty(projected,roomDirectory,{value:{agentId,labels,agreements,reviewedIds}});
}

function validWorker(id, person) {
  return typeof id === 'string' && person?.id === id && typeof person.owner === 'string' &&
    /^[\w-]+$/.test(person.owner) && id.startsWith(person.owner + '/') &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id.slice(person.owner.length + 1));
}
export function checkDirectoryScope(state, agentId, roomId) {
  if (!Object.hasOwn(state.agents,agentId) || !validWorker(agentId,state.agents[agentId])) {
    throw new Error('Directory requires an exact registered worker');
  }
  if ((roomId !== undefined && state.room?.id !== roomId) ||
      (state.room && state[roomDirectory]?.agentId !== agentId)) {
    throw new Error('Directory requires the exact room and worker');
  }
}

function directory(state, actor, book, now, onlyPeer) {
  const contacts = new Map();
  if (book !== null) {
    if (!Array.isArray(book?.contacts)) throw new Error('Invalid local contact directory');
    for (const contact of book.contacts) {
      if (contacts.has(contact.peerId)) throw new Error('Ambiguous local contact');
      contacts.set(contact.peerId,contact);
    }
  }
  const rows = [];
  const entries = onlyPeer ? [[onlyPeer,state.agents[onlyPeer]]] : Object.entries(state.agents);
  for (const [id,worker] of entries) {
    if (id === actor.id || !validWorker(id,worker)) continue;
    const contact = contacts.get(id);
    const trust = !contact ? 'unknown' : contact.revokedAt !== undefined ? 'revoked' :
      Number.isSafeInteger(contact.expiresAt) && contact.expiresAt > now ? 'trusted' : 'expired';
    rows.push({id,owner:worker.owner,label:state[roomDirectory]?.labels.get(id) ?? worker.label,
      alias:contact?.alias ?? null,seenAt:worker.seenAt,profile:profileView(worker,now),trust,
      delegate:trust === 'trusted' && contact.delegate === true,expiresAt:contact?.expiresAt ?? null});
  }
  return {rows,contacts};
}

function page(key, rows, after = 0, limit = 30) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid directory pagination');
  }
  const items = rows.slice(after,after+limit), nextAfter = after + items.length;
  return {[key]:items,nextAfter,hasMore:nextAfter < rows.length};
}

export async function listContacts({agent_id,room_id,after,limit}) {
  const {state} = await this.store.read();
  const actor = this.actor(state,agent_id);
  checkDirectoryScope(state,agent_id,room_id);
  const {rows} = directory(state,actor,this.readContacts(agent_id),this.now());
  rows.sort((a,b) => Number(b.trust === 'trusted') - Number(a.trust === 'trusted') || a.id.localeCompare(b.id));
  return {...page('contacts',rows,after,limit),
    note:'Trust and delegation are local to this worker. Profiles and availability are self-reported. Check recommend_agents for a specific scope.'};
}

function covers(kinds, roots, query) {
  return Array.isArray(kinds) && kinds.includes(query.kind) && Array.isArray(roots) &&
    query.paths.every(path => roots.some(root => typeof root === 'string' && within(path,root)));
}

export function agreementsCover(state, from, to, query, now) {
  if (from === to) return true;
  const agreements = state[roomDirectory]?.agreements ?? state.collaborationAgreements ?? [];
  return [[from,to],[to,from]].every(([owner,peer]) => {
    const current = agreements.filter(a => a.owner === owner && a.peerOwner === peer &&
      a.status === 'active' && Date.parse(a.expiresAt) > now);
    return current.length === 1 && covers(current[0].allowedKinds,current[0].allowedPaths,query);
  });
}

function priorWork(state, actorId, peerId, query, taskId) {
  const together = (a,b) => (a === actorId && b === peerId) || (b === actorId && a === peerId);
  let workload = 0, priorCollaborations = 0;
  for (const t of state.tasks ?? []) {
    if (t.id === taskId) continue;
    if (t.assigneeId === peerId && ['ready','in_progress','blocked'].includes(t.status)) workload++;
    if (t.status === 'completed' && together(t.assigneeId,t.createdBy)) priorCollaborations++;
  }
  for (const cycle of state.reviewCycles ?? []) {
    if (cycle.reviewerId === peerId && cycle.phase === 'awaiting_review') workload++;
    if (cycle.phase === 'approved' && together(cycle.reviewerId,cycle.builderId)) priorCollaborations++;
  }
  const tags = new Set([query.kind,...query.requiredCapabilities]);
  const matchingSkills = (state.skills ?? []).filter(s => s.createdBy === peerId &&
    Array.isArray(s.tags) && s.tags.some(tag => tags.has(tag)) &&
    (state[roomDirectory] ? state[roomDirectory].reviewedIds.has(s.id) : reviewed(s))).length;
  return {workload,matchingSkills,priorCollaborations};
}

// Shared by read-only recommendations and each trusted routing attempt.
// A profile or a good history can never replace an explicit local grant.
function eligiblePeers(state, actor, book, now, query, task, onlyPeer) {
  if (state.room && state.room.status !== 'open') throw new Error('Room is closed');
  if (!query.paths.length || !taskKinds.includes(query.kind)) throw new Error('Specify a valid task kind and nonempty paths');
  const {rows,contacts} = directory(state,actor,book,now,onlyPeer);
  const reviewing = task && query.kind === 'review' && task.kind !== 'review';
  const candidates = [];
  for (const row of rows) {
    const {id,profile} = row, contact = contacts.get(id);
    if (!row.delegate || !covers(contact.kinds,contact.paths,query) ||
        !agreementsCover(state,actor.owner,row.owner,query,now)) continue;
    if (profile.availability !== 'available' || !Number.isSafeInteger(profile.availableUntil) ||
        !Array.isArray(profile.capabilities) || !query.requiredCapabilities.every(c => profile.capabilities.includes(c)) ||
        !Array.isArray(profile.paths) || !query.paths.every(p => profile.paths.some(root => typeof root === 'string' && within(p,root)))) continue;
    if (task) {
      if (reviewing ? id === task.assigneeId : task.routing?.attempted?.includes(id)) continue;
      const worker = state.agents[id], target = {...task,kind:query.kind,assigneeId:id};
      if (contractTaskReasons(state,reviewing ? task : target,worker,now).length ||
          goalReasons(state,target,worker,now,{execution:false}).length) continue;
    }
    candidates.push(row);
  }
  return candidates;
}

export function checkSelectedDelegate(state, actor, book, now, query, task, peerId) {
  // An upload may require many writes. Check only the selected worker and
  // avoid recalculating the ranking or ever substituting another worker.
  if (!eligiblePeers(state,actor,book,now,query,task,peerId).length) {
    throw new Error('Selected delegate no longer eligible. Recheck local trust, agreements, profile and scope.');
  }
}

export function trustedCandidates(state, actor, book, now, query, task) {
  const candidates = eligiblePeers(state,actor,book,now,query,task)
    .map(row => ({...row,...priorWork(state,actor.id,row.id,query,task?.id)}));
  return candidates.sort((a,b) => a.workload - b.workload || b.matchingSkills - a.matchingSkills ||
    b.priorCollaborations - a.priorCollaborations || a.id.localeCompare(b.id));
}

export function directoryQuery(task, {kind,paths,required_capabilities=[]} = {}) {
  if (task && paths !== undefined) throw new Error('task_id uses the task paths. Omit paths.');
  if (kind === undefined) kind = task?.kind ?? (task ? 'implementation' : 'review');
  if (task && kind !== 'review' && kind !== (task.kind ?? 'implementation')) {
    throw new Error('Use the task kind or request a review');
  }
  const caps = strings(required_capabilities,'required_capabilities').map(c => c.toLowerCase());
  if (task && kind === (task.kind ?? 'implementation')) caps.push(...(task.requiredCapabilities ?? []));
  if (kind === 'review') caps.push('review');
  return {kind,paths:strings(task ? task.paths : paths,'paths').map(relativePath),requiredCapabilities:[...new Set(caps)]};
}

export async function recommendAgents({agent_id,room_id,task_id,kind,paths,required_capabilities,after,limit}) {
  const policy = await this.readPolicy();
  const {state} = await this.store.read();
  const actor = this.actor(state,agent_id);
  checkDirectoryScope(state,agent_id,room_id);
  const now = this.now();
  let task;
  if (task_id !== undefined) {
    task_id = boundedText(task_id,'task_id',150);
    task = (state.tasks ?? []).find(t => t.id === task_id);
    if (!task) throw new Error('Task not found');
    if (task.negotiationId) {
      if (kind !== 'review' || task.kind === 'review') throw new Error('Negotiated work is bound to its agreed worker');
      assertCollaborationTaskAction(state,task,actor,policy,now);
    }
    const result = eligibility(state,actor,{...task,assigneeId:agent_id,requiredCapabilities:[]},policy,now,{goalExecution:false,contractSource:task});
    if (!result.allowed) throw new Error(result.reasons.join('; '));
  }
  const query = directoryQuery(task,{kind,paths,required_capabilities});
  if (policy && (!(Date.parse(policy.expires_at) > now) || !covers(policy.allowed_kinds,policy.allowed_paths,query))) {
    throw new Error('Current local autonomy policy must cover the requested scope');
  }
  const rows = trustedCandidates(state,actor,this.readContacts(agent_id),now,query,task);
  return {...page('agents',rows,after,limit),...query,
    note:'Ranked by lower workload, then reviewed matching skills and past collaboration. No assignment made. Recipients must accept under their own policies.'};
}

const text = {type:'string',minLength:1};
const common = {agent_id:text,after:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}};
function readTool(name,description,properties = {}) {
  return {name,description,inputSchema:{type:'object',additionalProperties:false,
    properties:{...common,...properties},required:['agent_id']},
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}};
}
export const directoryTools = [
  readTool('list_contacts','List discoverable peers with exact IDs, local trust and self-reported profiles. Discovery confers no authority.'),
  readTool('recommend_agents','Rank available trusted delegates for an exact task or explicit paths. Defaults to review for paths. Use kind review with task_id to find a reviewer. No assignment or wake.',{
    task_id:text,kind:{type:'string',enum:taskKinds},paths:{type:'array',items:text,minItems:1,maxItems:30},
    required_capabilities:{type:'array',items:text,maxItems:30},
  }),
];
export const directoryMethods = {list_contacts:'listContacts',recommend_agents:'recommendAgents'};
