import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {readJSON,writeJSON} from '../listener-state.mjs';
import {nativeSummary} from '../native-wake.mjs';
import {failoverFixture} from './helpers/failover-fixture.mjs';

// Interrupt the first attempt at the store boundary. Deny readback too, so
// the old listener cannot reconcile the write before the next listener starts.
async function interrupt(t,{commit=true,v2=true,reviewMinutes}={}) {
  const f=await failoverFixture(t,{v2});
  if(reviewMinutes)f.b.config.expiresAt=new Date(Date.now()+reviewMinutes*60000).toISOString();
  await f.configure();
  await f.ask();
  const {primary}=f;
  const file=join(primary.directory,'native-wake-state.json');
  const {store}=primary.native;
  const {read,write}=store;
  const unclaimed=await read();
  const offline=async()=>{throw new Error('Synthetic disconnect');};
  let journal,attempt;
  store.write=async(state,...args)=>{
    journal=await readJSON(file);
    attempt=structuredClone(state.messages[0]);
    if(commit)await write(state,...args);
    store.read=offline;
    return offline();
  };
  await assert.rejects(primary.respond());
  Object.assign(store,{read,write});
  assert.ok(journal?.prepared,'intent must reach disk before pickup');
  assert.deepEqual(await readJSON(file),journal);
  assert.deepEqual(journal.turns,[]);
  assert.deepEqual(primary.prompts,[]);
  assert.doesNotMatch(JSON.stringify(journal),/Orchid|OC-521|reference\.txt/);
  const config=await readJSON(join(primary.directory,'native-wake.json'));
  const status=nativeSummary({config,journal});
  assert.equal(status.pickupPending,true);
  assert.equal(status.used,0);
  assert.match(attempt.evidenceDispatch.prepared,/^[a-f0-9]{64}$/);
  assert.equal(attempt.evidenceDispatch.prepared,journal.prepared.proof);
  assert.equal(attempt.evidenceDispatch.launch,undefined);
  assert.ok(!JSON.stringify(attempt).includes(journal.prepared.nonce));
  for(const value of [journal.prepared.nonce,journal.prepared.proof,attempt.evidencePickup.id])
    assert.ok(!JSON.stringify(status).includes(value));
  return {...f,file,journal,attempt,unclaimed};
}

for(const v2 of [false,true])test('a restarted expert finishes an accepted lookup after the pickup cutoff (v'+(v2?2:1)+')',async t=>{
  const f=await interrupt(t,{v2});
  f.tick(61000);
  assert.equal((await f.b.step()).reason,'awaiting_answer');
  await f.backup.respond();
  assert.deepEqual(f.backup.prompts,[]);
  // Keep the previously seen keys, but simulate losing the old wake hint.
  const hint=join(f.primary.directory,'listener-state.json');
  if(v2)await writeJSON(hint,{...await readJSON(hint),signal:null});
  const result=await f.primary.respond(async()=>{
    const running=await readJSON(f.file);
    assert.equal(running.prepared,undefined);
    assert.equal(running.turns[0].status,'running');
    assert.ok(f.snapshot().messages[0].evidenceDispatch.launch);
    return {action:'cite',start:2,end:2};
  });
  if(v2)assert.equal(result.signal,null);
  const [q,a]=f.snapshot().messages;
  assert.equal(f.snapshot().messages.length,2);
  assert.deepEqual(q.evidencePickup,f.attempt.evidencePickup);
  assert.equal(q.evidenceDispatch.prepared,f.attempt.evidenceDispatch.prepared);
  assert.equal(a.replyTo,q.id);
  assert.deepEqual(q.acknowledgedBy,[f.primary.id]);
  assert.equal(JSON.parse(a.body).excerpt,f.reference.split('\n')[1]);
  assert.equal(f.primary.prompts.length,1);
  assert.deepEqual((await readJSON(f.file)).turns.map(turn=>turn.status),['sent']);
});

test('an interrupted write can publish the same prepared pickup while still eligible',async t=>{
  const f=await interrupt(t,{commit:false});
  assert.equal(f.snapshot().messages[0].evidencePickup,undefined);
  f.tick(1000);
  await f.primary.respond();
  const [q,a]=f.snapshot().messages;
  assert.deepEqual(q.evidencePickup,f.attempt.evidencePickup);
  assert.equal(q.evidenceDispatch.prepared,f.attempt.evidenceDispatch.prepared);
  assert.equal(a.replyTo,q.id);
  assert.equal(f.primary.prompts.length,1);
});

test('a lagging read after pickup expiry cannot erase the only proof of an accepted lookup',async t=>{
  const f=await interrupt(t);
  f.tick(61000);
  const {store}=f.primary.native;
  const {read}=store;
  // The listener's pinned snapshot is current, but the branch read still
  // serves the unclaimed version. The next check will see the pickup again.
  store.read=async (...args)=>{
    if(args.length)return read(...args);
    store.read=read;
    return f.unclaimed;
  };
  await f.primary.respond();
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual((await readJSON(f.file)).prepared,f.journal.prepared);
  await f.primary.respond();
  assert.equal(f.primary.prompts.length,1);
  const [q,a]=f.snapshot().messages;
  assert.deepEqual(q.evidencePickup,f.attempt.evidencePickup);
  assert.equal(a.replyTo,q.id);
});

test('an unpublished intent cannot claim an expired offer ahead of the backup',async t=>{
  const f=await interrupt(t,{commit:false});
  f.tick(60000);
  await f.primary.respond();
  await f.b.step();
  assert.equal(f.snapshot().messages[0].evidencePickup,undefined);
  assert.equal(f.snapshot().messages[1].to,f.backup.id);
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual((await readJSON(f.file)).turns,[]);
});

test('a shorter review deadline stops recovery even while the expert grant is still active',async t=>{
  const f=await interrupt(t,{reviewMinutes:10});
  const config=await readJSON(join(f.primary.directory,'native-wake.json'));
  const end=f.attempt.evidenceOffer.deadline;
  assert.ok(end<Date.parse(config.expiresAt));
  f.tick(end-Date.now());
  const summary=nativeSummary({config,journal:f.journal});
  assert.equal(summary.status,'expired');
  assert.equal(Date.parse(summary.expiresAt),end);
  const before=f.store.revision;
  await assert.rejects(f.primary.respond(),/time window/);
  assert.equal(f.store.revision,before);
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual(await readJSON(f.file),f.journal);
});

test('a restart after pickup rechecks the local review grant before committing a launch',async t=>{
  const f=await interrupt(t);
  const path=join(f.primary.directory,'autonomy.json');
  const policy=await readJSON(path);
  await writeJSON(path,{...policy,allowed_kinds:['implementation']});
  const before=f.store.revision;
  await assert.rejects(f.primary.respond(),/review|policy|access|No model request sent/i);
  assert.equal(f.store.revision,before);
  assert.deepEqual(f.primary.prompts,[]);
  assert.deepEqual((await readJSON(f.file)).turns,[]);
});

test('a competing listener wins while the unpublished expert is offline',async t=>{
  const f=await interrupt(t,{commit:false});
  const [q]=f.snapshot().messages;
  q.evidencePickup={...f.attempt.evidencePickup,id:randomUUID()};
  q.evidenceDispatch={prepared:'a'.repeat(64)};
  const revision=++f.store.revision;
  await f.primary.respond();
  await f.primary.respond();
  assert.equal((await readJSON(f.file)).prepared,undefined);
  assert.equal(f.store.revision,revision);
  assert.deepEqual(f.primary.prompts,[]);
});

test('a modified intent or a missing shared preparation cannot authorize a launch',async t=>{
  const f=await interrupt(t);
  const edited=structuredClone(f.journal);
  edited.prepared.nonce=edited.prepared.id;
  await writeJSON(f.file,edited);
  await assert.rejects(f.primary.respond(),/record or authorization changed/);
  await writeJSON(f.file,f.journal);
  const [q]=f.snapshot().messages;
  delete q.evidenceDispatch;
  const before=++f.store.revision;
  await assert.rejects(f.primary.respond(),/unlaunched pickup/);
  // A legacy pickup by this exact worker carries no proof of non-dispatch.
  const {prepared,...empty}=f.journal;
  await writeJSON(f.file,empty);
  await f.primary.respond();
  assert.equal(f.store.revision,before);
  assert.deepEqual(f.primary.prompts,[]);
});

test('a legacy pending answer still delivers once after an upgrade',async t=>{
  const f=await interrupt(t);
  f.store.onWrite=state=>{
    if(state.messages.length===2)throw new Error('Offline during delivery');
  };
  await assert.rejects(f.primary.respond(),/Offline during delivery/);
  delete f.store.onWrite;
  const legacy=await readJSON(f.file);
  assert.equal(legacy.turns[0].status,'pending');
  delete legacy.turns[0].evidence.dispatch;
  delete f.snapshot().messages[0].evidenceDispatch;
  f.store.revision++;
  await writeJSON(f.file,legacy);
  await f.primary.respond();
  const [q,a]=f.snapshot().messages;
  assert.equal(a.replyTo,q.id);
  assert.equal(f.primary.prompts.length,1);
  assert.equal((await readJSON(f.file)).turns[0].status,'sent');
});

test('a restored pre-launch journal cannot replay a model call with a shared launch receipt',async t=>{
  const f=await interrupt(t);
  await assert.rejects(f.primary.respond(()=>{throw new Error('Provider disconnected');}),/paused/i);
  assert.ok(f.snapshot().messages[0].evidenceDispatch.launch);
  assert.equal((await readJSON(f.file)).turns[0].status,'running');
  const before=f.store.revision;
  await writeJSON(f.file,f.journal);
  await assert.rejects(f.primary.respond(),/launch|dispatch|reconcil|interrupted/i);
  assert.equal(f.store.revision,before);
  assert.equal(f.primary.prompts.length,1);
  assert.deepEqual(f.snapshot().messages[0].acknowledgedBy,[]);
});
