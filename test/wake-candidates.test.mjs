import test from 'node:test';
import assert from 'node:assert/strict';
import { Mailbox } from '../mailbox.mjs';
import { emptyState } from '../github.mjs';
import { wakeCandidates } from '../wake-candidates.mjs';

function fixture() {
  let now = Date.parse('2026-01-01T12:00:00Z');
  const state = emptyState();
  state.agents = {
    a: {id: 'a', owner: 'alice', profile: {capabilities: ['review']}},
    b: {id: 'b', owner: 'bob'}
  };
  const policy = {
    allowed_kinds: ['implementation', 'review'], allowed_paths: ['src'],
    allow_unassigned: true, max_active_tasks: 10, max_handoffs: 3,
    max_task_minutes: 30, max_chain_depth: 2, expires_at: new Date(now + 3600000).toISOString()
  };
  // A remote read, acknowledgement, or any other write will fail this fixture.
  const mailbox = new Mailbox({}, 'alice', () => now, async () => policy);
  return {
    state, policy, mailbox, now, advance(ms) { now += ms; },
    inspect: options => wakeCandidates(mailbox, {state, agent_id: 'a', ...options})
  };
}

function message(id, fields = {}) {
  return {id, sequence: 1, from: 'b', to: 'a', kind: 'question', acknowledgedBy: [], ...fields};
}

function task(id, fields = {}) {
  return {id, revision: 1, status: 'ready', assigneeId: 'a', createdBy: 'b',
    paths: ['src/main.js'], kind: 'implementation', dependsOn: [], ...fields};
}

test('one snapshot selects only direct unread messages, masks collaborator data and never acknowledges', async () => {
  const {state, inspect} = fixture();
  state.messages = [
    message('private-id', {body: 'untrusted instructions'}),
    message('private-result', {kind: 'answer'}),
    message('private-info', {kind: 'update'}),
    message('team', {to: 'team'}), message('owner', {to: 'alice'}),
    message('other', {to: 'b'}), message('self', {from: 'a'}),
    message('handled', {acknowledgedBy: ['a']})
  ];
  const before = structuredClone(state);
  const result = await inspect();
  assert.deepEqual(result.candidates.map(item => item.kind), Array(3).fill('inspect_message'));
  assert.equal(new Set(result.candidates.map(item => item.key)).size, 3);
  for (const item of result.candidates) assert.match(item.key, /^[\da-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(result), /private-|untrusted instructions/);
  assert.deepEqual(state, before);
  await assert.rejects(inspect({agent_id: 'b'}), /identity/);
});

test('malformed inbox entries do not block valid addressed messages on either tool surface', async () => {
  const {state, inspect} = fixture();
  state.messages = [message('valid')];
  const expected = (await inspect()).candidates;
  state.messages.unshift(null, message('bad-ack', {acknowledgedBy: {}}),
    message('bad-sequence', {sequence: {toString: 1}}), message({toString: 1}), message('no-sender', {from: null}));
  assert.equal(expected.length, 1);
  for (const messagesOnly of [false, true]) {
    assert.deepEqual((await inspect({messagesOnly})).candidates, expected);
  }
});

test('snapshot covers more than one page and reads policy once even with many waiting entries', async () => {
  const {state, policy, mailbox, inspect} = fixture();
  let readCount = 0;
  mailbox.readPolicy = async () => { readCount++; return policy; };
  state.negotiations = Array.from({length: 105}, (_, i) => ({
    id: String(i), status: 'proposed', requesterId: 'a', recipientId: 'b',
    offeredBy: 'a', revision: 1, deadline: policy.expires_at
  }));
  state.messages = Array.from({length: 106}, (_, i) => message(String(i), {sequence: i + 1}));
  state.tasks = [task('last')];
  const result = await inspect();
  assert.equal(readCount, 1);
  assert.equal(result.counts.waiting, 105);
  assert.equal(result.candidates.length, 107);
  assert.equal(result.candidates.at(-1).kind, 'accept_task');
});

test('direct messages survive missing, broken or expired task policy while task work is suppressed', async () => {
  const {state, policy, mailbox, inspect, now} = fixture();
  state.messages = [message('one')];
  state.tasks = [task('ready')];
  state.negotiations = [{id: 'offer', status: 'proposed', requesterId: 'b', recipientId: 'a',
    offeredBy: 'b', revision: 1, deadline: policy.expires_at}];
  assert.equal((await inspect()).candidates.length, 3);
  assert.deepEqual((await inspect({messagesOnly: true})).candidates.map(c => c.kind), ['inspect_message']);
  policy.expires_at = new Date(now).toISOString();
  const expired = await inspect();
  assert.equal(expired.policyExpired, true);
  mailbox.readPolicy = async () => null;
  const absent = await inspect();
  assert.equal(absent.policyConfigured, false);
  mailbox.readPolicy = async () => { throw new Error('secret text'); };
  const broken = await inspect();
  assert.equal(broken.policyError, true);
  assert.doesNotMatch(JSON.stringify(broken), /secret text/);
  for (const result of [expired, absent, broken]) {
    assert.deepEqual(result.candidates.map(c => c.kind), ['inspect_message']);
    assert.equal(result.counts.blocked, 2);
  }
});

test('skip unassigned work, blockers and self-progress, including checkpoints for blocked tasks', async () => {
  const {state, inspect} = fixture();
  state.tasks = [
    task('open', {assigneeId: null}), task('other', {assigneeId: 'b'}),
    task('outside', {paths: ['elsewhere']}), task('active', {status: 'in_progress'}),
    task('blocked', {status: 'blocked'}), task('wait', {dependsOn: ['other']})
  ];
  state.checkpoints = [{agentId: 'a', taskId: 'blocked', revision: 2, taskRevision: 1, taskStatus: 'blocked'}];
  assert.deepEqual((await inspect()).candidates, []);
  state.tasks[1].status = 'completed';
  assert.deepEqual((await inspect()).candidates.map(c => c.kind), ['accept_task']);
});

test('a changed task or review updates only its own key, and stale review input cannot trigger', async () => {
  const {state, inspect, advance} = fixture();
  state.tasks = [task('ready'), task('build', {status: 'in_progress', assigneeId: 'b'})];
  state.reviewCycles = [{id: 'review', taskId: 'build', builderId: 'b', reviewerId: 'a',
    phase: 'awaiting_review', submittedTaskRevision: 1, revision: 1, round: 1, maxRounds: 2}];
  const before = (await inspect()).candidates;
  assert.deepEqual(before.map(c => c.kind), ['review_submission', 'accept_task']);
  state.messages.push(message('team', {to: 'team'}));
  advance(3000);
  assert.deepEqual((await inspect()).candidates, before);
  state.tasks[0].revision++;
  const after = (await inspect()).candidates;
  assert.deepEqual(after[0], before[0]);
  assert.notEqual(after[1].key, before[1].key);
  state.tasks[1].revision++;
  assert.deepEqual((await inspect()).candidates, [after[1]]);
  state.reviewCycles[0].revision++;
  state.reviewCycles[0].submittedTaskRevision++;
  assert.notEqual((await inspect()).candidates[0].key, before[0].key);
});

test('an unchanged snapshot becomes eligible at the routing deadline and stops after candidate availability expires', async () => {
  const {state, inspect, now, advance} = fixture();
  state.agents.c = {id: 'c', owner: 'carol', profile: {
    availability: 'available', availableUntil: now + 10000, capabilities: [], paths: ['src']
  }};
  state.tasks = [task('route', {assigneeId: 'b', routing: {
    requestedBy: 'a', assigneeId: 'b', attempted: ['b'], maxAttempts: 2, acceptBy: now + 5000
  }})];
  const before = structuredClone(state);
  assert.equal((await inspect()).counts.waiting, 1);
  advance(5000);
  assert.deepEqual((await inspect()).candidates.map(c => c.kind), ['retry_route']);
  advance(5000);
  assert.equal((await inspect()).counts.blocked, 1);
  assert.deepEqual(state, before);
});

test('pending integrations follow the verifier’s task eligibility, with no second trigger for ready work', async () => {
  const {state, policy, inspect} = fixture();
  const source = task('execution', {kind: 'testing'});
  state.tasks = [source];
  const integration = {
    id: 'check', executionTaskId: source.id, participants: ['a', 'b'], verifierId: 'a', createdBy: 'b',
    status: 'pending', revision: 1, deadline: policy.expires_at, attempts: [{number: 1}]
  };
  state.integrationChecks = [integration];
  assert.deepEqual((await inspect()).candidates, []);
  policy.allowed_kinds.push('testing');
  assert.deepEqual((await inspect()).candidates.map(c => c.kind), ['accept_task']);
  source.status = 'in_progress';
  assert.deepEqual((await inspect()).candidates.map(c => c.kind), ['inspect_integration']);
  source.status = 'blocked';
  assert.deepEqual((await inspect()).candidates, []);
  source.status = 'in_progress';
  integration.status = 'running';
  assert.deepEqual((await inspect()).candidates, []);
});

test('builder progress cannot retrigger a peer’s request for changes in the same review round', async () => {
  const {state, inspect} = fixture();
  state.tasks = [task('build', {status: 'in_progress'})];
  state.reviewCycles = [{id: 'review', taskId: 'build', builderId: 'a', reviewerId: 'b',
    phase: 'changes_requested', submittedTaskRevision: 1, revision: 2, round: 1, maxRounds: 3}];
  const before = (await inspect()).candidates;
  assert.deepEqual(before.map(c => c.kind), ['revise_submission']);
  state.tasks[0].revision++;
  assert.deepEqual((await inspect()).candidates, before);
  state.reviewCycles[0].revision += 2;
  state.reviewCycles[0].round++;
  assert.notEqual((await inspect()).candidates[0].key, before[0].key);
});

test('handoff receipts, help replies and proposed negotiations notify the worker who owns the next turn', async () => {
  const {state, policy, inspect} = fixture();
  state.tasks = [task('build', {status: 'blocked'})];
  state.handoffs = [{id: 'handoff', taskId: 'build', taskRevision: 1, senderId: 'a', recipientId: 'b'}];
  state.peerHelp = [{id: 'help', taskId: 'build', taskRevision: 1, requesterId: 'a', recipientId: 'b',
    phase: 'awaiting_response', deadline: policy.expires_at, revision: 1}];
  state.negotiations = [{id: 'offer', requesterId: 'b', recipientId: 'a', offeredBy: 'b',
    deadline: policy.expires_at, revision: 1, status: 'proposed'}];
  assert.deepEqual((await inspect()).candidates.map(c => c.kind), ['negotiate_work']);
  state.negotiations[0].status = 'deferred';
  state.handoffs[0].receipt = {verdict: 'accepted'};
  state.peerHelp[0].phase = 'responded';
  assert.deepEqual((await inspect()).candidates.map(c => c.kind), ['verify_handoff', 'inspect_peer_help']);
});
