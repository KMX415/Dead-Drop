import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {manageExecution} from '../execute.mjs';
import {contentHash} from '../execution-plan.mjs';
import {fixture,source,fixed,proposal,approved,change} from './helpers/execution-fixture.mjs';

// Both listeners see the same mailbox. Advance time only when every live
// participant sleeps so a slow Git read cannot consume the other worker's lease.
async function listen(f,...peers) {
  let active=peers.length, ticks=0;
  const waits=[];
  function advance() {
    if(!active || waits.length!==active)return;
    const pending=waits.splice(0);
    if(++ticks>500) {
      for(const w of pending)w.reject(new Error('Execution listeners did not settle'));
      return;
    }
    f.tick(Math.max(1,...pending.map(w=>w.ms)));
    for(const w of pending)w.resolve();
  }
  const sleep=ms=>new Promise((resolve,reject)=>{
    waits.push({ms,resolve,reject});
    advance();
  });
  const settled=await Promise.allSettled(peers.map(async p=>{
    const seen=new Set();
    p.options.store.probeRevision=async()=>{
      seen.add(f.store.revision);
      return {revision:f.store.revision.toString(16).padStart(40,'0')};
    };
    try {
      const result=await manageExecution(['listen'],{...p.options,sleep});
      return {result,seen};
    } finally {
      active--;
      advance();
    }
  }));
  // Let both monitors release their locks before the fixture is removed.
  const failure=settled.find(r=>r.status==='rejected');
  if(failure)throw failure.reason;
  return settled.map(r=>r.value);
}

test('two authorized room listeners revise and approve a proposal without manual steps', {timeout:60000}, async t=>{
  const f=await fixture(t,{crossOwner:true,turns:2,rounds:2});
  const {a,b}=f;
  const first='{"count":2}';
  a.answers.push(proposal(first),proposal(fixed));
  b.answers.push(change,approved);
  const [builder,reviewer]=await listen(f,a,b);

  for(const {result,seen} of [builder,reviewer]) {
    assert.equal(result.status,'completed',result.reason);
    assert.equal(result.turns,2);
    assert.equal(result.maxTurns,2);
    assert.ok(seen.size>=2,'listener must observe multiple revisions');
  }
  assert.equal(builder.result.reason,'proposal_approved');
  assert.equal(reviewer.result.reason,'review_approved');
  assert.equal(a.requests.length,2);
  assert.equal(a.requests[1].feedback,change.summary);
  assert.deepEqual(b.requests.map(r=>r.candidate),[first,fixed]);
  assert.deepEqual(f.cycle().history.map(h=>[h.actorId,h.action,h.round]),[
    [a.id,'submit',1],[b.id,'request_changes',1],[a.id,'resubmit',2],[b.id,'approve',2],
  ]);
  assert.equal(f.cycle().phase,'approved');
  assert.equal(f.cycle().history.at(-1).taskRevision,f.task().revision-1);
  assert.equal(f.task().status,'completed');
  assert.equal(f.store.state.tasks?.length??0,0);
  assert.equal(f.store.state.claims.length,0);
  assert.equal(f.store.state.workerRuns.length,4);
  assert.ok(f.store.state.workerRuns.every(run=>run.status==='completed'));
  const saved=await f.record(a);
  assert.equal(builder.result.output,'runtime/execution/'+saved.id+'.approved.json');
  const output=JSON.parse(await readFile(join(a.directory,'execution',saved.id+'.approved.json'),'utf8'));
  assert.equal(builder.result.sha256,contentHash(fixed));
  assert.deepEqual(output,{base:a.config.base,path:a.config.path,content:fixed,sha256:contentHash(fixed)});
  assert.equal(await readFile(join(f.project,'example.json'),'utf8'),source);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a provider hold ends listening without spending a second turn or submitting a review', {timeout:30000}, async t=>{
  const f=await fixture(t,{room:false});
  const {a}=f;
  a.answers.push({action:'hold',summary:'Please clarify which label to keep.'},proposal(fixed));
  const [{result}]=await listen(f,a);
  assert.equal(result.status,'held');
  assert.equal(result.reason,'provider_requested_decision');
  assert.equal(result.turns,1);
  assert.equal(a.requests.length,1);
  assert.equal(f.cycle(),undefined);
  assert.equal(f.store.state.claims.length,0);
  assert.equal(f.store.state.workerRuns.length,1);
  assert.equal(f.store.state.workerRuns[0].status,'blocked');
  assert.equal((await manageExecution(['status'],a.options)).reason,result.reason);
  assert.equal(f.git('status','--porcelain'),'');
});
