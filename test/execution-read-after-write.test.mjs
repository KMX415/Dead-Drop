import test from 'node:test';
import assert from 'node:assert/strict';
import {GitHubStore,emptyState} from '../github.mjs';
import {resolveExecution} from '../execution.mjs';
import {fixture,fixed,proposal} from './helpers/execution-fixture.mjs';

const head='a'.repeat(40);
test('v1 publication returns the commit for receipt reads, distinct from the mailbox blob',async()=>{
  const store=new GitHubStore('example/private');
  const state=emptyState();
  const blob='b'.repeat(40);
  const paths=[];
  store.api=async(path,method='GET')=>{
    paths.push(path);
    if(method==='PUT')return {content:{sha:blob},commit:{sha:head}};
    if(path==='repos/example/private')return {private:true};
    return {sha:blob,encoding:'base64',content:Buffer.from(JSON.stringify(state)).toString('base64')};
  };
  const written=await store.write(state,'previous-blob');
  assert.deepEqual(written,{head});
  assert.deepEqual(await store.read(written.head),{state,sha:blob});
  assert.equal(paths.at(-1),'repos/example/private/contents/mailbox.json?ref='+head);
  store.api=async()=>({commit:{sha:'main'}});
  await assert.rejects(store.write(state,blob),{uncertain:true});
  store.api=async()=>({content:{sha:blob}});
  await assert.rejects(store.write(state,blob),{uncertain:true});
});

for(const mismatch of [false,true]) {
  test(mismatch?'a mismatched pinned receipt cannot fall back to a valid branch or republish':
    'a resumed builder reconciles its exact publication while the branch still shows the lease',async t=>{
    const f=await fixture(t,{room:false,consultant:true,auto:false});
    const {a,store}=f;
    a.config.consultation={peerId:f.consultant.id,maxQuestions:1};
    await a.authorize();
    await f.b.authorize();
    assert.equal((await a.step()).reason,'accepted');
    a.answers.push({action:'hold',summary:'Should the label stay?'});
    assert.equal((await a.step()).status,'held');
    const answer='Keep the original label.';
    const {confirm}=await resolveExecution(answer,undefined,a.options);
    await resolveExecution(answer,confirm,a.options);

    let lease,publications=0;
    const reads=[];
    a.options.store.write=async(state,sha,options)=>{
      if(state.reviewCycles?.length) {
        lease=await store.read();
        publications++;
      }
      await store.write(state,sha,options);
      return {head:lease?head:'c'.repeat(40)};
    };
    a.options.store.read=async revision=>{
      if(!lease)return store.read();
      reads.push(revision);
      const published=await store.read();
      if(revision!==head)return mismatch?published:lease;
      if(mismatch)published.state.workerRuns.at(-1).resultEvidence[0]='0'.repeat(64);
      return published;
    };

    a.answers.push(proposal(fixed));
    const result=await a.step();
    assert.equal(lease.state.workerRuns.at(-1).status,'running');
    assert.equal(store.state.workerRuns.at(-1).status,'completed');
    assert.deepEqual(reads,[head]);
    assert.equal(publications,1);
    assert.equal(a.requests.length,2);
    assert.equal(f.cycle().history.length,1);
    if(mismatch) {
      assert.equal(result.status,'held');
      assert.equal((await f.record(a)).pending.stage,'result');
    } else {
      assert.equal(result.reason,'review_requested');
      assert.equal((await f.record(a)).pending,undefined);
    }
  });
}
