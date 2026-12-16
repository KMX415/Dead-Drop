import { createHash, randomUUID } from 'node:crypto';
import { validateWorker } from './config.mjs';
import { accessDiagnostic } from './github.mjs';
import { wakeCandidates } from './wake-candidates.mjs';

const presets = {
  conservative: {activeSeconds: 60, idleSeconds: 300},
  balanced: {activeSeconds: 15, idleSeconds: 300},
  active: {activeSeconds: 10, idleSeconds: 120},
};

export function listenerOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['preset', 'activeSeconds', 'idleSeconds'].includes(key))) {
    throw new Error('Expected preset, activeSeconds or idleSeconds in runtime/listener.json');
  }
  const {preset = 'balanced'} = input;
  if (typeof preset !== 'string' || !Object.hasOwn(presets, preset)) {
    throw new Error('Listener preset must be conservative, balanced or active');
  }
  const options = {preset, ...presets[preset], ...input};
  const {activeSeconds, idleSeconds} = options;
  if (!Number.isInteger(activeSeconds) || activeSeconds < 10 || activeSeconds > 300 ||
      !Number.isInteger(idleSeconds) || idleSeconds < activeSeconds || idleSeconds > 3600) {
    throw new Error('Use whole seconds: activeSeconds 10–300, idleSeconds from activeSeconds to 3600');
  }
  return options;
}

function interval(options, elapsed) {
  if (elapsed < 120_000) return options.activeSeconds;
  if (elapsed < 600_000) return Math.min(options.idleSeconds, Math.max(60, options.activeSeconds));
  return options.idleSeconds;
}

function failure(error, attempts, options) {
  const diagnostic = accessDiagnostic(error);
  const rateLimited = error.status === 429 || error.retryAfterMs > 0;
  const reason = diagnostic ?? (rateLimited ? 'GitHub rate limit. Waiting before retry.'
    : [401, 403, 404].includes(error.status) ? 'Check GitHub sign-in, repository permissions and mailbox branch.'
    : 'Mailbox check failed. Run npm run doctor to inspect access, network and storage.');
  const delay = Math.min(900, options.activeSeconds * 2 ** Math.min(attempts, 8));
  return {reason, seconds: Math.max(delay, Math.ceil((error.retryAfterMs || 0) / 1000))};
}

export function workerKey(saved) {
  return createHash('sha256').update(JSON.stringify([saved.repo, saved.login, saved.agentId])).digest('hex');
}

// Only read the coordination store. An observation is a hint to a host, never a
// message acknowledgement, a worker lease, or permission to perform an action.
export function createListener({mailbox, saved, options = listenerOptions(), messagesOnly = false,
  previous, now = Date.now}) {
  const store = mailbox.store;
  validateWorker(saved, store.repo, mailbox.login);
  const binding = workerKey(saved);
  const prior = previous?.binding === binding && previous.messagesOnly === messagesOnly ? previous : null;
  let pending = new Set(prior?.keys ?? []);
  let signal = prior?.signal ?? null;
  let snapshot;
  let revision;
  let activeAt = now();
  let failures = prior?.failures ?? 0;
  let retryAt = prior?.failures ? prior.nextCheckAt : 0;
  let reason = prior?.reason;

  function result(seconds, fields) {
    const observedAt = now();
    return {binding, messagesOnly, observedAt, nextCheckAt: observedAt + seconds * 1000,
      keys: [...pending], signal, failures, ...fields};
  }

  return async function check(onSnapshot) {
    if (retryAt > now()) {
      return result(0, {failures: Math.max(failures, 1), reason, nextCheckAt: retryAt});
    }
    try {
      const head = await store.probeRevision();
      const refresh = !snapshot || head.revision !== revision;
      if (refresh) {
        validateWorker(saved, store.repo, await store.verify());
        // Pin contents and every segment to the probed commit. A lagging or
        // concurrently advancing branch must never poison the cache.
        snapshot = (await store.read(head.revision)).state;
        revision = head.revision;
      }
      const selection = await wakeCandidates(mailbox, {agent_id: saved.agentId, state: snapshot, messagesOnly});
      const {candidates, counts, policyConfigured, policyError, policyExpired} = selection;
      const added = candidates.filter(item => !pending.has(item.key));
      // A bounded host may drain only part of a batch. Signal the remaining
      // work once on a change, but never spin on a stationary backlog.
      const changed = candidates.length > 0 && (added.length > 0 || candidates.length !== pending.size);
      if (changed && !refresh) validateWorker(saved, store.repo, await store.verify());
      if (changed || (refresh && failures === 0)) activeAt = now();
      if (changed) {
        signal = {id: randomUUID(), at: activeAt, added: added.length,
          kinds: [...new Set(candidates.map(item => item.kind))]};
      }
      if (!candidates.length) signal = null;
      pending = new Set(candidates.map(item => item.key));
      failures = 0;
      retryAt = 0;
      const policy = policyError ? 'invalid' : policyExpired ? 'expired' : policyConfigured ? 'configured' : 'absent';
      // Optional local observer. Keep the snapshot out of the persistent journal.
      onSnapshot?.(snapshot);
      return result(interval(options, now() - activeAt), {counts, policy, refresh, changed});
    } catch (error) {
      // Don't deliver from cached context after an outage or access change.
      snapshot = undefined;
      const problem = failure(error, ++failures, options);
      reason = problem.reason;
      retryAt = now() + problem.seconds * 1000;
      return result(problem.seconds, {reason, nextCheckAt: retryAt});
    }
  };
}
