import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture, source, fixed, proposal, approved, change} from './helpers/execution-fixture.mjs';

async function accepted(t, options) {
  const f = await fixture(t, options);
  assert.equal((await f.a.step()).reason, 'accepted');
  return f;
}

async function submitted(t, options) {
  const f = await accepted(t, options);
  f.a.answers.push(proposal(fixed));
  assert.equal((await f.a.step()).reason, 'review_requested');
  return f;
}

// A later wake must not spend another turn or publish a held result.
async function assertHeld(f, worker, calls) {
  const revision = f.store.revision;
  assert.equal((await worker.step()).status, 'held');
  assert.equal(f.store.revision, revision);
  assert.equal(worker.requests.length, calls);
  assert.equal(f.task().status, 'in_progress');
  const files = await readdir(join(f.a.directory,'execution'));
  assert.equal(files.some(file => file.endsWith('.approved.json')), false);
  assert.equal(await readFile(join(f.project,'example.json'),'utf8'), source);
}

for (const reason of ['revoked contact','expired lease','interrupted provider','changed account']) {
  test('a builder stops after dispatch on '+reason+' without submitting or silently replaying', async t => {
    const f = await accepted(t, {room:reason !== 'expired lease'});
    const {a,b} = f;
    const task = structuredClone(f.task());
    let interrupted = false;
    a.answers.push(async () => {
      if (reason === 'revoked contact') await a.revoke(b);
      if (reason === 'expired lease') f.tick(5*60*1000);
      if (reason === 'changed account') a.options.store.verify = async () => 'other-login';
      interrupted = true;
      if (reason === 'interrupted provider') throw new Error('private provider diagnostic');
      return proposal(fixed);
    });
    const result = await a.step();
    assert.equal(interrupted,true);
    assert.equal(result.status,'held');
    assert.equal(result.turns,1);
    assert.doesNotMatch(JSON.stringify(result),/private provider diagnostic/);
    assert.deepEqual(f.task(),task);
    assert.equal(f.cycle(),undefined);
    assert.equal(b.requests.length,0);
    if (reason === 'interrupted provider') {
      assert.equal(result.reason,'unknown_provider_outcome');
      assert.equal((await f.record(a)).pending.stage,'dispatched');
    }
    await assertHeld(f,a,1);
  });
}

test('a different worker’s overlapping claim prevents dispatch and remains untouched', async t => {
  const f = await accepted(t);
  const {a,b,store} = f;
  const claim = await b.box.claim({agent_id:b.id,task:'Other work',branch:'other',
    paths:['example.json'],lease_minutes:15});
  assert.equal(claim.claimed,true);
  const before = structuredClone(store.state);
  a.answers.push(proposal(fixed));
  assert.equal((await a.step()).status,'held');
  assert.deepEqual(store.state,before);
  await assertHeld(f,a,0);
});

test('a changed candidate that would pass the local checks never reaches the reviewer', async t => {
  const f = await submitted(t);
  const {b,store} = f;
  const submission = f.cycle().history[0];
  submission.artifacts[1] = 'part-0:'+Buffer.from('{"count":2,"label":"different"}').toString('base64url');
  const revision = ++store.revision;
  b.answers.push(approved);
  assert.equal((await b.step()).status,'held');
  assert.equal(store.revision,revision);
  assert.equal(f.cycle().phase,'awaiting_review');
  await assertHeld(f,b,0);
});

test('a stale verdict cannot approve a later candidate even with the right reviewer', async t => {
  const f = await accepted(t);
  const {a,b,store} = f;
  a.answers.push(proposal('{"count":2}'),proposal(fixed));
  b.answers.push(change,approved);
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'changes_requested');
  const original = f.cycle().history.at(-1).artifacts;
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'review_approved');
  const verdict = f.cycle().history.at(-1);
  assert.notDeepEqual(verdict.artifacts,original);
  verdict.artifacts = original;
  const revision = ++store.revision;
  assert.equal((await a.step()).status,'held');
  assert.equal(store.revision,revision);
  await assertHeld(f,a,2);
});

test('exhausted validation repairs stay local and cannot trigger a review', async t => {
  const f = await accepted(t,{turns:2,room:false});
  const {a,b} = f;
  a.answers.push(proposal('{"count":"2"}'),proposal('{"count":0}'),proposal(fixed));
  assert.equal((await a.step()).reason,'repair_validation');
  assert.equal((await a.step()).reason,'validation_budget');
  assert.equal(f.cycle(),undefined);
  assert.equal(f.store.state.claims.length,0);
  assert.equal((await b.step()).status,'waiting');
  assert.equal(b.requests.length,0);
  await assertHeld(f,a,2);
});

test('an exhausted review holds both workers even when more model turns remain', async t => {
  const f = await submitted(t,{rounds:1,turns:3});
  const {a,b} = f;
  b.answers.push(change,approved);
  assert.equal((await b.step()).reason,'review_budget');
  assert.equal(f.cycle().phase,'exhausted');
  assert.equal((await a.step()).status,'held');
  await assertHeld(f,b,1);
  await assertHeld(f,a,1);
  assert.equal(f.snapshot().reviewCycles.length,1);
  assert.equal(f.cycle().round,1);
});
