import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStress } from '../harness/stress.mjs';
import { Mailbox } from '../mailbox.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'dead-drop-stress-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  return directory;
}

test('six workers race in separate rooms, restart and reconcile a lost answer once', async t => {
  const directory = await fixture(t);
  const report = await runStress({directory,rounds:3});
  const {conflicts,...counts} = report;
  assert.ok(conflicts >= 6);
  // Allow only aggregate results in the release report.
  assert.deepEqual(counts,{status:'passed',rounds:3,workers:6,owners:3,rooms:3,
    questions:9,answers:9,acknowledgements:18,maxConcurrent:3,
    lostResponses:1,recovered:1,restarts:6,duplicates:0});
  const root = join(directory,'stress');
  const {state} = JSON.parse(await readFile(join(root,'mailbox.json'),'utf8'));
  assert.equal(Object.keys(state.agents).length,6);
  assert.equal(state.messages.length,0);
  assert.equal(new Set(state.rooms.flatMap(room => room.participantIds)).size,6);
  const ids = new Set();
  for (const {participantIds,messages} of state.rooms) {
    assert.equal(new Set(participantIds.map(id => state.agents[id].owner)).size,2);
    assert.equal(messages.length,6);
    for (let i=0; i<messages.length; i+=2) {
      const [question,answer] = messages.slice(i,i+2);
      assert.equal(answer.replyTo,question.id);
      assert.equal(answer.from,question.to);
      assert.equal(answer.to,question.from);
      for (const message of [question,answer]) {
        ids.add(message.id);
        assert.ok(participantIds.includes(message.to));
        assert.deepEqual(message.acknowledgedBy,[message.to]);
      }
    }
  }
  assert.equal(ids.size,18);
  const outbox = join(root,'contributor-b','b2','outbox');
  const files = await readdir(outbox);
  const payload = files.find(file => file.endsWith('.json'));
  assert.equal(files.length,2);
  assert.ok(files.includes(payload.replace(/\.json$/,'.done')));
  const {args} = JSON.parse(await readFile(join(outbox,payload),'utf8'));
  const recovered = state.rooms.find(room => room.id === args.room_id).messages
    .filter(message => message.requestId === args.request_id && message.replyTo === args.reply_to);
  assert.equal(recovered.length,1);
  assert.equal(recovered[0].from,args.agent_id);
});

test('invalid rounds and reusing a stress directory cannot modify an existing mailbox', async t => {
  const directory = await fixture(t);
  await assert.rejects(runStress(),/directory required/);
  for (const rounds of [0,1.5,51,'2',Infinity]) {
    await assert.rejects(runStress({directory,rounds}),/1 to 50 whole rounds/);
  }
  assert.deepEqual(await readdir(directory),[]);
  const existing = join(directory,'mailbox.json');
  await writeFile(existing,'preserve');
  await runStress({directory,rounds:1});
  assert.equal(await readFile(existing,'utf8'),'preserve');
  const file = join(directory,'stress','mailbox.json');
  const before = await readFile(file,'utf8');
  await assert.rejects(runStress({directory,rounds:1}),{code:'EEXIST'});
  assert.equal(await readFile(file,'utf8'),before);
});

test('a broken reply link fails the release check without printing message contents', async t => {
  const directory = await fixture(t);
  const inbox = Mailbox.prototype.inbox;
  t.mock.method(Mailbox.prototype,'inbox',async function(args) {
    const result = await inbox.call(this,args);
    for (const message of result.messages) {
      if (message.kind === 'answer') message.replyTo = 'wrong-target';
    }
    return result;
  });
  await assert.rejects(runStress({directory,rounds:1}),
    {message:'Delivery mismatched sender, content or reply link'});
});
