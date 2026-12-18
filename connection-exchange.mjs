export const questionText = 'Dead Drop connection check. Can you confirm receipt with one linked answer?';
export const answerText = 'Dead Drop connection check received.';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const worker = id => typeof id === 'string' && /^[a-z0-9-]{1,39}\//i.test(id) &&
  uuid.test(id.slice(id.indexOf('/') + 1).toLowerCase());
const validText = (value,max) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && value.trim() === value;

function validMessage(messages, m, from, to, earliest) {
  return typeof m.id === 'string' && uuid.test(m.id) &&
    Number.isSafeInteger(m.sequence) && m.sequence > 0 &&
    Number.isSafeInteger(m.createdAt) && m.createdAt >= earliest &&
    m.from === from && m.owner === from.split('/')[0] && m.to === to &&
    validText(m.body,4000) && validText(m.requestId,120) &&
    Array.isArray(m.acknowledgedBy) && (m.acknowledgedBy.length === 0 ||
      (m.acknowledgedBy.length === 1 && m.acknowledgedBy[0] === to)) &&
    messages.filter(other => other.id === m.id || other.sequence === m.sequence ||
      (other.from === from && other.requestId === m.requestId)).length === 1;
}

const send = input => ({tool:'send_message',input});
const acknowledge = message_id => ({tool:'acknowledge_message',input:{message_id}});
const result = (status,next,action) => ({status,next,actions:action ? [action] : []});
const conflict = () => result('conflict','Check both clocks, the invitation, message links and receipts before sending anything else.');

// The caller validates the accepted invitation and passes the full mailbox snapshot.
// Recheck after each write. Never acknowledge a question ahead of a recorded answer.
export function connectionExchange(messages, invitation, role, now=Date.now(), {automatic=false}={}) {
  if (!['inviter','recipient'].includes(role) || invitation?.status !== 'accepted' ||
      !Array.isArray(messages) || messages.some(m => !m || typeof m !== 'object' || Array.isArray(m))) return conflict();
  const {id,inviterId,acceptedBy,acceptedAt} = invitation;
  if (typeof id !== 'string' || !uuid.test(id) || !Number.isSafeInteger(acceptedAt) || !Number.isSafeInteger(now) || acceptedAt > now ||
      !worker(inviterId) || !worker(acceptedBy) || inviterId.toLowerCase() === acceptedBy.toLowerCase()) return conflict();
  const inviter = role === 'inviter';
  const questionKey = 'connection-question-' + id;
  const confirmation = answerText + ' ' + id;
  const questions = messages.filter(m => m.requestId === questionKey);
  const [question] = questions;
  if (!question) {
    // A surviving receipt for this invitation is evidence of a missing
    // question. Never draft another question over an incomplete record.
    if (messages.some(m => m.from === acceptedBy && m.body === confirmation)) return conflict();
    return inviter
      ? result('needs_question','Send the connection question once, then recheck.',
          send({to:acceptedBy,kind:'question',body:questionText,request_id:questionKey}))
      : result('needs_question','Wait for the inviter to send the connection question.');
  }
  if (questions.length !== 1 || question.createdAt > now || !validMessage(messages,question,inviterId,acceptedBy,acceptedAt) ||
      question.kind !== 'question' || question.replyTo !== null || question.depth !== 0 ||
      question.body !== questionText) return conflict();

  // Use the native and scheduled handler's exact key. If a handler answers
  // after this read, a stale draft can replay or conflict but cannot append.
  const answerKey = 'wake-reply-' + question.id;
  const replies = messages.filter(m => m.replyTo === question.id || m.requestId === answerKey ||
    (m.from === acceptedBy && m.body === confirmation));
  if (!replies.length) {
    if (automatic && question.acknowledgedBy.length) {
      return result('manual_review','The question was marked read without a linked answer. Check the other handler before proceeding.');
    }
    return inviter
      ? result('waiting_for_answer','Wait for the recipient to reply to this question.')
      : result('waiting_for_answer','If no other agent is handling this check, send the linked answer and recheck.',
          send({to:inviterId,kind:'answer',body:confirmation,request_id:answerKey,reply_to:question.id}));
  }
  const [answer] = replies;
  if (replies.length !== 1 || answer.createdAt > now || !validMessage(messages,answer,acceptedBy,inviterId,question.createdAt) ||
      answer.kind !== 'answer' || answer.replyTo !== question.id || answer.depth !== 1 ||
      answer.sequence <= question.sequence || messages.indexOf(answer) <= messages.indexOf(question) ||
      (answer.body.startsWith(answerText + ' ') && uuid.test(answer.body.slice(answerText.length+1)) &&
        answer.body !== confirmation) ||
      (answer.requestId.startsWith('wake-reply-') && answer.requestId !== answerKey)) return conflict();

  // A native agent can reply in its own words. Only the supervised flow
  // may mark such a message read, even when its link is otherwise valid.
  if (automatic && (answer.requestId !== answerKey || answer.body !== confirmation)) {
    return result('manual_review','Inspect the linked answer manually before acknowledging it. Do not send a replacement.');
  }
  if (question.acknowledgedBy.length && answer.acknowledgedBy.length) {
    return result('verified','Both workers acknowledged the exchange. For one new question, preview node wake.mjs plan --invite LOCATOR --provider PROVIDER. Approve automation separately.');
  }
  const incoming = inviter ? answer : question;
  return incoming.acknowledgedBy.length
    ? result('waiting_for_receipts','Wait for the other worker to acknowledge receipt.')
    : result('waiting_for_receipts',inviter ? 'Acknowledge the answer without replying.' :
        'Acknowledge the question without sending another answer.',acknowledge(incoming.id));
}
