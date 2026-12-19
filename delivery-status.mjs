import { handoffDigest } from './handoffs.mjs';
import { profileView } from './coordination.mjs';

const note = 'Shared records only. Delivered means stored. Acknowledgements have no timestamp. Worker reports and receipts cannot prove host presence or authorize work. Inspect next_actions before retrying a route.';

function addressedTo(message, worker) {
  return worker && (message.to === worker.id || message.to === 'team' ||
    message.to.toLowerCase() === worker.owner?.toLowerCase());
}

// A peer can report a disabled schedule and still accept work interactively.
// Keep these observations separate from delivery and progress.
function recipientReport(state, id, now) {
  const worker = state.agents[id];
  if (!worker) return null;
  const { availability, availableUntil } = profileView(worker, now);
  const health = worker.health;
  return {
    availability, availableUntil, schedulerStatus: health?.schedulerStatus ?? 'unknown',
    observedAt: health?.observedAt ?? null,
    stale: health ? now - health.observedAt >= Math.max(30, 2 * (health.expectedIntervalMinutes ?? 0)) * 60000 : null,
  };
}

const milliseconds = value => typeof value === 'string' ? Date.parse(value) : value;

// A stopped reviewer may never write a closing record. The shared deadline
// retires both sides of the exchange without manufacturing acknowledgements.
export function retiredEvidence(messages, now) {
  const retired = new Set();
  for (const m of messages ?? []) {
    if (m?.evidenceClosed !== undefined || m?.evidenceOffer?.deadline <= now) retired.add(m.id);
  }
  if (retired.size) for (const m of messages) {
    if (m?.kind === 'answer' && retired.has(m.replyTo)) retired.add(m.id);
  }
  return retired;
}

function messageEntries(state, actor, messageId, staleBefore, now) {
  const retired = retiredEvidence(state.messages, now);
  // Older viewer snapshots can key the worker registry by a local alias.
  const workers = new Map(Object.values(state.agents).map(worker => [worker.id, worker]));
  const answers = new Map();
  for (const message of state.messages ?? []) {
    if (message.kind !== 'answer' || !message.replyTo) continue;
    if (actor && message.from !== actor.id && !addressedTo(message, actor)) continue;
    if (!answers.has(message.replyTo)) answers.set(message.replyTo, []);
    answers.get(message.replyTo).push(message);
  }
  const entries = [];
  for (const message of state.messages ?? []) {
    if (messageId && message.id !== messageId) continue;
    const sent = !actor || message.from === actor.id;
    if (!sent && !addressedTo(message, actor)) continue;
    // Login/team delivery has multiple recipients. Each recipient sees only its own
    // handling; the sender gets counts, never a claim that everyone acknowledged.
    const participant = id => id !== message.from && (sent || id === actor.id) &&
      addressedTo(message, workers.get(id));
    const acknowledged = new Set((message.acknowledgedBy ?? []).filter(participant)).size;
    const answer = answers.get(message.id)?.find(reply =>
      participant(reply.from) && reply.to === message.from);
    let status = acknowledged ? 'acknowledged' : 'delivered';
    if (message.evidenceOffer && message.evidencePickup?.by === message.to) status = 'accepted';
    if (!acknowledged && retired.has(message.id)) status = 'expired';
    if (message.evidenceClosed !== undefined) status = 'superseded';
    if (answer) status = 'answered';
    const group = !workers.has(message.to) && !message.to.includes('/');
    const overdue = status === 'delivered' && milliseconds(message.createdAt) <= staleBefore;
    entries.push({
      kind: 'message', id: message.id, from: message.from, to: message.to,
      messageKind: message.kind, group, status, acknowledgedCount: acknowledged,
      answerId: answer?.id ?? null, createdAt: message.createdAt,
      updatedAt: answer?.createdAt ?? message.createdAt,
      attention: overdue ? 'acknowledgement_stalled' : null,
    });
  }
  return entries;
}

function routingView(route, now) {
  const overdue = now >= route.acceptBy;
  const exhausted = route.attempted.length >= route.maxAttempts;
  return {
    requestedBy: route.requestedBy, acceptBy: route.acceptBy, timeoutMinutes: route.timeoutMinutes,
    attempts: route.attempted.length, maxAttempts: route.maxAttempts,
    status: overdue ? (exhausted ? 'exhausted' : 'overdue') : 'waiting',
  };
}

function handoffView(state, task, revision) {
  const completion = task.status === 'completed' && task.history.at(-1);
  const manifest = state.handoffs?.findLast(h => h.taskId === task.id && h.taskRevision === revision &&
    h.senderId === task.assigneeId && (!completion || h.id === completion.handoffId));
  if (!manifest) return null;
  const receipt = manifest.receipt;
  let status = 'pending';
  if (manifest.digest !== handoffDigest(manifest)) status = 'invalid';
  else if (receipt) {
    const matches = receipt.actorId === manifest.recipientId && receipt.taskRevision === revision &&
      receipt.manifestDigest === manifest.digest;
    status = 'invalid';
    if (matches && receipt.verdict === 'rejected') status = 'rejected';
    if (matches && receipt.verdict === 'accepted' && receipt.observedRepository === manifest.repository &&
        receipt.observedCommit === manifest.commitSha && receipt.observedArtifacts?.length === manifest.artifacts.length &&
        manifest.artifacts.every(file => receipt.observedArtifacts.some(observed =>
          observed.path === file.path && observed.sha256 === file.sha256 && observed.clean === true))) status = 'accepted';
  }
  return { id: manifest.id, status, recipientId: manifest.recipientId,
    taskRevision: revision, updatedAt: receipt?.createdAt ?? manifest.createdAt };
}

function taskEntry(state, task, actor, now, staleBefore) {
  const cycle = state.reviewCycles?.findLast(c => c.taskId === task.id);
  // Completing a task appends a new revision after checking its evidence.
  const revision = task.status === 'completed' ? task.revision - 1 : task.revision;
  const handoff = handoffView(state, task, revision);
  const previousSender = task.history.findLast(event => ['route', 'handoff', 'assign'].includes(event.action));
  if (actor && ![task.createdBy, task.assigneeId, previousSender?.actorId, cycle?.reviewerId,
    handoff?.recipientId].includes(actor.id)) return null;
  const review = cycle && {
    id: cycle.id, phase: cycle.phase, reviewerId: cycle.reviewerId,
    taskRevision: cycle.submittedTaskRevision, current: cycle.submittedTaskRevision === revision &&
      cycle.builderId === task.assigneeId,
  };
  const entry = {
    id: task.id, kind: 'task', from: previousSender?.actorId ?? task.createdBy, to: task.assigneeId,
    createdAt: task.createdAt, updatedAt: Math.max(task.updatedAt, cycle?.updatedAt ?? 0, handoff?.updatedAt ?? 0),
    revision: task.revision, taskStatus: task.status, status: task.status, attention: null,
    review: review ?? null, handoff,
  };
  const assignmentRevision = previousSender?.revision ?? 1;
  const acceptance = task.history.findLast(event => event.action === 'accept' &&
    event.actorId === task.assigneeId && event.revision > assignmentRevision);
  if (previousSender) entry.assignedAt = previousSender.createdAt;
  if (acceptance) entry.acceptedAt = acceptance.createdAt;
  if (task.status === 'completed' || task.status === 'cancelled') return entry;
  if (task.status === 'ready') {
    entry.status = task.assigneeId ? 'assigned' : 'unassigned';
    if (task.routing && task.routing.assigneeId === task.assigneeId) {
      entry.routing = routingView(task.routing, now);
      if (entry.routing.status === 'exhausted') entry.attention = 'routing_exhausted';
      if (entry.routing.status === 'overdue') entry.attention = 'acceptance_overdue';
    } else if (task.assigneeId && entry.updatedAt <= staleBefore) entry.attention = 'acceptance_stalled';
    return entry;
  }
  const checkpoint = state.checkpoints?.find(c => c.taskId === task.id &&
    c.agentId === task.assigneeId && c.taskRevision === task.revision);
  if (checkpoint) entry.updatedAt = Math.max(entry.updatedAt, checkpoint.updatedAt);
  if (task.status === 'blocked') {
    entry.attention = 'task_blocked';
    return entry;
  }
  if (acceptance && acceptance.revision === task.revision && !checkpoint) entry.status = 'accepted';
  if (review) {
    if (['cancelled', 'exhausted'].includes(review.phase)) entry.attention = 'review_' + review.phase;
    else if (!review.current) entry.attention = 'review_stale';
    else entry.status = review.phase;
  }
  if (handoff?.status === 'accepted' && (!review || entry.status === 'approved')) entry.status = 'verified';
  if (handoff?.status === 'rejected' || handoff?.status === 'invalid') entry.attention = 'handoff_' + handoff.status;
  if (entry.updatedAt <= staleBefore) entry.attention ??= 'task_stalled';
  return entry;
}

// Only for the local repository-wide viewer, which already displays the full mailbox.
export function buildDeliveryIndex(state, now = Date.now()) {
  const staleBefore = now - 30 * 60000;
  const messages = new Map();
  for (const entry of messageEntries(state, null, undefined, staleBefore, now)) messages.set(entry.id, entry);
  const tasks = new Map();
  for (const task of state.tasks ?? []) tasks.set(task.id, taskEntry(state, task, null, now, staleBefore));
  return { messages, tasks };
}

export function buildDeliveryStatus(state, { agent_id, message_id, task_id, after = 0,
  limit = 30, stale_minutes = 30 }, now = Date.now()) {
  if (!Object.hasOwn(state.agents, agent_id)) throw new Error('Unknown agent identity');
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid delivery pagination');
  if (!Number.isInteger(stale_minutes) || stale_minutes < 1 || stale_minutes > 10080)
    throw new Error('Invalid stale_minutes');
  if ([message_id, task_id].some(id => id !== undefined && (typeof id !== 'string' || !id.trim())) ||
      (message_id && task_id)) throw new Error('Supply at most one message_id or task_id');
  const actor = state.agents[agent_id];
  const staleBefore = now - stale_minutes * 60000;
  const rows = task_id ? [] : messageEntries(state, actor, message_id, staleBefore, now);
  if (!message_id) {
    for (const task of state.tasks ?? []) {
      if (task_id && task.id !== task_id) continue;
      const entry = taskEntry(state, task, actor, now, staleBefore);
      if (entry) rows.push(entry);
    }
  }
  if (!message_id && !task_id) {
    for (const offer of state.negotiations ?? []) {
      if (![offer.requesterId, offer.recipientId].includes(agent_id)) continue;
      const expired = ['proposed', 'deferred'].includes(offer.status) && now >= Date.parse(offer.deadline);
      rows.push({
        kind: 'negotiation', id: offer.id, from: offer.requesterId, to: offer.recipientId,
        createdAt: offer.createdAt, updatedAt: offer.updatedAt, deadline: offer.deadline,
        status: expired ? 'expired' : offer.status, taskId: offer.taskId ?? null,
        attention: expired ? 'negotiation_expired' : null,
      });
    }
  }
  rows.sort((a, b) => milliseconds(b.updatedAt) - milliseconds(a.updatedAt) || a.id.localeCompare(b.id));
  const entries = rows.slice(after, after + limit).map(entry => ({
    ...entry, recipientReport: recipientReport(state, entry.to, now),
  }));
  const nextAfter = after + entries.length;
  return { entries, total: rows.length, nextAfter, hasMore: nextAfter < rows.length, note };
}

export async function deliveryStatus(args) {
  const { state } = await this.store.read();
  this.actor(state, args.agent_id);
  return buildDeliveryStatus(state, args, this.now());
}

const identifier = { type: 'string', minLength: 1 };
export const deliveryStatusTools = [{
  name: 'delivery_status',
  description: 'Read message receipts, task progress, reviews and negotiations for this worker. Filter by message_id or task_id. Inspect next_actions for bounded routing follow-up.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['agent_id'],
    properties: {
      agent_id: identifier, message_id: identifier, task_id: identifier,
      after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 },
      stale_minutes: { type: 'integer', minimum: 1, maximum: 10080 },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
}];
export const deliveryStatusMethods = { delivery_status: 'deliveryStatus' };
