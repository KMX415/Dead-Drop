import { createHash } from 'node:crypto';
import { validateWorker } from './config.mjs';
import { actionSnapshot } from './next-actions.mjs';
import { eligibility, relativePath, within } from './coordination.mjs';
import { assertCollaborationTaskAction } from './collaboration.mjs';
import { artifactPath, handoffDigest } from './handoffs.mjs';

const requests = ['question', 'handoff', 'review_request'];
export const nativeKinds = Object.freeze([...requests,
  'accept_task', 'review_submission', 'revise_submission', 'verify_handoff']);
const positive = n => Number.isSafeInteger(n) && n > 0;
const timestamp = n => Number.isSafeInteger(n) && n >= 0;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(id) && !sensitive.test(id);

// Only literal, bounded strings can become provider input. Reject common secret
// formats as a precaution. Free text can still contain sensitive information.
const sensitive = /(?:gh[pousr]_|github_pat_|\b(?:sk-|AKIA)[\w-]{8,}|-----BEGIN [^-\n]*PRIVATE KEY-----|\bbearer\s+\S+|(?:password|token|secret|api[_-]?key)["']?\s*[:=]\s*\S+|:\/\/[^/\s]+:[^/\s]+@)/i;
function text(value, limit = 4000) {
  return typeof value === 'string' && value.length <= limit && !!value.trim() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value) && !sensitive.test(value);
}

export {text as safeNativeText};

function registered(state, id) {
  if (typeof id !== 'string' || !Object.hasOwn(state.agents, id)) return false;
  const agent = state.agents[id];
  return agent?.id === id && typeof agent.owner === 'string' && /^[\w-]+$/.test(agent.owner) &&
    id.startsWith(agent.owner + '/') && /^[^/]+\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
}

// Ambiguous IDs cannot safely be looked up again or used as reply targets.
function indexed(records) {
  const byId = new Map();
  for (const record of records ?? []) {
    if (validId(record?.id)) byId.set(record.id, byId.has(record.id) ? null : record);
  }
  return byId;
}

function canReply(message, byId) {
  const depth = message.depth ?? 0;
  if (!Number.isInteger(depth) || depth < 0 || depth >= 4) return false;
  let current = message;
  for (let i = depth; i > 0; i--) {
    current = byId.get(current.replyTo);
    if (!current || (current.depth ?? 0) !== i - 1 ||
        !(current.from === message.from && current.to === message.to ||
          current.to === message.from && current.from === message.to)) return false;
  }
  return current.replyTo == null;
}

function assignmentPeer(task) {
  const latest = task.history?.at(-1);
  if (!latest) return task.revision === 1 ? task.createdBy : null;
  if (latest.revision === task.revision && latest.createdAt === task.updatedAt &&
      latest.assigneeId === task.assigneeId && latest.status === 'ready' &&
      ['route', 'assign', 'handoff'].includes(latest.action)) return latest.actorId;
}

function reviewPeer(cycle, task, reviewing) {
  const latest = cycle.history?.at(-1);
  const peer = reviewing ? cycle.builderId : cycle.reviewerId;
  if (!latest || !positive(cycle.revision) || !positive(cycle.round) ||
      !positive(cycle.maxRounds) || cycle.round > cycle.maxRounds || cycle.maxRounds > 5 ||
      cycle.submittedTaskRevision !== task.revision || latest.taskRevision !== task.revision ||
      latest.revision !== cycle.revision || latest.actorId !== peer ||
      latest.createdAt !== cycle.updatedAt || latest.round !== cycle.round || !text(latest.summary)) return;
  if (reviewing ? !['submit', 'resubmit'].includes(latest.action) :
    cycle.phase !== 'changes_requested' || latest.action !== 'request_changes') return;
  return peer;
}

function validHandoff(h, task, actor, state, policy, now) {
  if (h.recipientId !== actor.id || h.senderId !== task.assigneeId || h.receipt != null ||
      task.status !== 'in_progress' || h.taskRevision !== task.revision ||
      typeof h.repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(h.repository) ||
      typeof h.commitSha !== 'string' || !/^[a-f0-9]{40}$/.test(h.commitSha) ||
      !Array.isArray(h.artifacts) || !h.artifacts.length || h.artifacts.length > 30 ||
      h.digest !== handoffDigest(h)) return false;
  if (!h.artifacts.every(a => typeof a.sha256 === 'string' && /^[a-f0-9]{64}$/.test(a.sha256) &&
    task.paths.some(root => within(artifactPath(a.path).toLowerCase(), root)))) return false;
  // next_actions offers inspection to any recipient. Sending information to
  // a provider additionally needs the same local scope as a reviewer.
  assertCollaborationTaskAction(state, task, state.agents[h.senderId], policy, now);
  return eligibility(state, actor, {...task, assigneeId: actor.id, kind: 'review', requiredCapabilities: ['review']},
    policy, now, {goalExecution: false, contractSource: task}).allowed;
}

// The caller owns the verified snapshot and reselects before any reply. No
// transport calls, acknowledgements, task transitions, or provider invocations.
export async function selectNativeWork(mailbox, {saved, state, peers, kinds, since, afterSequence = 0, messagesOnly = false}) {
  validateWorker(saved, mailbox.store.repo, mailbox.login);
  if (state.room && state.room.status !== 'open') return [];
  const self = saved.agentId;
  if (!registered(state, self)) throw new Error('Saved worker identity is not registered in this mailbox');
  if (!timestamp(since)) throw new Error('Expected a native wake start time in milliseconds');
  const pinned = new Set(peers.filter(id => id !== self && registered(state, id)));
  const enabled = new Set(kinds.filter(k => nativeKinds.includes(k) && (!messagesOnly || requests.includes(k))));
  const messages = indexed(state.messages);
  const answered = new Set(state.messages.filter(m => m?.from === self && m.replyTo).map(m => m.replyTo));
  const directed = [...messages.values()].filter(m => m && m.evidenceClosed === undefined && m.to === self && pinned.has(m.from) &&
    (!Object.hasOwn(m, 'owner') || m.owner === state.agents[m.from].owner) &&
    requests.includes(m.kind) && enabled.has(m.kind) && Array.isArray(m.acknowledgedBy) &&
    positive(m.sequence) && m.sequence > afterSequence && text(m.body) && !answered.has(m.id) && canReply(m, messages));

  const advisory = [...enabled].some(kind => !requests.includes(kind));
  const scope = advisory ? {...state, messages: directed} : {agents: state.agents, messages: directed};
  const tasks = indexed(scope.tasks), cycles = indexed(scope.reviewCycles), handoffs = indexed(scope.handoffs);
  if (advisory) {
    // Keep active counts, dependency statuses and all policy gates intact.
    // Malformed records must not starve unrelated valid requests.
    scope.tasks = (scope.tasks ?? []).filter(Boolean).map(t =>
      Array.isArray(t.dependsOn) && Array.isArray(t.requiredCapabilities ?? []) &&
      Array.isArray(t.paths) && t.paths.every(p => typeof p === 'string') ?
        {...t, routing: undefined} :
        {id: t.id, status: t.status, assigneeId: t.assigneeId, goalId: t.goalId, paths: [], dependsOn: []});
    scope.reviewCycles = [...cycles.values()].filter(c => c && positive(c.round) && positive(c.maxRounds));
    scope.handoffs = [...handoffs.values()].filter(Boolean);
  }
  const {entries, policy, now} = await actionSnapshot(mailbox, scope, self);
  const result = [];
  function add(kind, peer, id, at, context, version) {
    if (!pinned.has(peer) || !timestamp(at) || at < since || at > now) return;
    const key = createHash('sha256').update(JSON.stringify(
      [saved.repo, self, kind, peer, id, at, context, version, ...(state.room ? [state.room.id] : [])])).digest('hex');
    result.push({key, kind, peer, id, context});
  }
  for (const entry of entries) {
    if (entry.status !== 'actionable') continue;
    if (entry.kind === 'inspect_message') {
      const m = messages.get(entry.messageId);
      add(m.kind, m.from, m.id, m.createdAt, {body: m.body}, [m.replyTo, m.depth ?? 0]);
      continue;
    }
    const {kind} = entry;
    if (!enabled.has(kind) || !policy || !(Date.parse(policy.expires_at) > now) ||
        policy.owner !== saved.login || policy.repo !== saved.repo ||
        (kind !== 'verify_handoff' && !entry.eligibility?.allowed)) continue;
    const task = tasks.get(entry.taskId);
    if (!task || !positive(task.revision) || !Array.isArray(task.paths) ||
        !text(task.title, 200) || !text(task.description)) continue;
    try {
      if (!task.paths.length || !task.paths.every(p => relativePath(p) === p)) continue;
      const base = {taskId: task.id, taskRevision: task.revision};
      // Do not attach another worker's task prose to a pinned peer's event.
      const details = peer => task.createdBy === peer ?
        {...base, title: task.title, description: task.description} : base;
      const version = [task.kind, task.paths, task.acceptance, task.requiredCapabilities, task.dependsOn];
      if (kind === 'accept_task' && task.assigneeId === self) {
        const peer = assignmentPeer(task);
        if (task.createdBy === peer) add(kind, peer, task.id, task.updatedAt, details(peer), version);
      } else if (kind === 'review_submission' || kind === 'revise_submission') {
        const c = cycles.get(entry.cycleId);
        const peer = reviewPeer(c, task, kind === 'review_submission');
        if (peer) add(kind, peer, c.id, c.updatedAt,
          {...details(peer), cycleRevision: c.revision, summary: c.history.at(-1).summary},
          [version, c.round, c.history.at(-1).artifacts]);
      } else if (kind === 'verify_handoff') {
        const h = handoffs.get(entry.inspect.args.handoff_id);
        if (pinned.has(h.senderId) && validHandoff(h, task, state.agents[self], state, policy, now)) {
          add(kind, h.senderId, h.id, h.createdAt, {...details(h.senderId), artifactCount: h.artifacts.length},
            [version, h.digest]);
        }
      }
    } catch {
      // Invalid paths, manifests and expired agreements exclude only that item.
    }
  }
  // Preserve planner priorities for task work, but within its inbox slots
  // process questions in delivery order. A follow-up can depend on the first.
  const inbox = result.filter(item => requests.includes(item.kind))
    .sort((a,b) => messages.get(a.id).sequence - messages.get(b.id).sequence);
  let index = 0;
  return result.map(item => requests.includes(item.kind) ? inbox[index++] : item);
}
