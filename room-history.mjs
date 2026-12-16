import { safeNativeText } from './native-selection.mjs';

// Rebuild just this peer's answered questions. Never forward the general room
// recap, objectives, task prose, unsolicited messages or private local notes.
export function recoverExchanges(state, item, config, turns) {
  if (config.roomId !== state.room?.id || !config.roomId || state.room.status !== 'open' ||
      !config.peers.includes(item.peer) || item.kind !== 'question') return [];
  const self = config.agentId;
  const messages = new Map();
  for (const m of state.messages) {
    if (typeof m?.id === 'string') messages.set(m.id, messages.has(m.id) ? null : m);
  }
  const current = messages.get(item.id);
  if (current?.from !== item.peer || current.to !== self || current.kind !== 'question') return [];
  const confirmed = new Map(turns.filter(t => t.status === 'sent').map(t => [t.id,t.answerId]));
  const replies = new Map();
  for (const a of messages.values()) {
    if (a?.kind !== 'answer' || a.from !== self || a.to !== item.peer || !a.replyTo) continue;
    replies.set(a.replyTo, replies.has(a.replyTo) ? null : a);
  }
  const pairs = [];
  let remaining = config.historyPairs;
  let bytes = 0;
  const newest = [...messages.values()].filter(q => q?.kind === 'question' && q.from === item.peer &&
    q.to === self && Number.isSafeInteger(q.sequence) && q.sequence > 0 && q.sequence < current.sequence)
    .sort((a,b) => b.sequence-a.sequence);
  for (const q of newest) {
    const answer = replies.get(q.id);
    if (!answer || !Number.isSafeInteger(answer.sequence) || answer.sequence <= q.sequence ||
        !Array.isArray(q.acknowledgedBy) || !q.acknowledgedBy.includes(self) ||
        (q.owner !== undefined && q.owner !== state.agents[item.peer]?.owner) ||
        (answer.owner !== undefined && answer.owner !== state.agents[self]?.owner) ||
        !safeNativeText(q.body) || !safeNativeText(answer.body)) continue;
    if (confirmed.get(q.id) !== answer.id) {
      if (!remaining) continue;
      remaining--;
    }
    const pair = {question:q.body,answer:answer.body};
    bytes += Buffer.byteLength(JSON.stringify(pair));
    if (bytes > 12000) break;
    pairs.unshift(pair);
    if (pairs.length === 5) break;
  }
  return pairs;
}
