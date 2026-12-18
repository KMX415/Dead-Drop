import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {manageExecution} from '../execute.mjs';
import {dismissExecution,executionStatus,resolveExecution} from '../execution.mjs';
import {fixture,fixed,proposal} from './helpers/execution-fixture.mjs';

const explanation='Missing a private review prerequisite.';
async function heldReview(t) {
  const f=await fixture(t,{crossOwner:true});
  const {a,b}=f;
  a.answers.push(proposal(fixed));
  b.answers.push({action:'hold',summary:explanation});
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  const revision=f.store.revision;
  const result=await b.step();
  assert.equal(result.status,'held');
  assert.equal(result.reason,'provider_requested_decision');
  assert.ok(!JSON.stringify(result).includes(explanation));
  assert.equal(f.store.revision,revision+2); // Only the reservation and blocked receipt.
  return f;
}

test('a held reviewer keeps its reason private and inspectable without a verdict or a resume path',async t=>{
  const {a,b,record,store}=await heldReview(t);
  const before=await store.read();
  assert.ok(!JSON.stringify(before).includes(explanation));
  const journal=await record(b);
  assert.equal(journal.decision,explanation);
  assert.equal(journal.pending,undefined);
  assert.equal(journal.decisionReceipt,undefined);
  const offline={...b.options,store:{repo:store.repo}};
  const details=await manageExecution(['decision'],offline);
  assert.equal(details.untrustedSummary,explanation);
  assert.match(details.next,/without a verdict/);
  assert.equal(details.untrustedAdvice,undefined);
  const status=await manageExecution(['status'],offline);
  assert.equal(status.alert,undefined);
  assert.ok(!JSON.stringify(status).includes(explanation));
  assert.equal((await executionStatus(b.directory)).untrustedSummary,undefined);
  assert.equal((await manageExecution(['decision'],a.options)).untrustedSummary,undefined);
  await assert.rejects(resolveExecution('Proceed',undefined,b.options),{code:'DECISION_UNAVAILABLE'});
  await assert.rejects(dismissExecution(undefined,b.options),{code:'DECISION_UNAVAILABLE'});
  assert.equal((await b.step()).status,'held');
  assert.equal((await a.step()).reason,'awaiting_verdict');
  assert.equal(b.requests.length,1);
  assert.deepEqual(await record(b),journal);
  assert.deepEqual(await store.read(),before);
});

test('reviewer inspection hides missing, unsafe, unrelated and out-of-scope explanations',async t=>{
  const {a,b,record,store}=await heldReview(t);
  const inspect=()=>manageExecution(['decision'],b.options);
  await assert.rejects(manageExecution(['decision'],{...b.options,env:{DEAD_DROP_TOOLS:'restricted'}}),/restricted/);
  const journal=await record(b);
  const file=join(b.directory,'execution',journal.id+'.json');
  for(const decision of [undefined,{},'password=synthetic','\u001b[2J','x'.repeat(501),'\ud800']) {
    await writeFile(file,JSON.stringify({...journal,decision}));
    assert.equal((await inspect()).untrustedSummary,undefined);
  }
  await writeFile(file,JSON.stringify({...journal,reason:'operator_review_required'}));
  assert.equal((await inspect()).untrustedSummary,undefined);
  await writeFile(file,JSON.stringify(journal));
  await writeFile(join(b.directory,'mailbox-worker.json'),JSON.stringify({agentId:a.id,login:a.login,repo:store.repo}));
  assert.deepEqual(await inspect(),{status:'different_scope'});
});
