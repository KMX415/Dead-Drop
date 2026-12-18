import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {requestChange} from '../execution-model.mjs';
import {executionStatus,resolveExecution} from '../execution.mjs';
import {decisionActions} from '../decision-window.mjs';
import {inspectExecutionAlerts} from '../execution-alerts.mjs';
import {fixture} from './helpers/execution-fixture.mjs';

const hold={action:'hold',summary:'Which view should I use?'};
const advice={suggestion:'Compact',why:'The current preview has room for seven letters.'};
const proposed={...hold,...advice};
const consultation={canAsk:false,exchanges:[]};
const sample={role:'builder',provider:'codex',path:'example.json',source:'{}',consultation,
  task:{title:'Choose a view',description:'Prefer matching the current preview.',acceptance:['A label is required.']},
  checks:{syntax:'json',contains:[],excludes:[]}};

test('suggestions are optional and use just the existing builder turn',async()=>{
  for(const result of [hold,proposed]){
    let calls=0;
    const response=await requestChange({...sample,invoke:async({prompt})=>{
      calls++;
      assert.match(prompt,/neither choice has support/);
      return {text:JSON.stringify(result)};
    }});
    assert.deepEqual(response,result);
    assert.equal(calls,1);
  }
});
test('only a complete, screened suggestion on a consulting builder hold is allowed',async()=>{
  const invalid=[{...hold,suggestion:'Compact'}, {...hold,why:advice.why},
    {...proposed,suggestion:'A\nB'},{...proposed,why:' '},{...proposed,suggestion:'x'.repeat(121)},
    {...proposed,why:'x'.repeat(201)},{...proposed,why:'api_key=secret'}, {...proposed,action:'ask'}];
  const run=(text,more)=>requestChange({...sample,...more,invoke:async()=>({text})});
  for(const reply of invalid)await assert.rejects(run(JSON.stringify(reply)),{code:'PROVIDER_OUTPUT'});
  for(const more of [{consultation:undefined},{role:'reviewer',consultation:undefined,candidate:'{}'},
    {operatorDecision:{question:hold.summary,answer:'Label'}}])
    await assert.rejects(run(JSON.stringify(proposed),more),{code:'PROVIDER_OUTPUT'});
  await assert.rejects(run(JSON.stringify(proposed).replace('{','{"why":"duplicate",')),{code:'PROVIDER_OUTPUT'});
});

test('private recommendation is bound to the hold, has no authority and can be overridden',async t=>{
  const f=await fixture(t,{consultant:true,auto:false});
  const {a,consultant,store}=f;
  a.config.consultation={peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await f.b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push(proposed);
  assert.equal((await a.step()).reason,'provider_requested_decision');
  const alerts=await inspectExecutionAlerts(a.directory,a.options.env,a.options.now());
  const visible=await executionStatus(a.directory,a.options.now());
  assert.doesNotMatch(JSON.stringify([store.state,alerts,visible]),/Compact|seven letters/);
  const view=decisionActions(a.options,alerts.event.id,'open');
  const data=await view('details');
  assert.equal(data.suggestion,advice.suggestion);
  assert.equal(data.why,advice.why);
  const report=await executionStatus(a.directory,a.options.now(),{decision:true});
  assert.deepEqual(report.untrustedAdvice,advice);
  const preview=await resolveExecution('Standard',undefined,a.options);
  assert.equal(preview.answer,'Standard');
  assert.equal(a.requests.length,1);
  const j=await f.record(a);
  const path=join(a.directory,'execution',j.id+'.json');
  const changed=structuredClone(j);
  changed.decisionReceipt.advice.suggestion='A different answer';
  await writeFile(path,JSON.stringify(changed));
  await assert.rejects(resolveExecution('Standard',preview.confirm,a.options));
  assert.equal(await view('details'),null);
  await writeFile(path,JSON.stringify(j));
  await resolveExecution('Standard',preview.confirm,a.options);
  assert.equal((await f.record(a)).resolution.answer,'Standard');
  assert.equal(a.requests.length,1);
});
