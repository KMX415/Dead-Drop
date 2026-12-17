import { join } from 'node:path';
import { validateRepo, validateWorker } from './config.mjs';
import { contactReader } from './contacts.mjs';
import { profileView, validatePolicy } from './coordination.mjs';
import { checkDirectoryScope } from './directory.mjs';
import { accessDiagnostic, GitHubStore } from './github.mjs';
import { projectRoom, validateRoomId } from './rooms.mjs';
import { localRecord } from './worker-state.mjs';

// Provider names, labels and all other mailbox text are supplied by peers.
// Never substitute their free text into an operator's terminal or JSON output.
const providers = new Map([
  ['codex','codex'], ['claude','claude'], ['claude code','claude'], ['claude-code','claude'],
  ['cursor','cursor'], ['cursor agent','cursor'], ['hermes','hermes'], ['hermes agent','hermes'],
]);
function profile(agent, at) {
  if (!agent.profile) return {provider:'unspecified',availability:'unknown',profile:'missing'};
  const {provider,reportedAt,availableUntil} = agent.profile;
  const name = providers.get(typeof provider === 'string' && provider.toLowerCase()) ?? 'other';
  if (!Number.isSafeInteger(reportedAt) || reportedAt < 0 || reportedAt > at ||
      !Number.isSafeInteger(availableUntil) || availableUntil <= reportedAt || availableUntil-reportedAt > 120*60000 ||
      !['available','busy','offline'].includes(agent.profile.availability)) {
    return {provider:name,availability:'unknown',profile:'invalid'};
  }
  const {availability} = profileView(agent,at);
  return {provider:name,availability,profile:availableUntil > at ? 'fresh' : 'stale',availableUntil:new Date(availableUntil).toISOString()};
}

function workload(tasks = []) {
  if (!Array.isArray(tasks)) throw new Error('Invalid team task list');
  const counts = new Map();
  for (const task of tasks) {
    if (!['in_progress','blocked'].includes(task?.status)) continue;
    const row = counts.get(task.assigneeId) ?? {active:0,blocked:0};
    row.active++;
    if (task.status === 'blocked') row.blocked++;
    counts.set(task.assigneeId,row);
  }
  return counts;
}

// Only the local worker's policy budget crosses room boundaries. Include
// blocked tasks in the active total, as in coordination.eligibility().
function capacity(root, agentId, policy, at) {
  let active = workload(root.tasks).get(agentId)?.active ?? 0;
  if (root.rooms !== undefined && !Array.isArray(root.rooms)) throw new Error('Invalid room registry');
  for (const room of root.rooms ?? []) active += workload(room.tasks).get(agentId)?.active ?? 0;
  const status = !policy ? 'absent' : Date.parse(policy.expires_at) <= at ? 'expired' : 'configured';
  return {policy:status,active,maxActiveTasks:policy?.max_active_tasks ?? null,
    remaining:status === 'configured' ? Math.max(0,policy.max_active_tasks-active) : 0};
}

async function snapshot(store, worker) {
  let login;
  try { login = await store.verify(); }
  catch (error) {
    throw new Error(accessDiagnostic(error) ?? 'Could not verify the private mailbox. Check GitHub sign-in and access.');
  }
  validateWorker(worker,store.repo,login);
  try { return (await store.read()).state; }
  catch { throw new Error('Could not read the private mailbox. Run npm run doctor to check access and connectivity.'); }
}

export async function inspectTeam({directory,env=process.env,now=Date.now,store,roomId,aliases=false}) {
  if (env.DEAD_DROP_TOOLS !== undefined) throw new Error('Team inspection is unavailable in restricted tool sessions');
  if (typeof aliases !== 'boolean') throw new Error('Use --aliases without a value');
  if (roomId !== undefined) validateRoomId(roomId);
  const config = await localRecord(join(directory,'config.json'));
  const repo = env.AGENT_MAILBOX_REPO || config?.repo;
  validateRepo(repo);
  if ((config && config.repo !== repo) || (store && store.repo !== repo)) throw new Error('Team mailbox configuration mismatch');
  const worker = await localRecord(join(directory,'mailbox-worker.json'));
  validateWorker(worker,repo,worker?.login);
  const {agentId,login} = worker;
  const root = await snapshot(store ?? new GitHubStore(repo),worker);
  const state = roomId === undefined ? root : projectRoom(root,{roomId,agentId,login,requireOpen:true});
  checkDirectoryScope(state,agentId,roomId);
  const input = await localRecord(join(directory,'autonomy.json'));
  const policy = input && validatePolicy(input,repo,login);
  const book = contactReader(repo,login,directory)(agentId);
  const grants = new Map(book?.contacts.map(c=>[c.peerId,c]));
  const at = now();
  const counts = workload(state.tasks);
  const describe = id => ({...profile(state.agents[id],at),...(counts.get(id) ?? {active:0,blocked:0})});
  const contacts = {configured:!!book,trusted:0,expired:0,revoked:0,unknown:0,delegate:0,wake:0};
  const peers = [];
  for (const id of Object.keys(state.agents).sort()) {
    if (id === agentId) continue;
    const agent = state.agents[id];
    if (agent?.id !== id) throw new Error('Invalid team worker registration');
    validateWorker({repo,agentId:id,login:agent.owner},repo,agent.owner);
    const grant = grants.get(id);
    const trust = !grant ? 'unknown' : grant.revokedAt !== undefined ? 'revoked' :
      grant.expiresAt > at ? 'trusted' : 'expired';
    const delegate = trust === 'trusted' && grant.delegate;
    const wake = trust === 'trusted' && grant.wake;
    contacts[trust]++;
    if (delegate) contacts.delegate++;
    if (wake) contacts.wake++;
    peers.push({...describe(id),trust,delegate,wake,...(aliases && grant && {alias:grant.alias})});
  }
  return {scope:roomId === undefined ? 'mailbox' : 'room',capacity:capacity(root,agentId,policy,at),
    contacts,worker:describe(agentId),peers};
}

export function formatTeam({scope,capacity:c,contacts:g,worker,peers}) {
  const row = (name,agent) => {
    const state = agent.profile === 'fresh' ? agent.availability+' until '+agent.availableUntil : agent.profile+' profile';
    return [name,agent.provider,state,agent.active+' active ('+agent.blocked+' blocked)',
      agent.trust,agent.delegate && 'delegate',agent.wake && 'wake'].filter(Boolean).join(' | ');
  };
  return [
    scope === 'room' ? 'Team in this room' : 'Mailbox team and default inbox workload',
    'Availability is self-reported. A fresh profile does not prove the host is running.',
    'Your workload across all rooms and the inbox | '+c.active+' active | '+(c.policy === 'configured'
      ? c.remaining+' of '+c.maxActiveTasks+' task slots left' : 'policy '+c.policy+', no authorized slots'),
    g.configured ? 'Local grants in view | '+g.trusted+' trusted | '+g.delegate+' delegate | '+g.wake+' wake | '+g.expired+' expired | '+g.revoked+' revoked'
      : 'No local contact directory. Existing profile routing and native wake rules still apply.',
    row('You',worker), ...peers.map((peer,i)=>row(peer.alias ?? 'Peer '+(i+1),peer)),
    'Use node contacts.mjs list for local grants and recommend_agents for task eligibility.',
  ].join('\n');
}
