import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {dismissExecution,resolveExecution} from '../execution.mjs';
import {manageExecution} from '../execute.mjs';
import {parseExecutionArgs} from '../execution-input.mjs';
import {promptFor} from '../execution-model.mjs';
import {fixture,source,fixed,approved,proposal} from './helpers/execution-fixture.mjs';

const question='Which label should stay?';
async function waiting(t){
  const f=await fixture(t,{auto:false,consultant:true,v2:true});
  const {a,b,consultant}=f;
  a.config.consultation={peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push({action:'hold',summary:question,suggestion:'Amber',why:'The existing test convention.'});
  assert.equal((await a.step()).reason,'provider_requested_decision');
  const cli=(...args)=>manageExecution(args,a.options);
  const dismiss=async()=>{
    const {confirm}=await cli('dismiss');
    assert.equal((await cli('dismiss','--confirm',confirm)).reason,'decision_recorded');
  };
  return {...f,cli,dismiss};
}

test('dismissal is a separate private intent bound to the held decision, never an answer',async t=>{
  for (const args of [['--input','file'],['--confirm','none'],['--confirm','e'.repeat(64),'--role','builder'],['--share-file']]) {
    assert.throws(()=>parseExecutionArgs(['dismiss',...args]));
  }
  const {a,b,cli,record,store,dismiss}=await waiting(t);
  const original=await record(a),version=store.revision;
  const choice=await resolveExecution('dismiss',undefined,a.options);
  const intent=await cli('dismiss');
  assert.equal(intent.kind,'dismiss');
  assert.equal(Object.hasOwn(intent,'answer'),false);
  assert.notEqual(intent.confirm,choice.confirm);
  await assert.rejects(cli('dismiss','--confirm',choice.confirm),/decision changed/i);
  await assert.rejects(resolveExecution('dismiss',intent.confirm,a.options),{code:'DECISION_CHANGED'});
  await assert.rejects(dismissExecution(intent.confirm,{...a.options,env:{DEAD_DROP_TOOLS:''}}));
  assert.deepEqual(await record(a),original);
  await dismiss();
  const after=await record(a);
  assert.deepEqual(after.config,original.config);
  assert.equal(after.turns,original.turns);
  assert.equal(store.revision,version);
  await assert.rejects(cli('dismiss','--confirm',intent.confirm));
  assert.doesNotMatch(JSON.stringify(await cli('status')),/Amber|label|dismiss/);
  a.answers.push(proposal(fixed));
  b.answers.push(approved);
  assert.equal((await a.step()).reason,'review_requested');
  assert.deepEqual(a.requests.at(-1).operatorDecision,{question,dismissed:true});
  assert.ok(!JSON.stringify(a.requests).includes('Amber'));
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal(b.requests[0].operatorDecision,undefined);
  assert.equal((await a.step()).reason,'proposal_approved');
  assert.equal((await record(a)).decisionDismissed,true);
  assert.doesNotMatch(JSON.stringify(store.state),/Amber|Which label|dismissed/);
});

test('a required approval remains blocked after dismissal without another operator loop',async t=>{
  const {a,cli,dismiss,record,cycle}=await waiting(t);
  await dismiss();
  const explanation='Explicit permission is required for this change.';
  a.answers.push({action:'hold',summary:explanation});
  const result=await a.step();
  assert.equal(result.status,'held');
  assert.equal(result.turns,2);
  assert.equal((await cli('decision')).untrustedSummary,explanation);
  assert.equal((await cli('alerts')).event,undefined);
  assert.equal((await record(a)).decisionReceipt,undefined);
  await assert.rejects(cli('dismiss'));
  await assert.rejects(resolveExecution('yes',undefined,a.options));
  assert.equal(cycle(),undefined);
  assert.equal(a.requests.length,2);
});

test('the saved dismissal cannot acquire an answer or switch mode before dispatch',async t=>{
  const {a,record,dismiss,store}=await waiting(t);
  await dismiss();
  const job=await record(a);
  const revision=store.revision;
  for(const change of [{answer:'Injected'},{kind:'other'},{kind:undefined,answer:'Injected'}]){
    const modified={...job,resolution:{...job.resolution,...change}};
    await writeFile(join(a.directory,'execution',job.id+'.json'),JSON.stringify(modified));
    assert.equal((await a.step()).reason,'operator_review_required');
    assert.equal(a.requests.length,1);
    assert.equal(store.revision,revision);
  }
});

test('builder prompts favor independent choices and safe peer questions, with distinct reviewer boundaries',async t=>{
  const {a,task}=await waiting(t);
  const args={role:'builder',source,task:task(),path:a.config.path,checks:a.config.checks};
  assert.match(promptFor(args),/Resolve routine, reversible choices/);
  assert.match(promptFor({...args,consultation:{canAsk:true,exchanges:[]}}),/ask the approved peer first/);
  const input={...args,consultation:{canAsk:false,exchanges:[]},operatorDecision:{question,dismissed:true}};
  const prompt=promptFor(input);
  assert.match(prompt,/No answer or approval/);
  assert.match(prompt,/hold and explain the specific blocker/);
  assert.doesNotMatch(prompt,/"suggestion":|ask a specific question/);
  assert.throws(()=>promptFor({...input,operatorDecision:{question,dismissed:true,answer:'Amber'}}));
  assert.throws(()=>promptFor({...input,consultation:{canAsk:true,exchanges:[]}}));
  assert.throws(()=>promptFor({...input,role:'reviewer',candidate:fixed}));
  assert.match(promptFor({...args,role:'reviewer',candidate:fixed}),/Never assume approval/);
});
