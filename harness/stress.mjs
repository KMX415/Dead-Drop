import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hasPendingReply, replayOutbox, runDurable } from '../outbox.mjs';
import { createTeam } from './core.mjs';

// Lose an answer after the mailbox commits it, before the sender has a receipt.
// Recovery must use the saved operation, including the original room and reply.
async function recoverAnswer(team, key, args) {
  const worker = team.workers[key];
  const directory = join(worker.directory, 'outbox');
  const invoke = (tool, payload) => team.call(key, tool, payload);
  const pending = () => hasPendingReply(directory, worker.id, args.reply_to, args.room_id);
  team.store.failNext('lost-response');
  await assert.rejects(runDurable({directory, tool:'send_message',
    args:{...args, agent_id:worker.id}, invoke}), /Injected lost response after commit/);
  const before = await team.store.read();
  const committed = before.state.rooms.find(r => r.id === args.room_id).messages.at(-1);
  assert.ok(committed.replyTo === args.reply_to, 'Answer missing before restart');
  const restarted = await Promise.all(Object.keys(team.workers).map(k => team.restart(k)));
  assert.ok(await pending(), 'Lost pending reply after restart');
  const replay = () => replayOutbox({directory, agentId:worker.id, invoke});
  const {operations, hasMore} = await replay();
  assert.ok(!hasMore && operations.length === 1 && operations[0].status === 'delivered',
    'Outbox did not reconcile exactly one reply');
  assert.ok(!await pending() && !(await replay()).operations.length, 'Replay left a pending reply');
  assert.equal((await team.store.read()).sha, before.sha, 'Replay wrote to the mailbox twice');
  return {answer:committed, recovered:operations.length, restarts:restarted.length};
}

async function checkDelivery(team, key, roomId, sent, args, from) {
  const {messages,hasMore} = await team.call(key,'check_inbox',{room_id:roomId});
  const [m] = messages;
  assert.ok(!hasMore && messages.length === 1, 'Expected exactly one unread delivery');
  assert.ok(m.id === sent.id && m.from === team.workers[from].id && m.to === args.to &&
    m.body === args.body && m.kind === args.kind && m.requestId === args.request_id &&
    m.replyTo === (args.reply_to ?? null), 'Delivery mismatched sender, content or reply link');
  return m;
}

// One local CAS store, three cross-owner rooms. No model, network or user configuration.
export async function runStress({directory, rounds=20} = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('Explicit stress directory required');
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 50) throw new Error('Choose 1 to 50 whole rounds');
  const root = resolve(directory);
  await mkdir(root,{recursive:true});
  const scratch = join(root,'stress');
  await mkdir(scratch); // Never reuse an existing store, outbox or worker identity.
  const team = await createTeam({directory:scratch});
  const workers = Object.values(team.workers);
  const owners = new Set(workers.map(w => w.owner));
  assert.equal(owners.size,3);
  assert.equal(new Set(workers.map(w => w.id)).size,6);
  const rooms = [];
  for (const [sender,peer] of [['a1','b2'],['b1','c2'],['c1','a2']]) {
    const {id} = await team.call(sender,'create_room',{
      participant_ids:[team.workers[peer].id], title:'Stress room '+sender,
      objective:'Exchange linked questions and answers', completion:'Each delivery acknowledged once',
      request_id:'room-'+sender,
    });
    rooms.push({id, sender, peer});
  }

  let recovery;
  for (let round=1; round<=rounds; round++) {
    team.advance(60_000);
    const batch = rooms.map(({id,sender,peer}) => ({
      sender, peer, args:{room_id:id, to:team.workers[peer].id, kind:'question',
        body:`Check ${sender} round ${round}`, request_id:'question-'+round},
    }));
    // Queue all three initial reads before the first CAS write. A pair of
    // stale snapshots must retry through Mailbox.change on every round.
    const prior = team.metrics.conflicts;
    const writes = await Promise.allSettled(batch.map(q => team.call(q.sender,'send_message',q.args)));
    for (const write of writes) if (write.status === 'rejected') throw write.reason;
    assert.ok(team.metrics.conflicts-prior >= 2, 'Concurrent writes did not exercise CAS retries');
    for (const [i,{sender,peer,args}] of batch.entries()) {
      const room_id = args.room_id;
      const received = await checkDelivery(team,peer,room_id,writes[i].value,args,sender);
      const reply = {room_id, to:received.from, kind:'answer', reply_to:received.id,
        body:`Checked ${peer} round ${round}`, request_id:'answer-'+round};
      let sent;
      if (round === Math.ceil(rounds/2) && i === 0) {
        recovery = await recoverAnswer(team,peer,reply);
        sent = recovery.answer;
      } else {
        sent = await team.call(peer,'send_message',reply);
      }
      await team.call(peer,'acknowledge_message',{room_id,message_id:received.id});
      const answer = await checkDelivery(team,sender,room_id,sent,reply,peer);
      await team.call(sender,'acknowledge_message',{room_id,message_id:answer.id});
    }
  }

  const {state,sha} = await team.store.read();
  assert.equal(state.messages.length,0, 'Room traffic escaped into the shared inbox');
  assert.equal(state.rooms.length,rooms.length);
  const ids = new Set();
  let questions = 0, answers = 0, acknowledgements = 0;
  for (const {id,sender,peer} of rooms) {
    const {messages} = state.rooms.find(room => room.id === id);
    assert.equal(messages.length,2*rounds);
    for (const key of [sender,peer]) {
      const visible = await team.call(key,'list_rooms');
      assert.ok(!visible.hasMore && visible.rooms.length === 1 && visible.rooms[0].id === id,
        'Worker saw unexpected rooms');
      const inbox = await team.call(key,'check_inbox',{room_id:id});
      assert.equal(inbox.messages.length,0);
      // Even the other worker belonging to this contributor must be denied.
      const sibling = key[0]+(key[1]==='1'?'2':'1');
      await assert.rejects(team.call(sibling,'check_inbox',{room_id:id}),/Room unavailable/);
      await assert.rejects(team.call(sibling,'send_message',{room_id:id,
        to:team.workers[key].id, kind:'update', body:'Outside room', request_id:'outside-room'}),
        /Room unavailable/);
    }
    for (const [i,m] of messages.entries()) {
      assert.ok(m.id && !ids.has(m.id), 'Duplicate message ID');
      ids.add(m.id);
      assert.equal(m.sequence,i+1);
      const isAnswer = i%2 === 1;
      const kind = isAnswer ? 'answer' : 'question';
      assert.ok(m.kind === kind && m.requestId === kind+'-'+(Math.floor(i/2)+1) &&
        m.from === team.workers[isAnswer ? peer : sender].id &&
        m.to === team.workers[isAnswer ? sender : peer].id &&
        m.replyTo === (isAnswer ? messages[i-1].id : null), 'Stored exchange mismatched room or round');
      assert.ok(m.acknowledgedBy.length === 1 && m.acknowledgedBy[0] === m.to,
        'Missing, duplicate or misdirected acknowledgement');
      if (isAnswer) answers++; else questions++;
      acknowledgements++;
    }
  }
  assert.equal((await team.store.read()).sha,sha,'Room access checks changed the mailbox');
  const {conflicts,maxConcurrent,faults} = team.metrics;
  assert.equal(maxConcurrent,3);
  assert.equal(faults,1);
  return {status:'passed',rounds,workers:workers.length,owners:owners.size,rooms:rooms.length,
    questions,answers,acknowledgements,conflicts,maxConcurrent,lostResponses:faults,
    recovered:recovery.recovered,restarts:recovery.restarts,duplicates:questions+answers-ids.size};
}
