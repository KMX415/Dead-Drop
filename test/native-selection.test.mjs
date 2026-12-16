import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Mailbox } from '../mailbox.mjs';
import { emptyState } from '../github.mjs';
import { handoffDigest } from '../handoffs.mjs';
import { nativeKinds, selectNativeWork } from '../native-selection.mjs';

function fixture() {
  const now = Date.parse('2026-01-02T12:00:00Z');
  const state = emptyState();
  const worker = owner => {
    const id = owner + '/' + randomUUID();
    state.agents[id] = {id, owner, profile: {capabilities: ['review']}};
    return id;
  };
  const self = worker('local'), peer = worker('remote'), other = worker('outside');
  const saved = {repo: 'example/private', login: 'local', agentId: self};
  const policy = {
    version: 1, owner: saved.login, repo: saved.repo, expires_at: new Date(now + 60000).toISOString(),
    allowed_kinds: ['implementation', 'review'], allowed_paths: ['src'], allow_unassigned: true,
    max_chain_depth: 2, max_handoffs: 3, max_active_tasks: 10, max_task_minutes: 30,
  };
  // The selector has no store methods. Only the fixture builders can make
  // changes to the in-memory state, using normal mailbox protocol operations.
  const mailbox = new Mailbox({repo: saved.repo}, saved.login, () => now, async () => policy);
  const select = options => selectNativeWork(mailbox,
    {state, saved, peers: [peer], kinds: nativeKinds, since: now, ...options});
  function message(fields = {}) {
    const record = {id: randomUUID(), sequence: state.messages.length + 1, createdAt: now,
      body: 'How should we check this?', kind: 'question', from: peer, owner: 'remote', to: self,
      depth: 0, replyTo: null, acknowledgedBy: [], ...fields};
    state.messages.push(record);
    return record;
  }
  const as = id => new Mailbox({read: async () => ({state}), write: async () => {}},
    state.agents[id].owner, () => now);
  const task = (sender = peer, receiver = self) => as(sender).createTask({
    agent_id: sender, assignee_id: receiver, request_id: randomUUID(), title: 'Improve parsing',
    description: 'Handle blank lines', acceptance: ['All checks pass'], paths: ['src']
  });
  async function started(builder, creator = builder) {
    const t = await task(creator, builder);
    return as(builder).updateTask({agent_id: builder, task_id: t.id, expected_revision: t.revision,
      action: 'accept', request_id: randomUUID(), summary: 'Do not forward task history'});
  }
  async function submit(builder, reviewer, creator) {
    const t = await started(builder, creator);
    return as(builder).startReviewCycle({agent_id: builder, task_id: t.id, expected_task_revision: t.revision,
      reviewer_id: reviewer, summary: 'Check whitespace', artifacts: ['internal diff'], max_rounds: 2,
      request_id: randomUUID()});
  }
  return {self, peer, other, saved, now, state, policy, mailbox, select, message, task, started, submit, as};
}

test('only exact pinned unread requests enter provider context, without other fields or mutation', async () => {
  const {state, message, self, peer, other, now, select} = fixture();
  for (const fields of [
    {from: other, owner: 'outside'}, {from: self, owner: 'local'}, {to: 'team'}, {to: 'local'},
    {to: other}, {owner: 'outside'}, {kind: 'answer'}, {kind: 'update'}, {kind: 'accept_task'},
    {acknowledgedBy: [self]}, {createdAt: now - 1}, {createdAt: now + 1}, {createdAt: String(now)},
    {depth: 4}, {depth: -1}, {depth: 1, replyTo: 'missing'}, {acknowledgedBy: {}},
  ]) message(fields);
  const answered = message();
  message({from: self, owner: 'local', to: peer, kind: 'answer', replyTo: answered.id, depth: 1});
  const question = message({token: 'omitted', metadata: {secret: 'omitted'}});
  message({kind: 'handoff'});
  message({kind: 'review_request'});
  const before = structuredClone(state);
  const result = await select({peers: [peer, self]});
  assert.deepEqual(result.map(r => r.kind).sort(), ['handoff', 'question', 'review_request']);
  assert.deepEqual(state, before);
  assert.ok(result.every(r => /^[a-f0-9]{64}$/.test(r.key) && r.peer === peer));
  const [only] = await select({kinds: ['question']});
  assert.deepEqual(only, {id: question.id, key: only.key, kind: 'question', peer, context: {body: question.body}});
  assert.deepEqual(await select({since: now + 1}), []);
});

test('the key follows the exact question through refresh and stops after a linked reply', async () => {
  const {message, peer, self, select} = fixture();
  const parent = message({from: self, owner: 'local', to: peer, kind: 'update'});
  const m = message({replyTo: parent.id, depth: 1});
  const [first] = await select();
  message({kind: 'update'});
  assert.deepEqual(await select(), [first]);
  m.body = 'The content changed';
  assert.notEqual((await select())[0].key, first.key);
  message({from: self, owner: 'local', to: peer, kind: 'answer', replyTo: m.id, depth: 2});
  assert.deepEqual(await select(), []);
});

test('only a complete two-party thread with a remaining reply hop can produce a turn', async () => {
  const {message, self, peer, other, select} = fixture();
  const root = message({from: self, owner: 'local', to: peer});
  const second = message({depth: 1, replyTo: root.id});
  const third = message({from: self, owner: 'local', to: peer, depth: 2, replyTo: second.id});
  const last = message({depth: 3, replyTo: third.id});
  message({depth: 4, replyTo: last.id});
  assert.deepEqual((await select()).map(item => item.id), [last.id]);
  root.to = other;
  assert.deepEqual(await select(), []);
});

test('malformed and credential-bearing inputs never crowd out the next usable message', async () => {
  const {message, select} = fixture();
  for (const body of [{body: 'payload'}, [], 'x'.repeat(4001), 'ghp_1234567890', 'Bearer fake',
    'api_key=example', '-----BEGIN OPENSSH PRIVATE KEY-----', 'unsafe\u202e', null]) message({body});
  message({id: 'bad\nid'});
  message({id: 'duplicate'});
  message({id: 'duplicate'});
  const good = message();
  assert.deepEqual((await select()).map(x => x.id), [good.id]);
});

test('worker identity, repository, login and current peer registry are binding', async () => {
  const {message, saved, state, peer, self, select} = fixture();
  message();
  await assert.rejects(select({saved: {...saved, repo: 'other/box'}}), /another repository/);
  await assert.rejects(select({saved: {...saved, login: 'other'}}), /another repository/);
  state.agents[peer].owner = 'local';
  assert.deepEqual(await select(), []);
  delete state.agents[peer];
  assert.deepEqual(await select(), []);
  state.agents[self].id = peer;
  await assert.rejects(select(), /identity/);
});

test('restricted clients and absent or expired policies allow only eligible direct messages', async () => {
  const {task, message, policy, mailbox, now, select} = fixture();
  await task();
  message();
  const kinds = async opts => (await select(opts)).map(item => item.kind);
  assert.deepEqual(await kinds(), ['question', 'accept_task']);
  assert.deepEqual(await kinds({messagesOnly: true}), ['question']);
  policy.owner = 'outside';
  assert.deepEqual(await kinds(), ['question']);
  policy.owner = 'local';
  policy.repo = 'example/another';
  assert.deepEqual(await kinds(), ['question']);
  policy.repo = 'example/private';
  policy.expires_at = new Date(now).toISOString();
  assert.deepEqual(await kinds(), ['question']);
  mailbox.readPolicy = async () => null;
  assert.deepEqual(await kinds(), ['question']);
  mailbox.readPolicy = async () => { throw new Error('unreadable'); };
  assert.deepEqual(await kinds(), ['question']);
});

test('a fresh assignment uses the current peer event, even for older ready work', async () => {
  const {task, self, peer, other, now, as, select} = fixture();
  const t = await task(peer, other);
  t.updatedAt = t.createdAt = now - 100;
  await as(peer).updateTask({agent_id: peer, task_id: t.id, action: 'assign', summary: 'Reassign',
    expected_revision: 1, request_id: randomUUID(), assignee_id: self});
  const [item] = await select();
  assert.equal(item.context.taskRevision, 2);
  assert.equal(item.peer, peer);
  assert.deepEqual(await select({since: now + 1}), []);
});

test('advisory acceptance requires a valid direct assignment, scope and satisfied dependencies', async () => {
  const {task, peer, self, other, now, select, state} = fixture();
  await task(other);
  await task(peer, other);
  await task(self);
  (await task()).assigneeId = null;
  (await task()).updatedAt = now - 1;
  (await task()).paths = ['src/../../outside'];
  (await task()).paths = [{}];
  (await task()).dependsOn = ['missing'];
  (await task()).requiredCapabilities = ['missing'];
  (await task()).description = {payload: true};
  (await task()).revision = 0;
  (await task()).status = 'blocked';
  const t = await task();
  const before = structuredClone(state);
  const result = await select();
  assert.deepEqual(result.map(item => item.id), [t.id]);
  assert.deepEqual(state, before);
  assert.deepEqual(result[0].context, {taskId: t.id, taskRevision: 1, title: t.title, description: t.description});
  t.description += '.';
  assert.notEqual((await select())[0].key, result[0].key);
  t.history.push({revision: ++t.revision, actorId: other, assigneeId: self, status: 'ready',
    createdAt: now, action: 'handoff'});
  assert.deepEqual(await select(), []);
});

test('review advisory checks current revision, latest pinned actor and local review capability', async () => {
  const {peer, self, other, submit, select, state, now} = fixture();
  const c = await submit(peer, self, other);
  const [item] = await select();
  assert.equal(item.kind, 'review_submission');
  assert.deepEqual(item.context, {taskId: c.taskId, taskRevision: 2, cycleRevision: 1, summary: 'Check whitespace'});
  assert.equal(item.id, c.id);
  assert.equal(item.peer, peer);
  assert.deepEqual(await select({since: now + 1}), []);
  c.history[0].actorId = other;
  assert.deepEqual(await select(), []);
  c.history[0].actorId = peer;
  state.agents[self].profile.capabilities = [];
  assert.deepEqual(await select(), []);
  state.agents[self].profile.capabilities = ['review'];
  state.tasks[0].revision++;
  assert.deepEqual(await select(), []);
});

test('only current requests for changes can trigger a builder advisory', async () => {
  const {self, peer, submit, select, state, as} = fixture();
  const c = await submit(self, peer);
  assert.deepEqual(await select(), []);
  await as(peer).advanceReviewCycle({agent_id: peer, cycle_id: c.id, expected_revision: 1,
    expected_task_revision: 2, action: 'request_changes', request_id: randomUUID(),
    summary: 'Please handle empty rows', artifacts: ['internal diff']});
  const [item] = await select();
  assert.equal(item.peer, peer);
  assert.equal(item.kind, 'revise_submission');
  assert.equal(item.context.summary, 'Please handle empty rows');
  assert.doesNotMatch(JSON.stringify(item), /internal diff|Check whitespace|task history/);
  state.tasks[0].revision++;
  assert.deepEqual(await select(), []);
});

test('only current, unreceived handoffs from a pinned builder with scoped artifacts are eligible', async () => {
  const {self, peer, started, select, policy, as} = fixture();
  const t = await started(peer);
  const h = await as(peer).createHandoff({agent_id: peer, task_id: t.id, expected_task_revision: t.revision,
    recipient_id: self, repository: 'team/private', commit_sha: 'a'.repeat(40),
    artifacts: [{path: 'src/parser.js', sha256: 'b'.repeat(64)}], test_evidence: ['internal checks'],
    request_id: randomUUID()});
  const [item] = await select();
  assert.deepEqual([item.kind, item.peer, item.id], ['verify_handoff', peer, h.id]);
  assert.doesNotMatch(JSON.stringify(item), /internal checks|team\/private|parser.js/);
  policy.allowed_kinds = ['implementation'];
  assert.deepEqual(await select(), []);
  policy.allowed_kinds = ['review'];
  h.receipt = {verdict: 'accepted'};
  assert.deepEqual(await select(), []);
  h.receipt = null;
  h.artifacts[0].sha256 = 'c'.repeat(64);
  assert.deepEqual(await select(), []);
  h.digest = handoffDigest(h);
  assert.notEqual((await select())[0].key, item.key);
  h.artifacts[0].path = 'outside/parser.js';
  h.digest = handoffDigest(h);
  assert.deepEqual(await select(), []);
});
