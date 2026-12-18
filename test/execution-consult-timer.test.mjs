import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fixture} from './helpers/execution-fixture.mjs';

// Trigger guard ticks at exact points in the provider turn, without sleeps.
async function setup(t) {
  const f=await fixture(t,{room:false,consultant:true,auto:false});
  const {a}=f;
  a.config.consultation={peerId:f.consultant.id,maxQuestions:1};
  await a.authorize();
  assert.equal((await a.step()).reason,'accepted');
  const {id}=await f.record(a);
  const journal=join(a.directory,'execution',id+'.json');
  const timer={stages:[],stopped:Promise.withResolvers(),unref(){}};
  t.mock.method(globalThis,'setInterval',tick=>{
    timer.stages.push(JSON.parse(readFileSync(journal,'utf8')).pending.stage);
    timer.tick=tick;
    return timer;
  });
  t.mock.method(globalThis,'clearInterval',handle=>{
    if(handle===timer) {
      timer.cleared=true;
      timer.stopped.resolve();
    }
  });
  a.answers.push({action:'ask',summary:'Should the count be numeric?'});
  return {...f,timer};
}

test('the guard timer only runs against a durable dispatch and drains before saving the result',async t=>{
  const {a,timer,record}=await setup(t);
  const invoke=a.options.invoke;
  let checks=0;
  const blocked=Promise.withResolvers();
  a.options.invoke=async request=>{
    a.options.checkChannel=async()=>{
      checks++;
      if(checks===1)await blocked.promise;
    };
    timer.tick();
    timer.tick();
    return invoke(request);
  };
  const step=a.step();
  // Both ticks share one pending check. Even the final guard after the
  // provider response must wait for it, before mutating the journal.
  await Promise.race([timer.stopped.promise,step]);
  const stage=(await record(a)).pending?.stage;
  const beforeRelease=checks;
  blocked.resolve();
  assert.equal((await step).reason,'awaiting_answer');
  assert.deepEqual(timer.stages,['dispatched']);
  assert.equal(beforeRelease,1);
  assert.equal(stage,'dispatched');
  assert.equal(a.requests.length,1);
});

test('a guard failure while a provider is running still cancels the turn before publication',async t=>{
  const {a,timer,snapshot}=await setup(t);
  let cancelled=false;
  a.options.invoke=async ({signal})=>{
    a.options.checkChannel=async()=>{throw new Error('Channel stopped');};
    const aborted=new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    timer.tick();
    await aborted;
    cancelled=true;
    return {text:JSON.stringify(a.answers.shift())};
  };
  const result=await a.step();
  assert.equal(cancelled,true);
  assert.equal(timer.cleared,true);
  assert.equal(result.reason,'unknown_provider_outcome');
  assert.equal(snapshot().messages.length,0);
});
