import test from 'node:test';
import assert from 'node:assert/strict';
import {call} from '../tools.mjs';
import {apply,fixture} from './helpers/connect-fixture.mjs';

for (const version of [1,2]) for (const recipient of ['alice','bob']) {
  test('invitation to verified receipts on v'+version+' with '+(recipient==='alice'?'one account':'two accounts'),async t=>{
    const f=await fixture(t,version,recipient);
    const {a,b,check}=f;
    await check();
    await f.accept();
    const [sender,receiver]=await check('needs_question');
    assert.deepEqual(receiver.actions,[]);
    assert.equal(sender.actions.length,1);
    const [question]=sender.actions;
    assert.equal(question.input.kind,'question');
    assert.equal(question.input.to,b.id);
    assert.deepEqual((await check('needs_question'))[0].actions,sender.actions);
    const q=await apply(a,question);
    f.advance();
    const [waiting,respond]=await check('waiting_for_answer');
    assert.deepEqual(waiting.actions,[]);
    assert.equal(respond.actions.length,1,'no receipt before a linked answer');
    assert.equal((await apply(a,question)).id,q.id);
    assert.equal(f.messages().length,2);
    const answer=respond.actions.find(action=>action.tool==='send_message');
    assert.equal(answer.input.kind,'answer');
    assert.equal(answer.input.to,a.id);
    assert.equal(answer.input.reply_to,q.id);
    const reply=await apply(b,answer);
    f.advance();
    assert.equal((await apply(b,answer)).id,reply.id);
    const [received,answered]=await check('waiting_for_receipts');
    assert.deepEqual(received.actions.map(a=>a.input.message_id),[reply.id]);
    assert.deepEqual(answered.actions.map(a=>a.input.message_id),[q.id]);
    await apply(b,answered.actions[0]);
    const [last,done]=await check('waiting_for_receipts');
    assert.deepEqual(done.actions,[]);
    await apply(a,last.actions[0]);
    for (const view of await check('verified'))assert.deepEqual(view.actions,[]);
    assert.deepEqual(f.messages().map(m=>m.acknowledgedBy),[[],[b.id],[a.id]]);
  });
}

test('a login-wide question cannot verify an exact connection or trigger a replacement draft',async t=>{
  const {a,b,accept,check,messages}=await fixture(t,2,'alice');
  await accept();
  const [sender]=await check('needs_question');
  const {input}=sender.actions[0];
  await call(a.box,'send_message',{...input,agent_id:a.id,to:b.login});
  for(const view of await check('conflict'))assert.deepEqual(view.actions,[]);
  assert.equal(messages().length,2);
  assert.deepEqual(messages().at(-1).acknowledgedBy,[]);
});
