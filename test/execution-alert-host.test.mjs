import test from 'node:test';
import assert from 'node:assert/strict';
import { formatExecutionAlerts, formatHosts, inspectHosts } from '../host-status.mjs';
import { runSettings } from '../settings.mjs';
import { manageExecution } from '../execute.mjs';
import { resolveExecution } from '../execution.mjs';
import { fixture, fixed, proposal } from './helpers/execution-fixture.mjs';

async function heldBuilder(t) {
  const f = await fixture(t,{consultant:true,auto:false});
  const {a,b,consultant} = f;
  a.config.consultation = {peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  await a.step();
  a.answers.push({action:'hold',summary:'Should I keep the private marker Indigo-314?'});
  assert.equal((await a.step()).reason,'provider_requested_decision');
  return f;
}

async function reports(f) {
  const {a,store} = f;
  const {directory,env,now} = a.options;
  const before = await f.record(a);
  const revision = store.revision;
  const hosts = await inspectHosts(directory,env,now());
  const json = await runSettings(['--json'],a.options);
  const text = [formatHosts(hosts),await runSettings([],a.options),await runSettings(['--details'],a.options)];
  assert.deepEqual(JSON.parse(json).hosts.alerts,hosts.alerts);
  assert.doesNotMatch(JSON.stringify([hosts,json,text]),/Indigo-314|Orchid-389|[a-f0-9]{64}|author\/|other\//);
  assert.deepEqual(await f.record(a),before);
  assert.equal(store.revision,revision);
  return {alerts:hosts.alerts,text};
}

test('host and settings show a private decision prompt without acknowledging it or disclosing alert IDs',async t=>{
  const f = await heldBuilder(t);
  const {a} = f;
  const {event} = await manageExecution(['alerts'],a.options);
  const {alerts,text} = await reports(f);
  assert.deepEqual(alerts,{
    status:'pending',desktop:false,
    event:{kind:'clarification',remainingTurns:2,expiresAt:a.config.expiresAt,delivery:'off',next:'node execute.mjs decision'},
  });
  for (const output of text) {
    assert.match(output,/Builder needs your answer.*2 turns left.*expires/);
    assert.match(output,/node execute.mjs decision/);
    assert.match(output,/node execute.mjs alerts --desktop on/);
    assert.ok(!output.includes(event.id));
  }
  await manageExecution(['alerts','--ack',event.id],a.options);
  const acked = await reports(f);
  assert.equal(acked.alerts.status,'acknowledged');
  for (const output of acked.text) {
    assert.match(output,/Alert acknowledged/);
    assert.doesNotMatch(output,/--desktop on/);
  }
  assert.equal((await f.record(a)).status,'held');
  f.tick(3600001);
  const expired = await reports(f);
  assert.equal(expired.alerts.event,undefined);
  for (const output of expired.text) assert.doesNotMatch(output,/Builder needs your answer|node execute.mjs decision/);
});

test('a posted proposal with a missing receipt asks for a check without exposing the answer',async t=>{
  const f = await heldBuilder(t);
  const {a} = f;
  const answer = 'Keep the original label. Local note Orchid-389.';
  const preview = await resolveExecution(answer,undefined,a.options);
  await resolveExecution(answer,preview.confirm,a.options);
  assert.equal((await reports(f)).alerts.event,undefined);
  a.answers.push(proposal(fixed));
  const backend = a.options.store, read = backend.read;
  backend.read = async (...args)=>{
    if (f.cycle()) {
      backend.read = read;
      throw new Error('Cannot inspect published proposal');
    }
    return read(...args);
  };
  assert.equal((await a.step()).reason,'operator_review_required');
  const {alerts,text} = await reports(f);
  assert.equal(alerts.event.kind,'receipt');
  for (const output of text) {
    assert.match(output,/Check the submission receipt.*1 turn left/);
    assert.match(output,/node execute.mjs decision/);
    assert.doesNotMatch(output,/Builder needs your answer/);
  }
  await manageExecution(['reconcile'],a.options);
  assert.equal((await reports(f)).alerts.event,undefined);
});

test('desktop delivery and local acknowledgement remain distinct in operator output',()=>{
  const event = {kind:'clarification',remainingTurns:2,expiresAt:'2030-01-01T00:00:00.000Z'};
  for (const [delivery,label] of [['accepted','desktop request accepted'],['failed','desktop request failed'],
    ['uncertain','desktop delivery unconfirmed'],['pending','desktop request pending']]) {
    const lines = formatExecutionAlerts({desktop:true,status:'pending',event:{...event,delivery}});
    assert.ok(lines.some(line=>line.includes('Alert pending') && line.includes(label)));
    assert.doesNotMatch(lines.join('\n'),/acknowledged/);
  }
  const acknowledged = formatExecutionAlerts({desktop:true,status:'acknowledged',event:{...event,delivery:'off'}});
  assert.doesNotMatch(acknowledged.join('\n'),/pending|--desktop on|desktop alerts off/);
  assert.match(formatExecutionAlerts({status:'unavailable'}).join('\n'),/unavailable.*node execute.mjs alerts/);
});
