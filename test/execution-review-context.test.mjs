import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {contentHash} from '../execution-plan.mjs';
import {fixture,source,fixed,proposal,approved} from './helpers/execution-fixture.mjs';

const marked='{"count":2,"label":"demo","temporary":true}\n';
const removeMarker={action:'request_changes',summary:'Remove the temporary marker before approval.'};

async function resubmitted(t,{thirdRound=false}={}) {
  const rounds=thirdRound?3:2;
  const f=await fixture(t,{crossOwner:true,turns:rounds,rounds});
  const {a,b}=f;
  const prompts=[];
  const invoke=b.options.invoke;
  b.options.invoke=async request=>{
    prompts.push(request.prompt);
    return invoke(request);
  };
  a.answers.push(proposal(marked),proposal(thirdRound?'{"count":2}':fixed));
  b.answers.push(removeMarker);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal(f.cycle().round,2);
  assert.equal(a.requests[1].feedback,removeMarker.summary);
  assert.ok(a.requests.every(data=>!Object.hasOwn(data,'previousReview')));
  return {...f,prompts};
}

test('the revisiting reviewer sees its own requested change and the revised file without unrelated history',async t=>{
  const f=await resubmitted(t);
  const {a,b,prompts}=f;
  b.answers.push(approved);
  assert.equal((await b.step()).reason,'review_approved');
  const {title,description,acceptance}=f.task();
  const shared={task:{title,description,acceptance},path:b.config.path,source,checks:b.config.checks};
  assert.deepEqual(b.requests,[
    {...shared,candidate:marked},
    {...shared,candidate:fixed,previousReview:{round:1,...removeMarker}},
  ]);
  const cycle=f.cycle();
  const hidden=[a.id,b.id,cycle.id,cycle.taskId,cycle.requestId,cycle.history[1].requestId,
    cycle.history[0].artifacts[0],cycle.history[1].artifacts[0],cycle.history[0].summary];
  for(const prompt of prompts)for(const value of hidden)assert.ok(!prompt.includes(value));
  const completed=await a.step();
  assert.equal(completed.reason,'proposal_approved');
  assert.equal(completed.sha256,contentHash(fixed));
  assert.equal(f.task().status,'completed');
  assert.equal(f.store.state.workerRuns.length,4);
  assert.equal(f.store.state.claims.length,0);
});

test('a third review gets just the most recent request for changes',async t=>{
  const f=await resubmitted(t,{thirdRound:true});
  const {a,b}=f;
  const restoreLabel={action:'request_changes',summary:'Restore the original demo label.'};
  b.answers.push(restoreLabel,approved);
  a.answers.push(proposal(fixed));
  assert.equal((await b.step()).reason,'changes_requested');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'review_approved');
  assert.deepEqual(b.requests[2].previousReview,{round:2,...restoreLabel});
  assert.ok(!f.prompts[2].includes(removeMarker.summary));
  assert.equal((await a.step()).reason,'proposal_approved');
});

test('an older reviewer journal without a receipt holds the next round without calling the model',async t=>{
  const f=await resubmitted(t);
  const {b,store}=f;
  // Earlier versions recorded the request for changes without pinning its digest.
  const {reviewDigest,...legacy}=await f.record(b);
  assert.ok(reviewDigest);
  await writeFile(join(b.directory,'execution',legacy.id+'.json'),JSON.stringify(legacy));
  const before=await store.read();
  b.answers.push(approved);
  const result=await b.step();
  assert.equal(result.status,'held');
  assert.equal(result.reason,'operator_review_required');
  assert.deepEqual(await b.step(),result);
  assert.equal(b.requests.length,1);
  assert.deepEqual(await f.record(b),{...legacy,status:'held',reason:'operator_review_required'});
  assert.deepEqual(await store.read(),before);
  assert.equal(await readFile(join(f.project,'example.json'),'utf8'),source);
});

for(const field of ['actor','summary','artifacts']) {
  test('tampering with the previous review '+field+' stops the next review before dispatch',async t=>{
    const f=await resubmitted(t);
    const {a,b,store}=f;
    const [,review,resubmission]=f.cycle().history;
    if(field==='actor')review.actorId=a.id;
    else if(field==='summary')review.summary='Please put the temporary marker back.';
    else {
      // A well-formed reference to the new proposal cannot attest to the old one.
      const current=resubmission.artifacts[0].split(':')[1];
      assert.notEqual(review.artifacts[0],'checked:'+current);
      review.artifacts=['checked:'+current];
    }
    const revision=++store.revision;
    b.answers.push(approved);
    const result=await b.step();
    assert.equal(result.status,'held');
    assert.equal(result.turns,1);
    assert.equal(b.requests.length,1);
    assert.equal(store.revision,revision);
    assert.equal(f.cycle().phase,'awaiting_review');
    assert.equal(f.task().status,'in_progress');
  });
}
