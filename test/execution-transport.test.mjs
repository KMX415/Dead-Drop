import test from 'node:test';
import assert from 'node:assert/strict';
import {manageExecution} from '../execute.mjs';
import {GitHubStore} from '../github.mjs';
import {fixture,fixed,proposal} from './helpers/execution-fixture.mjs';

const once=p=>manageExecution(['once'],p.options);
const status=p=>manageExecution(['status'],p.options);

test('a real GitHub probe of a public repository stops before branch access or backoff',async t=>{
  const {a}=await fixture(t,{room:false});
  const store=new GitHubStore(a.config.repo);
  const paths=[];
  store.api=async path=>{paths.push(path);return {private:false};};
  await assert.rejects(manageExecution(['listen'],{...a.options,store,
    sleep:async()=>assert.fail('Public repositories must not enter backoff')}),
    {code:'RELAY_PRIVATE_REQUIRED'});
  assert.deepEqual(paths,['repos/'+store.repo]);
  assert.equal((await status(a)).listener,'needs_attention');
  assert.equal(a.requests.length,0);
});

// Fail exactly one GitHub call, preserving the other account and lease checks.
function interrupt(store,method,code) {
  const original=store[method];
  store[method]=async()=>{
    store[method]=original;
    throw Object.assign(new Error('Private transport detail'),{status:code});
  };
}

for(const method of ['verify','read']) {
  test('a lost pre-dispatch '+method+' preserves the prepared turn until an explicit retry',async t=>{
    const f=await fixture(t);
    const {a,store}=f;
    assert.equal((await once(a)).reason,'accepted');
    a.options.store.probeRevision=async()=>({revision:store.revision.toString(16).padStart(40,'0')});
    store.afterWrite=async()=>{
      delete store.afterWrite;
      interrupt(a.options.store,method,503);
    };
    a.answers.push(proposal(fixed));
    await assert.rejects(manageExecution(['listen'],{...a.options,
      sleep:async()=>assert.fail('No automatic work retry')}),{status:503});
    const saved=await f.record(a);
    assert.equal(saved.pending.stage,'prepared');
    assert.equal(saved.turns,0);
    assert.equal(a.requests.length,0);
    assert.equal((await status(a)).listener,'needs_attention');
    assert.equal(store.state.workerRuns.length,1);
    const [run]=store.state.workerRuns;
    assert.equal(run.requestId,saved.pending.id);
    assert.equal(run.status,'running');
    assert.equal((await once(a)).reason,'review_requested');
    assert.equal(a.requests.length,1);
    assert.equal(store.state.workerRuns.length,1);
    assert.equal(store.state.workerRuns[0].id,run.id);
    assert.equal(store.state.workerRuns[0].status,'completed');
    assert.equal(store.state.claims.length,0);
  });
}

async function savedResult(t) {
  const f=await fixture(t,{room:false});
  const {a}=f;
  assert.equal((await once(a)).reason,'accepted');
  a.answers.push(()=>{
    interrupt(a.options.store,'verify',429);
    return proposal(fixed);
  });
  await assert.rejects(once(a),{status:429});
  const saved=await f.record(a);
  assert.equal(saved.turns,1);
  assert.equal(saved.pending.stage,'result');
  assert.deepEqual(saved.pending.answer,proposal(fixed));
  assert.equal(a.requests.length,1);
  assert.equal(f.cycle(),undefined);
  assert.doesNotMatch(JSON.stringify(await status(a)),/Private transport detail/);
  return f;
}

test('a lost account check after a model response preserves it for one exact delivery',async t=>{
  const f=await savedResult(t);
  const {a,store}=f;
  const {pending}=await f.record(a);
  assert.equal((await once(a)).reason,'review_requested');
  assert.equal(f.cycle().requestId,pending.id+'-review');
  assert.equal(store.state.workerRuns[0].finishRequestId,pending.id+'-finish');
  assert.equal(store.state.claims.length,0);
  const revision=store.revision;
  assert.equal((await once(a)).reason,'awaiting_verdict');
  assert.equal(store.revision,revision);
  assert.equal(a.requests.length,1);
});

for(const block of ['changed account','expired lease','revoked contact','expired plan']) {
  test('saved response cannot be published after '+block,async t=>{
    const f=await savedResult(t);
    const {a,b,store}=f;
    const revision=store.revision;
    if(block==='changed account')a.options.store.verify=async()=>'different-user';
    if(block==='expired lease')f.tick(300000);
    if(block==='revoked contact')await a.revoke(b);
    if(block==='expired plan')f.tick(3600000);
    assert.equal((await once(a)).status,block==='expired plan'?'expired':'held');
    assert.equal(store.revision,revision);
    assert.equal(f.cycle(),undefined);
    assert.equal(a.requests.length,1);
  });
}
