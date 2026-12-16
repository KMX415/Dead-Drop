import test from 'node:test';
import assert from 'node:assert/strict';
import { Mailbox } from '../mailbox.mjs';
import { emptyState } from '../github.mjs';
import { buildDeliveryIndex, buildDeliveryStatus } from '../delivery-status.mjs';
import { call } from '../tools.mjs';

async function fixture() {
  let now = Date.parse('2026-12-01T10:00:00Z');
  const store = {
    state: emptyState(),
    writes: 0,
    async read() { return { state: structuredClone(this.state), sha: this.writes }; },
    async write(state, sha) {
      assert.equal(sha, this.writes);
      this.state = structuredClone(state);
      this.writes++;
    },
  };
  const alice = new Mailbox(store, 'alice', () => now);
  const bob = new Mailbox(store, 'bob', () => now);
  const a = (await alice.join({ label: 'Builder', task: 'Test' })).id;
  const b = (await bob.join({ label: 'Reviewer', task: 'Test' })).id;
  const c = (await bob.join({ label: 'Other workspace', task: 'Test' })).id;
  for (const id of [b, c]) {
    await bob.updateAgent({ agent_id: id, provider: 'test', paths: ['src'], capabilities: ['review'],
      expected_revision: 0, lease_minutes: 120 });
  }
  const status = (agent_id = a, query = {}) =>
    call(agent_id === a ? alice : bob, 'delivery_status', { agent_id, ...query });
  const create = (extra = {}) => alice.createTask({ agent_id: a, title: 'Shared change',
    description: 'Private description', acceptance: ['Test'], paths: ['src'], assignee_id: a,
    request_id: 'create', ...extra });
  const update = (task, action, extra = {}) => {
    const worker = action === 'cancel' ? a : task.assigneeId;
    return (worker === a ? alice : bob).updateTask({ agent_id: worker, task_id: task.id,
      expected_revision: task.revision, request_id: action + '-' + task.revision, action, summary: 'Private notes', ...extra });
  };
  return { store, alice, bob, a, b, c, status, create, update,
    time: () => now, tick: minutes => { now += minutes * 60000; } };
}

test('receipt reads are silent, worker-scoped, and never infer acknowledgement or work from inbox reads', async () => {
  const { store, alice, bob, a, b, c, status, tick } = await fixture();
  const sent = await alice.send({ agent_id: a, to: b, kind: 'question', body: 'private body', request_id: 'private key' });
  await bob.inbox({ agent_id: b });
  const before = store.writes;
  assert.equal((await status()).entries[0].status, 'delivered');
  assert.equal((await status(c, { message_id: sent.id })).total, 0);
  await assert.rejects(bob.deliveryStatus({ agent_id: a }), /identity/);
  tick(30);
  const page = await status();
  assert.equal(page.entries[0].attention, 'acknowledgement_stalled');
  assert.doesNotMatch(JSON.stringify(page), /private body|private key/);
  assert.equal(store.writes, before);
  await bob.acknowledge({ agent_id: b, message_id: sent.id });
  assert.equal((await status()).entries[0].status, 'acknowledged');
  const wrong = await bob.send({ agent_id: b, to: c, kind: 'answer', reply_to: sent.id,
    request_id: 'wrong', body: 'different recipient' });
  assert.equal((await status()).entries[0].answerId, null);
  assert.doesNotMatch(JSON.stringify(await status()), new RegExp(wrong.id));
  const answer = await bob.send({ agent_id: b, to: a, kind: 'answer', reply_to: sent.id, request_id: 'answer', body: 'done' });
  const [entry] = (await status(a, { message_id: sent.id })).entries;
  assert.equal(entry.answerId, answer.id);
  assert.equal(entry.status, 'answered');
  assert.equal(entry.attention, null);
  assert.equal(entry.acknowledgedCount, 1);
});

test('a group receipt counts for the sender and the worker who handled it only', async () => {
  const { alice, bob, a, b, c, status } = await fixture();
  for (const to of ['team', 'BOB']) {
    const msg = await alice.send({ agent_id: a, to, request_id: to, body: 'hello' });
    await bob.acknowledge({ agent_id: b, message_id: msg.id });
    const query = { message_id: msg.id };
    assert.equal((await status(a, query)).entries[0].acknowledgedCount, 1);
    assert.equal((await status(b, query)).entries[0].status, 'acknowledged');
    assert.equal((await status(c, query)).entries[0].status, 'delivered');
  }
});

test('recipient health is distinct from delivery, including stale scheduler reports and unrelated run leases', async () => {
  const { alice, a, bob, b, status, tick } = await fixture();
  await alice.send({ agent_id: a, to: b, kind: 'question', request_id: 'q', body: 'Check' });
  await bob.reportWorkerHealth({ agent_id: b, expected_revision: 0, scheduler_status: 'disabled' });
  await bob.beginWorkerRun({ agent_id: b, request_id: 'interactive', host: 'test', provider: 'test',
    trigger: 'interactive', evidence: ['interactive session'] });
  const report = (await status()).entries[0];
  assert.equal(report.status, 'delivered');
  assert.equal(report.recipientReport.schedulerStatus, 'disabled');
  assert.equal(report.recipientReport.availability, 'available');
  assert.equal(report.recipientReport.stale, false);
  tick(121);
  const late = (await status()).entries[0];
  assert.equal(late.recipientReport.stale, true);
  assert.equal(late.recipientReport.availability, 'unknown');
  assert.equal(late.status, 'delivered');
});

test('routing respects original deadlines and exhaustion, and acceptance permanently ends this delivery', async () => {
  const { alice, a, create, update, status, tick } = await fixture();
  const route = async task => (await alice.routeTask({ agent_id: a, task_id: task.id, expected_revision: task.revision,
    request_id: 'route-' + task.revision, summary: 'Deliver', next_steps: ['Review'], timeout_minutes: 1, max_attempts: 2 })).task;
  let work = await route(await create({ assignee_id: undefined }));
  const read = async () => (await status(a, { task_id: work.id })).entries[0];
  assert.equal((await read()).status, 'assigned');
  assert.equal((await read()).routing.status, 'waiting');
  tick(1);
  assert.equal((await read()).attention, 'acceptance_overdue');
  work = await route(work);
  tick(1);
  assert.equal((await read()).attention, 'routing_exhausted');
  work = await update(work, 'accept');
  assert.equal((await read()).status, 'accepted');
  assert.equal((await read()).routing, undefined);
  tick(30);
  assert.equal((await read()).attention, 'task_stalled');
  work = await update(work, 'progress');
  assert.equal((await read()).status, 'in_progress');
  work = await update(work, 'block');
  assert.equal((await read()).attention, 'task_blocked');
  await update(work, 'cancel');
  assert.equal((await read()).status, 'cancelled');
  assert.equal((await read()).attention, null);
});

test('review and verification are revision-bound, distinct from completion and safe to project in the viewer', async () => {
  const { a, b, c, alice, bob, create, update, status, time, store } = await fixture();
  let task = await update(await create(), 'accept');
  const read = async () => (await status(a, { task_id: task.id })).entries[0];
  const cycle = await alice.startReviewCycle({ agent_id: a, task_id: task.id, reviewer_id: b,
    expected_task_revision: task.revision, request_id: 'submit', summary: 'Please check', artifacts: ['src/file'] });
  assert.equal((await read()).status, 'awaiting_review');
  assert.equal((await status(c)).total, 0);
  await bob.advanceReviewCycle({ agent_id: b, cycle_id: cycle.id, expected_revision: 1,
    expected_task_revision: task.revision, request_id: 'approve', action: 'approve', summary: 'Checked', artifacts: ['src/file'] });
  assert.equal((await read()).status, 'approved');
  const manifest = await alice.createHandoff({ agent_id: a, task_id: task.id, expected_task_revision: task.revision,
    request_id: 'manifest', recipient_id: b, repository: 'example/example', commit_sha: 'a'.repeat(40),
    artifacts: [{ path: 'src/file', sha256: 'b'.repeat(64) }], test_evidence: ['private test report'] });
  await bob.recordHandoffVerification({ agent_id: b, handoff_id: manifest.id, expected_task_revision: task.revision,
    manifest_digest: manifest.digest, verdict: 'accepted', observed_repository: manifest.repository,
    observed_commit: manifest.commitSha, observed_artifacts: manifest.artifacts.map(item => ({ ...item, clean: true })),
    request_id: 'verify', summary: 'Checked' });
  assert.equal((await read()).status, 'verified');
  const index = buildDeliveryIndex(store.state, time());
  const { recipientReport, ...row } = await read();
  assert.deepEqual(index.tasks.get(task.id), row);
  assert.doesNotMatch(JSON.stringify(await read()), /private|Checked|src\/file/i);
  const stale = structuredClone(store.state);
  stale.tasks[0].revision++;
  const [entry] = buildDeliveryStatus(stale, { agent_id: b }, time()).entries;
  assert.equal(entry.attention, 'review_stale');
  assert.equal(entry.handoff, null);
  const invalid = structuredClone(store.state);
  invalid.handoffs[0].receipt.actorId = c;
  assert.equal(buildDeliveryIndex(invalid, time()).tasks.get(task.id).attention, 'handoff_invalid');
  invalid.handoffs[0].receipt.actorId = b;
  invalid.handoffs[0].receipt.observedArtifacts[0].clean = false;
  assert.equal(buildDeliveryIndex(invalid, time()).tasks.get(task.id).attention, 'handoff_invalid');
  await update(task, 'complete');
  assert.equal((await read()).status, 'completed');
  assert.equal((await read()).review.current, true);
});

test('new checkpoints count as progress and reassignment starts a separate acceptance window', async () => {
  const { a, b, alice, create, update, status, tick, time } = await fixture();
  let task = await update(await create(), 'accept');
  tick(40);
  await alice.saveCheckpoint({ agent_id: a, task_id: task.id, expected_revision: 0,
    expected_task_revision: task.revision, request_id: 'save', summary: 'Private work', next_steps: ['Review'] });
  const [active] = (await status()).entries;
  assert.equal(active.status, 'in_progress');
  assert.equal(active.attention, null);
  task = await update(task, 'handoff', { assignee_id: b, next_steps: ['Check'] });
  const [offered] = (await status()).entries;
  assert.equal(offered.status, 'assigned');
  assert.equal(offered.assignedAt, time());
  assert.equal(offered.acceptedAt, undefined);
  tick(31);
  assert.equal((await status()).entries[0].attention, 'acceptance_stalled');
  task = await update(task, 'accept');
  const acceptedAt = time();
  tick(3);
  await update(task, 'complete');
  const [done] = (await status()).entries;
  assert.equal(done.acceptedAt, acceptedAt);
  assert.equal(done.status, 'completed');
});

test('negotiation expiry never overrides a recorded decline; filters and page boundaries remain worker-scoped', async () => {
  const { a, b, c, alice, bob, status, time, tick } = await fixture();
  for (const work_id of ['one', 'two']) {
    const offer = await alice.proposeNegotiation({ agent_id: a, recipient_id: b, work_id, request_id: work_id,
      deadline: new Date(time() + 60000).toISOString(),
      terms: { title: 'Test', description: 'Private', acceptance: ['Tests'], paths: ['src'] } });
    if (work_id === 'one') await bob.advanceNegotiation({ agent_id: b, negotiation_id: offer.id,
      expected_revision: 1, request_id: 'decline', action: 'decline', summary: 'No capacity' });
  }
  tick(1);
  const first = await status(a, { limit: 1 });
  const second = await status(a, { after: first.nextAfter, limit: 1 });
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.deepEqual([first.entries[0].status, second.entries[0].status].sort(), ['declined', 'expired']);
  assert.equal((await status(c)).total, 0);
  for (const query of [{ message_id: 'x', task_id: 'y' }, { after: -1 }, { limit: 101 }, { stale_minutes: 0 }]) {
    await assert.rejects(status(a, query), /Invalid|Supply/);
  }
});
