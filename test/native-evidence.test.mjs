import assert from 'node:assert/strict';
import test from 'node:test';
import {join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parseNativeOptions, validateNativeConfig} from '../native-config.mjs';
import {readJSON, writeJSON} from '../listener-state.mjs';
import {manageNative, inspectNative} from '../wake.mjs';
import {evidenceFixture} from './helpers/evidence-fixture.mjs';
import {change} from './helpers/execution-fixture.mjs';

const journal = f => readJSON(join(f.expert.directory,'native-wake-state.json'));
const checkIdle = async f => {
  assert.equal(f.prompts.length,0);
  assert.deepEqual((await journal(f)).turns,[]);
};

test('citation access is a distinct, single-turn, opt-in root configuration',()=>{
  const saved = {repo:'team/mailbox',login:'owner',agentId:'owner/'+randomUUID()};
  const options = ['--provider','codex','--peer','review/'+randomUUID(),'--hours','1','--reply','--max-turns','1'];
  const source = ['--evidence-task',randomUUID(),'--evidence-project',resolve('.'),
    '--evidence-base','a'.repeat(40),'--evidence-source','spec.md','--share-source'];
  const parse = (args,room) => parseNativeOptions(saved,args,Date.now(),room);
  const draft = parse([...options,...source]);
  assert.equal(draft.evidence.path,'spec.md');
  assert.throws(()=>validateNativeConfig(draft,saved)); // on disk, both pins are mandatory
  const config = {...draft,evidence:{...draft.evidence,sourceHash:'0'.repeat(64),taskHash:'1'.repeat(64)}};
  assert.deepEqual(validateNativeConfig(config,saved),config);
  assert.throws(()=>validateNativeConfig({...config,evidence:{...config.evidence,extra:true}},saved));
  for(const args of [
    [...options,'--share-source'], [...options,...source.slice(0,-1)],
    [...options.slice(0,-2),...source], [...options.filter(v=>v!=='--reply'),...source],
    [...options,...source,'--peer','extra/'+randomUUID()], [...options,...source,'--kinds','handoff'],
    [...options,...source,'--history-pairs','1'], [...options,...source,'--share-source'],
    ['--provider','cursor','--acknowledge-cursor-access',...options.slice(2),...source],
    ...['HEAD','abc'].map(value=>[...options,...source.map(v=>v==='a'.repeat(40)?value:v)]),
    ...['../key','/dir','secrets.txt','*.txt'].map(value=>[...options,...source.map(v=>v==='spec.md'?value:v)]),
  ])assert.throws(()=>parse(args));
  assert.throws(()=>parse([...options,...source],randomUUID()));
});

test('configuration checks local review and contact scope before sharing a source',async t=>{
  const f=await evidenceFixture(t);
  const policy=join(f.expert.directory,'autonomy.json');
  const original=await readJSON(policy);
  await writeJSON(policy,{...original,allowed_paths:['example.json']});
  await assert.rejects(f.configure(),/policy/);
  await writeJSON(policy,original);
  f.native.env.DEAD_DROP_TOOLS='check_inbox,send_message,acknowledge_message';
  await assert.rejects(f.configure(),/unrestricted/);
  delete f.native.env.DEAD_DROP_TOOLS;
  await f.expert.revoke(f.b);
  await assert.rejects(f.configure(),/contact/);
  assert.equal(await journal(f),undefined);
});

test('a generic native listener never sends a reserved question to a model',async t=>{
  const f=await evidenceFixture(t);
  await manageNative('configure',f.settings.slice(0,9),f.native);
  await f.ask();
  await f.respond();
  await checkIdle(f);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
});

test('an expert ignores other conversations and checks the exact reviewer receipt before dispatch',async t=>{
  const f=await evidenceFixture(t);
  const status=await f.configure();
  assert.equal(status.sourceEvidence,true);
  assert.doesNotMatch(JSON.stringify(status),/reference.txt|example.json/);
  await f.b.box.send({agent_id:f.b.id,to:f.expert.id,kind:'question',body:'Other discussion?',request_id:'ordinary'});
  await f.respond();
  await checkIdle(f);
  await f.ask();
  const state=f.snapshot(), q=state.messages.at(-1);
  const run=state.workerRuns.at(-1);
  const before=structuredClone(state);
  for (const [record,field,value] of [
    [q,'body','Different question?'],
    [q,'owner','other-user'],
    [run,'finishFingerprint','0'.repeat(64)],
    [f.task(),'title','Replacement task'],
    [f.cycle(),'reviewerId',f.a.id],
    [f.cycle(),'phase','approved'],
  ]){
    const saved=record[field];
    record[field]=value;
    f.store.revision++;
    if(field==='owner') await f.respond(); // filtered before receipt selection
    else await assert.rejects(f.respond());
    await checkIdle(f);
    record[field]=saved;
  }
  assert.deepEqual(state,before);
  f.store.revision++;
  await f.respond();
  assert.equal(f.prompts.length,1);
  assert.doesNotMatch(f.prompts[0],/Other discussion|OC-999|reference.txt|example.json/);
  assert.deepEqual((await journal(f)).sessions,{});
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
});

test('review policy is rechecked at publication and a pending citation cannot be redirected',async t=>{
  const f=await evidenceFixture(t);
  await f.configure();
  await f.ask();
  const policy=join(f.expert.directory,'autonomy.json');
  const original=await readJSON(policy);
  f.store.onWrite=async()=>writeJSON(policy,{...original,allowed_kinds:['implementation']});
  await assert.rejects(f.respond(),/policy/);
  assert.equal((await journal(f)).turns[0].status,'pending');
  assert.equal(f.snapshot().messages.length,1);
  delete f.store.onWrite;
  await writeJSON(policy,original);
  f.snapshot().messages[0].body='What else can you share?';
  f.store.revision++;
  await assert.rejects(f.respond(),/changed|receipt/);
  assert.equal(f.prompts.length,1);
  assert.equal(f.snapshot().messages.length,1);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
});

test('lost delivery reconciles only its exact citation after review has advanced',async t=>{
  const f=await evidenceFixture(t);
  await f.configure();
  await f.ask();
  f.store.afterWrite=async()=>{throw Error('lost response');};
  await assert.rejects(f.respond(),/lost response/);
  delete f.store.afterWrite;
  assert.equal((await journal(f)).turns[0].status,'pending');
  f.b.answers.push(change);
  await f.b.step();
  assert.equal(f.cycle().phase,'changes_requested');
  const [q,a]=f.snapshot().messages;
  const original=q.body;
  q.body='Changed question';
  await assert.rejects(f.respond(),/changed/);
  q.body=original;
  const previous=f.store.revision;
  await f.respond();
  const [turn]=(await journal(f)).turns;
  assert.deepEqual([turn.status,turn.answerId],['sent',a.id]);
  assert.equal(f.prompts.length,1);
  assert.equal(f.store.revision,previous);
  assert.equal((await inspectNative(f.expert.directory,f.native.env)).status,'exhausted');
});
