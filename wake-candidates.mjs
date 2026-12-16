import { createHash } from 'node:crypto';
import { actionSnapshot } from './next-actions.mjs';

// A wake is a request to inspect. Self-generated checkpoints, ordinary progress,
// and general goals must not turn one host run into a chain of new host runs.
const directed = new Set([
  'inspect_message', 'review_submission', 'revise_submission', 'verify_completion',
  'inspect_decision', 'inspect_contract', 'inspect_peer_help', 'verify_handoff',
  'retry_route'
]);

function isDirected(entry, state, agentId, eligibleTests) {
  const args = entry.inspect.args;
  switch (entry.kind) {
    case 'accept_task':
      // next_actions may also offer unassigned work for interactive inspection.
      return state.tasks.some(task => task.id === entry.taskId && task.assigneeId === agentId);
    case 'negotiate_work':
      return state.negotiations.some(item => item.id === args.negotiation_id && item.status === 'proposed');
    case 'inspect_integration': {
      const check = state.integrationChecks.find(item => item.id === args.integration_id);
      // Ready testing tasks already have their own acceptance notification.
      if (check.status === 'pending') {
        return check.verifierId === agentId && eligibleTests.has(check.executionTaskId);
      }
      return check.status !== 'running' && check.createdBy === agentId;
    }
    default:
      return directed.has(entry.kind);
  }
}

function candidateKey(agentId, entry) {
  // Unrelated writes and elapsed time must not generate fresh delivery keys.
  // A message and a handoff have immutable IDs. Mutable work carries revisions.
  // Builder progress between a change request and resubmission can update the
  // task many times within the same review round. Only new review feedback wakes it.
  const revisions = entry.kind === 'revise_submission' ? entry.cycleRevision :
    Object.entries(entry).filter(([name]) => name.endsWith('Revision'));
  return createHash('sha256').update(JSON.stringify([agentId, entry.id, revisions])).digest('hex');
}

export async function wakeCandidates(mailbox, {agent_id, state, messagesOnly = false}) {
  // The normal inbox also includes team broadcasts and owner-wide messages.
  // Deliver only exact worker addresses to avoid waking every worker on a host.
  // A malformed record must not block unrelated, valid inbox notifications.
  const messages = state.messages.filter(message => message?.to === agent_id &&
    typeof message.id === 'string' && message.id && typeof message.from === 'string' && message.from &&
    Number.isSafeInteger(message.sequence) && message.sequence > 0 && Array.isArray(message.acknowledgedBy));
  const scope = messagesOnly ? {agents: state.agents, messages} : {...state, messages};
  const {entries, now, policy, policyError} = await actionSnapshot(mailbox, scope, agent_id);
  const policyExpired = !!policy && now >= Date.parse(policy.expires_at);
  const eligibleTests = new Set(entries
    .filter(entry => entry.kind === 'continue_task' && entry.status === 'actionable')
    .map(entry => entry.taskId));
  const candidates = [];
  const counts = {actionable: 0, blocked: 0, waiting: 0, excluded: 0};
  for (const entry of entries) {
    if (entry.status !== 'actionable') {
      counts[entry.status]++;
    } else if (!isDirected(entry, scope, agent_id, eligibleTests)) {
      counts.excluded++;
    } else if (entry.kind !== 'inspect_message' && (!policy || policyExpired)) {
      counts.blocked++;
    } else {
      // Never pass mailbox IDs, reasons, payloads or suggested commands to a host.
      candidates.push({kind: entry.kind, key: candidateKey(agent_id, entry)});
      counts.actionable++;
    }
  }
  return {candidates, counts, policyConfigured: !!policy, policyError, policyExpired, observedAt: now};
}
