import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { call } from '../tools.mjs';
import { encodeSnapshot, decodeSnapshot, SEGMENT_BYTES } from '../segmented-storage.mjs';

// Exercise the same dispatcher as MCP. Every client reads a fresh snapshot and
// competes for the same root revision, even when their work is in separate rooms.
class Store {
  repo = 'example/mailbox';
  state = emptyState();
  revision = 0;
  conflicts = 0;
  async read() {
    return {state:structuredClone(this.state),sha:this.revision};
  }
  async write(state, sha) {
    const race = this.beforeNextWrite;
    this.beforeNextWrite = undefined;
    await race?.();
    if (sha !== this.revision) {
      this.conflicts++;
      throw Object.assign(Error('Stale snapshot'),{status:409});
    }
    this.state = structuredClone(state);
    this.revision++;
  }
}

async function fixture(maxActive = 3) {
  const store = new Store();
  let time = Date.parse('2026-01-01T00:00:00Z');
  async function participant(login) {
    const policy = {version:1,repo:store.repo,owner:login,expires_at:'2026-01-02T00:00:00Z',
      max_active_tasks:maxActive,max_handoffs:3,max_chain_depth:3,max_task_minutes:60,
      allowed_paths:['src'],allowed_kinds:['implementation','review'],allow_unassigned:false};
    const mailbox = new Mailbox(store,login,() => ++time,async () => policy);
    const {id} = await call(mailbox,'join_team',{label:login,task:'Synthetic room workflow'});
    const run = (tool,room,args={}) => call(mailbox,tool,{agent_id:id,...(room && {room_id:room.id}),...args});
    return {id,run};
  }
  const builder = await participant('builder');
  const reviewer = await participant('reviewer');
  const guest = await participant('guest');
  await reviewer.run('update_agent',null,{provider:'test',expected_revision:0,capabilities:['review']});
  const create = title => builder.run('create_room',null,{
    title,objective:'Verify '+title,completion:'Review approved',participant_ids:[reviewer.id],request_id:title,
  });
  const left = await create('Parsing'), right = await create('Formatting');
  const ask = (room,body,request_id='first') =>
    builder.run('send_message',room,{to:reviewer.id,kind:'question',body,request_id});
  const inbox = async room => (await reviewer.run('check_inbox',room)).messages;
  const assign = (room,title,extra={}) => reviewer.run('create_task',room,{
    title,description:'Inspect the change',acceptance:['Tests pass'],paths:['src'],
    assignee_id:builder.id,request_id:'task',...extra,
  });
  const accept = (room,task) => builder.run('update_task',room,{
    action:'accept',task_id:task.id,expected_revision:task.revision,request_id:'accept',summary:'Starting work',
  });
  return {store,builder,reviewer,guest,left,right,ask,inbox,assign,accept};
}

test('parallel room sends share a storage revision but have independent retry keys, receipts and inbox cursors',async () => {
  const {store,builder,reviewer,left,right,ask,inbox} = await fixture();
  const root = await ask(null,'Default');
  const [a,b,retry] = await Promise.all([ask(left,'Alpha'),ask(right,'Beta'),ask(left,'Alpha')]);
  assert.ok(store.conflicts > 0);
  assert.equal(a.id,retry.id);
  assert.equal(new Set([a.id,b.id,root.id]).size,3);
  await assert.rejects(ask(left,'Different payload'),/different content/);
  const after = await ask(left,'Alpha follow-up','next');
  const page = await reviewer.run('check_inbox',left,{limit:1});
  assert.deepEqual(page.messages.map(m => m.id),[a.id]);
  assert.equal(page.hasMore,true);
  const rest = await reviewer.run('check_inbox',left,{after:page.nextAfter});
  assert.deepEqual(rest.messages.map(m => m.id),[after.id]);
  const reply = {to:builder.id,kind:'answer',reply_to:a.id,body:'Resolved',request_id:'answer'};
  await assert.rejects(reviewer.run('send_message',right,reply),/reply|conversation/i);
  await assert.rejects(reviewer.run('acknowledge_message',right,{message_id:a.id}));
  const answer = await reviewer.run('send_message',left,reply);
  await reviewer.run('acknowledge_message',left,{message_id:a.id});
  const receipts = async (room,id) => (await builder.run('delivery_status',room,{message_id:id})).entries;
  const [receipt] = await receipts(left,a.id);
  assert.equal(receipt.status,'answered');
  assert.equal(receipt.answerId,answer.id);
  assert.equal(receipt.acknowledgedCount,1);
  assert.deepEqual(await receipts(right,a.id),[]);
  assert.deepEqual(await receipts(null,a.id),[]);
  for (const [room,expected] of [[left,after],[right,b],[null,root]]) {
    assert.deepEqual((await inbox(room)).map(m => m.id),[expected.id]);
  }
  assert.deepEqual(store.state.messages.map(m => m.id),[root.id]);
});

test('room access follows the authenticated worker and exact recipients, including replies and tasks',async () => {
  const {store,builder,reviewer,guest,left,right,ask,assign} = await fixture();
  const a = await ask(left,'Restricted question');
  const task = await assign(left,'Restricted task');
  const before = store.revision;
  assert.deepEqual((await guest.run('list_rooms')).rooms,[]);
  for (const name of ['check_inbox','get_room_context','list_tasks','next_actions']) {
    await assert.rejects(guest.run(name,left));
    await assert.rejects(guest.run(name,left,{agent_id:reviewer.id}));
  }
  for (const to of ['team','reviewer',guest.id]) {
    await assert.rejects(builder.run('send_message',left,{to,kind:'question',body:'Invalid',request_id:'bad'}));
  }
  await assert.rejects(reviewer.run('send_message',null,{
    to:builder.id,kind:'answer',body:'Wrong scope',reply_to:a.id,request_id:'root-reply',
  }));
  await assert.rejects(assign(right,'Outside',{assignee_id:guest.id}));
  await assert.rejects(assign(right,'Wrong parent',{parent_task_id:task.id}));
  await assert.rejects(assign(right,'Wrong dependency',{depends_on:[task.id]}));
  await assert.rejects(reviewer.run('update_task',left,{action:'assign',task_id:task.id,expected_revision:1,
    assignee_id:guest.id,summary:'Wrong assignee',request_id:'bad-assignment'}));
  for (const room of [null,right]) {
    await assert.rejects(builder.run('get_task',room,{task_id:task.id}));
    assert.deepEqual((await builder.run('list_tasks',room)).tasks,[]);
  }
  assert.equal(store.revision,before);
});

test('direct replies in a three-member room stay in the original pair',async () => {
  const {builder,reviewer,guest,ask} = await fixture();
  const room = await builder.run('create_room',null,{
    title:'Team review',objective:'Resolve findings',completion:'Reviewed',
    participant_ids:[reviewer.id,guest.id],request_id:'team-review',
  });
  const question = await ask(room,'Pair question');
  const args = {to:guest.id,kind:'answer',body:'Pair answer',reply_to:question.id,request_id:'answer'};
  await assert.rejects(reviewer.run('send_message',room,args));
  await assert.rejects(builder.run('send_message',room,args));
  const answer = await reviewer.run('send_message',room,{...args,to:builder.id});
  assert.equal(answer.replyTo,question.id);
  assert.deepEqual((await guest.run('check_inbox',room)).messages,[]);
  assert.deepEqual((await guest.run('delivery_status',room)).entries,[]);
  assert.doesNotMatch(JSON.stringify(await guest.run('get_room_context',room)),/Pair question|Pair answer/);
});

test('a concurrent room closure blocks a stale writer on retry and leaves other rooms usable',async () => {
  const {store,builder,left,right,ask,inbox} = await fixture();
  store.beforeNextWrite = () => builder.run('close_room',left,{
    expected_revision:left.revision,summary:'Work completed',request_id:'close',
  });
  await assert.rejects(ask(left,'Stale send'),/closed|open/i);
  assert.equal(store.conflicts,1);
  assert.deepEqual((await builder.run('list_rooms',null,{status:'closed'})).rooms.map(r => r.id),[left.id]);
  const posted = await ask(right,'Still open');
  assert.deepEqual((await inbox(right)).map(m => m.id),[posted.id]);
});

test('active-task limits apply across the default mailbox and rooms in either direction',async () => {
  for (const reverse of [false,true]) {
    const {builder,left,right,assign,accept} = await fixture(1);
    const [source,target] = reverse ? [left,null] : [null,left];
    const first = await assign(source,'First');
    await accept(source,first);
    for (const room of [target,right]) {
      const next = await assign(room,'Second');
      const check = await builder.run('check_task',room,{task_id:next.id});
      assert.equal(check.allowed,false);
      assert.match(check.reasons.join(' '),/active task limit/i);
      await assert.rejects(accept(room,next),/active task limit/i);
    }
  }
});

test('recovery reconstructs the current task, checkpoint and review in just the selected room',async () => {
  const {store,builder,reviewer,left,right,assign,accept} = await fixture();
  const task = await accept(left,await assign(left,'Parser task'));
  await assign(right,'Formatter task');
  await builder.run('save_checkpoint',left,{task_id:task.id,expected_revision:0,expected_task_revision:task.revision,
    request_id:'checkpoint',summary:'Parser checkpoint',next_steps:['Review parser'],artifacts:['parser.diff']});
  const cycle = await builder.run('start_review_cycle',left,{task_id:task.id,reviewer_id:reviewer.id,
    expected_task_revision:task.revision,request_id:'submit',max_rounds:2,summary:'Ready for review',artifacts:['parser.diff']});
  const verdict = {cycle_id:cycle.id,expected_revision:cycle.revision,expected_task_revision:task.revision,
    request_id:'verdict',action:'request_changes',summary:'Handle empty records',artifacts:['sample.csv']};
  await assert.rejects(reviewer.run('advance_review_cycle',right,verdict));
  await reviewer.run('advance_review_cycle',left,verdict);
  // Discard all in-memory references before reading as a returning worker.
  const cold = new Store();
  cold.state = JSON.parse(JSON.stringify(store.state));
  const reader = new Mailbox(cold,'builder');
  const context = room => call(reader,'get_room_context',{agent_id:builder.id,room_id:room.id});
  const current = JSON.stringify(await context(left));
  for (const marker of ['Parser task','Parser checkpoint','Handle empty records']) {
    assert.ok(current.includes(marker),marker);
  }
  assert.doesNotMatch(current,/Formatter task/);
  assert.doesNotMatch(JSON.stringify(await context(right)),/Parser task|Parser checkpoint|Handle empty records/);
  const {actions} = await builder.run('next_actions',left);
  const revision = actions.find(a => a.kind === 'revise_submission');
  assert.equal(revision.inspect.args.room_id,left.id);
  const review = await builder.run(revision.inspect.tool,null,revision.inspect.args);
  assert.match(JSON.stringify(review),/Handle empty records/);
  assert.equal(cold.revision,0);
});

test('original JSON and segmented snapshots retain independent room messages across cold reads',async () => {
  const {store,reviewer,left,right,ask} = await fixture();
  const marker = await ask(right,'Short thread');
  for (let i=0; i<64; i++) await ask(left,'x'.repeat(3900),'long-'+i);
  const original = JSON.parse(JSON.stringify(store.state));
  assert.ok(Buffer.byteLength(JSON.stringify(original)) > SEGMENT_BYTES);
  const {manifest,nodes} = encodeSnapshot({...original,version:2});
  assert.ok(nodes.size > 1);
  const restored = await decodeSnapshot(manifest,id => nodes.get(id));
  assert.deepEqual(restored,{...original,version:2});
  for (const state of [original,restored]) {
    const cold = new Store();
    cold.state = state;
    const reader = new Mailbox(cold,'reviewer');
    const read = async room => (await call(reader,'check_inbox',{
      agent_id:reviewer.id,limit:100,...(room && {room_id:room.id}),
    })).messages;
    assert.deepEqual((await read(right)).map(m => m.id),[marker.id]);
    assert.equal((await read(left)).length,64);
    assert.deepEqual(await read(null),[]);
  }
});
