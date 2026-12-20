import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cp} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {readJSON} from '../listener-state.mjs';
import {nativeExpert} from './helpers/evidence-fixture.mjs';
import {failoverFixture} from './helpers/failover-fixture.mjs';

const journal = directory => readJSON(join(directory,'native-wake-state.json'));
const launching = state => state.messages.length === 1 && state.messages[0].evidenceDispatch?.launch;

async function setup(t,v2=true) {
  const f = await failoverFixture(t,{v2});
  await f.configure();
  await f.ask();
  return f;
}

function oneReply(f) {
  const {messages} = f.snapshot();
  assert.equal(messages.length,2);
  const [q,a] = messages;
  assert.deepEqual(q.acknowledgedBy,[f.primary.id]);
  assert.deepEqual([a.kind,a.from,a.replyTo],['answer',f.primary.id,q.id]);
}

test('a cloned preparation can win launch only once, even before the winner answers',async t=>{
  const f = await setup(t);
  const {primary,store} = f;
  const directory = join(f.folder,'copy');
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let copy, winner, firstAttempt;
  store.onWrite = async state=>{
    if (!launching(state)) return;
    delete store.onWrite;
    firstAttempt = launching(state);
    // Same identity and pending intent, separate host and listener lock.
    await cp(primary.directory,directory,{recursive:true,filter:path=>!path.endsWith('listener.lock')});
    copy = nativeExpert(t,{...primary.native,directory},primary.settings);
    winner = copy.respond(async()=>{
      started.resolve();
      await finish.promise;
      return {action:'cite',start:2,end:2};
    });
    await Promise.race([started.promise,winner]);
  };
  // Let the original process encounter the conflicting revision while
  // there is still no answer or acknowledgement to suppress its turn.
  const [loser] = await Promise.allSettled([primary.respond()]);
  const during = f.snapshot();
  finish.resolve();
  await winner;
  if (loser.status === 'rejected') assert.match(loser.reason.message,/launch|dispatch|pickup|provider/i);
  assert.ok(firstAttempt);
  assert.ok(launching(during));
  assert.notEqual(launching(during),firstAttempt);
  assert.deepEqual(during.messages[0].acknowledgedBy,[]);
  assert.deepEqual([primary.prompts.length,copy.prompts.length],[0,1]);
  assert.deepEqual((await journal(primary.directory)).turns,[]);
  assert.equal((await journal(directory)).turns[0].status,'sent');
  oneReply(f);
});

test('launch survives repeated CAS conflicts and a lost commit response without replay',async t=>{
  const f = await setup(t,false);
  const attempts = [];
  f.store.onWrite = state=>{
    if (!launching(state)) return;
    attempts.push(launching(state));
    if (attempts.length < 3) f.store.revision++;
  };
  f.store.afterWrite = state=>{
    if (launching(state)) throw Object.assign(new Error('Lost launch response'),{uncertain:true});
  };
  await f.primary.respond();
  assert.equal(attempts.length,3);
  assert.equal(new Set(attempts).size,1);
  assert.equal(f.snapshot().messages[0].evidenceDispatch.launch,attempts[2]);
  assert.equal(f.primary.prompts.length,1);
  oneReply(f);
});

test('a changed launch receipt blocks both answer publication and reconciliation',async t=>{
  const f = await setup(t);
  const dispatch = ()=>f.snapshot().messages[0].evidenceDispatch;
  let original;
  await assert.rejects(f.primary.respond(()=>{
    original = dispatch().launch;
    dispatch().launch = randomUUID();
    f.store.revision++;
    return {action:'cite',start:2,end:2};
  }));
  assert.ok(original);
  assert.equal((await journal(f.primary.directory)).turns[0].status,'pending');
  await assert.rejects(f.primary.respond());
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
  assert.equal(f.snapshot().messages.length,1);
  dispatch().launch = original;
  f.store.revision++;
  f.store.afterWrite = ()=>{throw Object.assign(new Error('Lost answer response'),{uncertain:true});};
  await assert.rejects(f.primary.respond(),/Lost answer response/);
  oneReply(f);
  dispatch().launch = randomUUID();
  f.store.revision++;
  await assert.rejects(f.primary.respond(),/pickup|dispatch|launch/i);
  assert.equal((await journal(f.primary.directory)).turns[0].status,'pending');
  dispatch().launch = original;
  const revision = ++f.store.revision;
  await f.primary.respond();
  assert.equal(f.store.revision,revision);
  assert.equal((await journal(f.primary.directory)).turns[0].status,'sent');
  assert.equal(f.primary.prompts.length,1);
  oneReply(f);
});
