import assert from 'node:assert/strict';
import test from 'node:test';
import {failoverFixture} from './helpers/failover-fixture.mjs';

test('a refusal becoming due during inspection waits for classification before any further turn',async t=>{
  const f=await failoverFixture(t);
  const {b,primary,backup}=f;
  await f.configure();
  await f.ask();
  await primary.respond(()=>{
    f.tick(1);
    return {action:'hold'};
  });
  const [question,answer]=f.snapshot().messages;
  assert.equal(JSON.parse(answer.body).status,'no_excerpt');

  // The expert clock is 1 ms ahead. Let the reviewer's clock catch up
  // during the first inspection, without changing any message or receipt.
  f.tick(-1);
  const store=b.options.store,read=store.read;
  store.read=async()=>{
    store.read=read;
    const snapshot=await read();
    const reply=snapshot.state.messages[1];
    Object.defineProperty(reply,'createdAt',{get(){
      if(b.options.now()<answer.createdAt)f.tick(1);
      return answer.createdAt;
    }});
    return snapshot;
  };

  const result=await b.step();
  assert.equal(b.options.now(),answer.createdAt);
  assert.deepEqual([result.reason,result.turns,b.requests.length],['awaiting_answer',1,1]);
  assert.deepEqual(f.snapshot().messages,[question,answer]);
  assert.equal((await b.step()).reason,'awaiting_answer');
  const [first,decline,next]=f.snapshot().messages;
  assert.equal(first.evidenceClosed.reason,'no_excerpt');
  assert.deepEqual(decline.acknowledgedBy,[b.id]);
  assert.equal(next.to,backup.id);
  assert.equal(b.requests.length,1);
});
