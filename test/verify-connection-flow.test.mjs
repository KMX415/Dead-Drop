import test from 'node:test';
import assert from 'node:assert/strict';
import {basename} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {runVerification} from '../verify-connection.mjs';
import {apply,fixture} from './helpers/connect-fixture.mjs';

async function plans(f) {
  const args=['--invite',f.locator,'--json'];
  const revision=f.revision(), files=await f.localFiles();
  const previews=[];
  for (const [worker,peer] of [[f.a,f.b],[f.b,f.a]]) {
    const preview=await runVerification(args,worker.options);
    assert.equal(preview.status,'preview',preview.next);
    assert.equal(preview.role,worker.role);
    assert.equal(preview.workerId,worker.id);
    assert.equal(preview.peerId,peer.id);
    assert.doesNotMatch(JSON.stringify(preview),/Unrelated private/);
    previews.push(preview);
    worker.confirm=sleep=>runVerification([...args,'--confirm',preview.confirmation],{...worker.options,sleep});
  }
  assert.notEqual(previews[0].confirmation,previews[1].confirmation);
  assert.equal(f.revision(),revision);
  assert.deepEqual(await f.localFiles(),files);
}

// Start the second operator only once the first one is actually waiting.
// Yield to the filesystem and the other worker without waiting ten real seconds.
async function exchange(first,second) {
  const ready=Promise.withResolvers();
  const sleep=async()=>{ready.resolve();await wait(20);};
  const started=first.confirm(sleep);
  assert.equal(await Promise.race([ready.promise,started]),undefined,'first worker should wait for peer');
  return Promise.all([started,second.confirm(sleep)]);
}

for (const version of [1,2]) for (const recipient of ['alice','bob']) {
  const same=recipient==='alice';
  test('automatic exchange on v'+version+' with '+(same?'one account':'two accounts'),{timeout:15000},async t=>{
    const f=await fixture(t,version,recipient);
    await f.accept();
    const {a,b}=f, before=f.snapshot(), revision=f.revision();
    const saved=async()=> (await f.localFiles()).filter(([path])=>!basename(path).startsWith('verification-'));
    const local=await saved();
    await plans(f);
    const results=await exchange(...(same?[b,a]:[a,b]));
    for (const result of results) assert.equal(result.status,'verified',result.next);
    const after=f.snapshot();
    assert.equal(f.revision(),revision+4,'only question, answer and two receipts');
    assert.equal(after.messages.length,3);
    const [question,answer]=after.messages.splice(1);
    assert.deepEqual(after,before,'preserve workers, unrelated unread mail, tasks and grants');
    assert.deepEqual(await saved(),local,'preserve local identities and settings');
    assert.deepEqual([question.kind,question.from,question.to,question.replyTo],['question',a.id,b.id,null]);
    assert.equal(question.requestId,'connection-question-'+before.invitations[0].id);
    assert.deepEqual([answer.kind,answer.from,answer.to,answer.replyTo],['answer',b.id,a.id,question.id]);
    assert.equal(answer.requestId,'wake-reply-'+question.id);
    assert.deepEqual([question.acknowledgedBy,answer.acknowledgedBy],[[b.id],[a.id]]);
    for (const result of results) {
      assert.equal(result.questionId,question.id);
      assert.equal(result.answerId,answer.id);
      assert.doesNotMatch(JSON.stringify(result),/Unrelated private/);
    }
    await f.check('verified');
    const files=await f.localFiles();
    for (const worker of [a,b]) assert.equal((await worker.confirm()).status,'verified');
    assert.equal(f.revision(),revision+4);
    assert.deepEqual(await f.localFiles(),files);
  });
}

test('a manual question followed by an automated exchange reuses the original message',async t=>{
  const f=await fixture(t,2,'bob');
  await f.accept();
  const [view]=await f.check('needs_question');
  const question=await apply(f.a,view.actions[0]);
  const revision=f.revision();
  await plans(f);
  const results=await exchange(f.a,f.b);
  for (const result of results) {
    assert.equal(result.status,'verified',result.next);
    assert.equal(result.questionId,question.id);
  }
  assert.equal(f.revision(),revision+3);
  await f.check('verified');
});

test('a native reply during verification is left for manual review without acknowledging either message',async t=>{
  const f=await fixture(t,1,'alice');
  await f.accept();
  await plans(f);
  const result=await f.a.confirm(async()=>{
    const [,view]=await f.check('waiting_for_answer');
    const [answer]=view.actions;
    answer.input.body='Private native answer';
    await apply(f.b,answer);
  });
  assert.equal(result.status,'manual_review',result.next);
  assert.doesNotMatch(JSON.stringify(result),/Private native answer/);
  assert.equal((await f.b.confirm()).status,'manual_review');
  assert.deepEqual(f.messages().map(m=>m.acknowledgedBy),[[],[],[]]);
  await f.check('waiting_for_receipts');
});
