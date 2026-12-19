import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {inspectPlan,validateJob,contentHash} from '../execution-plan.mjs';
import {startExecution} from '../execution.mjs';
import {manageExecution} from '../execute.mjs';
import {parseExecutionArgs} from '../execution-input.mjs';
import {evidenceRequestId} from '../evidence-source.mjs';
import {evidenceFixture} from './helpers/evidence-fixture.mjs';
import {fixed,proposal} from './helpers/execution-fixture.mjs';

const preview=f=>inspectPlan(f.b.config,f.b.options);
async function submit(f) {
  await f.a.authorize();
  await f.b.authorize();
  f.a.answers.push(proposal(fixed));
  assert.equal((await f.a.step()).reason,'accepted');
  assert.equal((await f.a.step()).reason,'review_requested');
}

test('source evidence is opt-in, reviewer only and mutually exclusive with plain peer questions',async t=>{
  const f=await evidenceFixture(t), c=f.b.config;
  const args=['plan','--role','reviewer','--task',c.taskId,'--path',c.path,'--project',c.project,
    '--base',c.base,'--provider','claude','--syntax','json','--share-file','--expires-at',c.expiresAt,
    '--evidence-source','reference.txt','--evidence-capability','review'];
  const plan=await manageExecution(args,f.b.options);
  assert.deepEqual(plan.config.investigation,c.investigation);
  assert.deepEqual(plan.investigation,{sourceHash:contentHash(f.reference),peers:[f.expert.id]});
  assert.match(plan.notice,/excerpt/);
  assert.doesNotMatch(JSON.stringify(plan),/OC-521|OC-999/);
  for(const extra of [['--evidence-peer',f.expert.id],['--room',c.taskId],['--evidence-source','other.txt']]){
    assert.throws(()=>parseExecutionArgs([...args,...extra]));
  }
  assert.throws(()=>parseExecutionArgs(args.slice(0,-2)));
  const saved={agentId:c.agentId,repo:c.repo,login:f.b.login};
  for(const changes of [{role:'builder'},{maxTurns:1},{roomId:c.taskId},{evidencePeer:f.expert.id},
    {investigation:{path:c.path,capability:'review'}},{investigation:{path:'../ref',capability:'review'}},
    {investigation:{path:'reference.txt',capability:'*'}},{investigation:{...c.investigation,peers:[]}}]){
    assert.throws(()=>validateJob({...c,...changes},saved));
  }
});

test('a plan confirms at most three ready experts with current scope and capability',async t=>{
  const f=await evidenceFixture(t);
  const first=await preview(f);
  await f.addExpert('Unqualified','writing');
  const busy=await f.addExpert('Busy');
  f.store.state.agents[busy.id].profile.availability='busy';
  const stale=await f.addExpert('Expired');
  f.store.state.agents[stale.id].profile.availableUntil=f.b.options.now();
  const elsewhere=await f.addExpert('Other');
  f.store.state.agents[elsewhere.id].profile.paths=['example.json'];
  const revoked=await f.addExpert('Revoked');
  await f.b.revoke(revoked);
  assert.deepEqual((await preview(f)).investigation,first.investigation);
  const ids=[f.expert.id];
  for(const alias of ['Second','Third','Fourth'])ids.push((await f.addExpert(alias)).id);
  const current=await preview(f);
  assert.deepEqual(current.investigation.peers,ids.sort().slice(0,3));
  assert.notEqual(current.confirm,first.confirm);
  await assert.rejects(startExecution(f.b.config,first.confirm,f.b.options),/confirm/);
  assert.equal(f.b.requests.length,0);
});

test('only the approved source and proposal paths may be shared',async t=>{
  const f=await evidenceFixture(t);
  const file=join(f.b.directory,'autonomy.json');
  const policy=JSON.parse(await readFile(file,'utf8'));
  await writeFile(file,JSON.stringify({...policy,allowed_paths:['example.json']}));
  await assert.rejects(preview(f),/review scope/);
  await writeFile(file,JSON.stringify(policy));
  await f.b.revoke(f.expert);
  await assert.rejects(preview(f),/No available trusted expert/);
  assert.equal(f.store.state.messages.length,0);
});

test('automatic selection falls back only before sending and never redirects a delivered question',async t=>{
  const f=await evidenceFixture(t);
  await f.addExpert('Fallback');
  const [primary,backup]=(await preview(f)).investigation.peers;
  await submit(f);
  const late=await f.addExpert('LateArrival');
  f.b.answers.push(()=>{
    f.store.state.agents[primary].profile.availability='busy';
    return {summary:f.question,action:'ask'};
  });
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  const j=await f.record(f.b);
  assert.deepEqual(j.investigation.peers,[primary,backup]);
  assert.equal(j.questions[0].peerId,backup);
  const [q]=f.store.state.messages;
  assert.equal(q.to,backup);
  assert.notEqual(q.to,late.id);
  assert.equal(q.requestId,evidenceRequestId(q.requestId.slice(0,36),f.b.config.taskId,
    f.b.config.base,'reference.txt',contentHash(f.reference)));
  f.store.state.agents[primary].profile.availability='available';
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  await f.b.revoke({id:backup});
  assert.equal((await f.b.step()).status,'held');
  assert.equal(f.store.state.messages.length,1);
  assert.equal(f.b.requests.length,1);
});

test('a late unapproved worker never replaces an unavailable expert or spends an idle turn',async t=>{
  const f=await evidenceFixture(t);
  await submit(f);
  await f.addExpert('Unapproved');
  const expert=f.store.state.agents[f.expert.id];
  expert.profile.availability='busy';
  assert.equal((await f.b.step()).reason,'no_trusted_expert');
  assert.equal(f.b.requests.length,0);
  assert.equal(f.store.state.messages.length,0);
  expert.profile.availability='available';
  f.b.answers.push({action:'ask',summary:f.question});
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  assert.equal(f.store.state.messages[0].to,f.expert.id);
});

test('a failed availability refresh retries the saved question without another model call',async t=>{
  const f=await evidenceFixture(t);
  await submit(f);
  f.b.answers.push(()=>{
    const read=f.store.read;
    f.store.read=async()=>{
      f.store.read=read;
      throw Object.assign(new Error('network timeout'),{status:503});
    };
    return {action:'ask',summary:f.question};
  });
  await assert.rejects(f.b.step(),/network timeout/);
  assert.equal((await f.record(f.b)).pending.stage,'result');
  assert.equal(f.store.state.messages.length,0);
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  assert.equal(f.b.requests.length,1);
  assert.equal(f.store.state.messages.length,1);
  assert.equal(f.store.state.messages[0].to,f.expert.id);
});
