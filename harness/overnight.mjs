import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createTeam } from './core.mjs';
import { Mailbox } from '../mailbox.mjs';
import { identity } from '../listener.mjs';
import { createListener } from '../listener-core.mjs';
import { readJSON, writeJSON } from '../listener-state.mjs';
import { openNative, readNative } from '../native-wake.mjs';
import { manageNative } from '../wake.mjs';

const hour = 3_600_000;

// The local CAS store increments its revision on each committed write, even
// when the caller loses the response. Probing that counter reads no content.
function observedStore(team, login) {
  const counts = {probes:0, contentReads:0, verifications:0, unpinnedReads:0};
  const faults = [];
  return {
    counts,
    failProbe(status, retryAfterMs = 0) { faults.push({status, retryAfterMs}); },
    store: {
      repo:team.store.repo,
      async verify() { counts.verifications++; return login; },
      async probeRevision() {
        counts.probes++;
        if (faults.length) throw Object.assign(new Error('Synthetic probe failure'), faults.shift());
        return {revision:String(team.metrics.writes)};
      },
      async read(revision) {
        const record = await team.store.read();
        if (revision === undefined) counts.unpinnedReads++;
        else {
          counts.contentReads++;
          assert.equal(revision, String(record.sha), 'listener did not read the probed revision');
        }
        return record;
      },
      async write(state, sha, {beforeWrite} = {}) {
        await beforeWrite?.();
        return team.store.write(state, sha);
      },
    },
  };
}

/** One virtual day. No real timers for polling, network requests or provider launches. */
export async function runOvernight({directory} = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('Explicit overnight directory required');
  await mkdir(directory, {recursive:true});
  if ((await lstat(directory)).isSymbolicLink() || (await readdir(directory)).length) {
    throw new Error('Use a fresh empty overnight directory');
  }
  const root = join(directory, 'overnight');
  await mkdir(root);
  const team = await createTeam({directory:root});
  const {a1:host, b1:peer} = team.workers;
  const start = team.advance(0);
  let time = start;
  const now = () => time;
  const jump = target => { time = team.advance(target - time); };
  const {store, counts, failProbe} = observedStore(team, host.owner);
  // Exercise the gateway-shaped wake path without a provider, CLI scratch directory or user config.
  const env = {AGENT_MAILBOX_REPO:store.repo, DEAD_DROP_HERMES_KEY:randomUUID()};
  const saved = await readJSON(join(host.directory, 'identity.json'));
  const journal = join(host.directory, 'listener-state.json');
  await writeJSON(join(host.directory, 'mailbox-worker.json'), saved);
  await manageNative('configure', ['--provider','hermes','--acknowledge-hermes-access',
    '--peer',peer.id,'--hours','24','--reply'], {directory:host.directory, store, env, now});

  const questions = [], dispatched = [], backoffSeconds = [];
  const sessionId = randomUUID();
  async function invoke(request) {
    const {context} = JSON.parse(request.prompt.split('\n').at(-1));
    assert.equal(context.body, questions[dispatched.length]?.body, 'unexpected or duplicate dispatch');
    if (dispatched.length) assert.equal(request.sessionId, sessionId, 'lost the saved session');
    dispatched.push(context.body);
    return {sessionId, messageCount:dispatched.length * 2,
      text:JSON.stringify({action:'answer', text:'Received ' + context.body})};
  }

  const checkBinding = async () => assert.deepEqual(await identity(host.directory, store.repo), saved);
  let check, consumer, restarts = 0, idleTurns = 0, idleChecks = 0;
  async function boot() {
    await checkBinding();
    const previous = await readJSON(journal);
    const mailbox = new Mailbox(store, host.owner, now);
    check = createListener({mailbox, saved, now, previous});
    consumer = await openNative({directory:host.directory, saved, mailbox, env, checkBinding,
      stopping:() => false}, {invoke, now});
    if (previous) restarts++;
  }
  async function observe(failures = 0) {
    let snapshot;
    const data = await check(state => { snapshot = state; });
    assert.equal(data.failures, failures);
    assert.equal(!!snapshot, failures === 0, 'no cached snapshot during backoff');
    assert.ok(data.nextCheckAt > time && data.nextCheckAt <= time + 300_000);
    await writeJSON(journal, data);
    return {data, snapshot};
  }
  // Follow the listener's actual next-check times. Each phase ends at the
  // first scheduled check on or after its target, capped by authorization.
  async function idleUntil(hours) {
    const before = dispatched.length;
    while (time < start + hours * hour) {
      const {data, snapshot} = await observe();
      assert.equal(data.signal, null);
      assert.equal(await consumer.consume(snapshot, data.signal), undefined);
      idleChecks++;
      jump(Math.min(data.nextCheckAt, start + 24 * hour));
    }
    idleTurns += dispatched.length - before;
    assert.equal(idleTurns, 0);
  }
  async function ask(name) {
    const question = await team.call('b1','send_message', {
      to:host.id, body:'Overnight ' + name, kind:'question', request_id:'overnight-' + name,
    });
    questions.push(question);
  }
  async function deliver() {
    const {data, snapshot} = await observe();
    assert.equal(data.signal?.added, 1);
    const result = await consumer.consume(snapshot, data.signal);
    assert.equal(result.event, 'answer_sent');
    jump(data.nextCheckAt);
  }
  async function fail(attempt, seconds) {
    const {data} = await observe(attempt);
    const delay = (data.nextCheckAt - time) / 1000;
    assert.equal(delay, seconds);
    backoffSeconds.push(delay);
    return data.nextCheckAt;
  }

  await boot();
  await idleUntil(4);
  assert.equal(counts.contentReads, 1, 'idle listener downloaded unchanged content');
  const offlineAt = time;
  check = consumer = undefined;
  jump(offlineAt + 60_000);
  await ask('offline');
  jump(offlineAt + 3 * hour);
  const offlineMinutes = (time - offlineAt) / 60_000;
  await boot();
  team.store.failNext('lost-response');
  await assert.rejects(deliver(), /lost response after commit/);
  assert.equal((await readNative(host.directory, saved)).journal.turns.at(-1).status, 'pending');
  const writes = team.metrics.writes;
  await boot();
  const recovered = await observe();
  assert.equal(recovered.data.signal, null);
  assert.equal((await consumer.consume(recovered.snapshot, null)).event, 'answer_sent');
  assert.equal(team.metrics.writes, writes, 'receipt recovery wrote a duplicate');
  assert.equal(dispatched.length, 1, 'receipt recovery dispatched twice');
  jump(recovered.data.nextCheckAt);

  await idleUntil(9);
  await ask('throttle');
  failProbe(429, 120_500);
  const retry = await fail(1, 121);
  const beforeRestart = {...counts};
  jump(retry - 1);
  await boot();
  assert.equal((await observe(1)).data.nextCheckAt, retry);
  assert.deepEqual(counts, beforeRestart, 'restart bypassed Retry-After');
  jump(retry);
  await deliver();

  await idleUntil(12);
  await ask('outage');
  failProbe(503);
  failProbe(503);
  jump(await fail(1, 30));
  jump(await fail(2, 60));
  await deliver();
  await idleUntil(24);

  assert.equal(consumer.expired(), true);
  await ask('late');
  const late = await observe();
  assert.equal(late.data.signal?.added, 1);
  await assert.rejects(consumer.consume(late.snapshot, late.data.signal), /expired/);
  await assert.rejects(boot(), /outside its time window/);

  const {messages:replies} = await team.call('b1','check_inbox');
  const {messages:unread} = await team.call('a1','check_inbox');
  assert.deepEqual(unread.map(m => m.id), [questions.at(-1).id], 'late question must stay unread');
  const {journal:{turns}} = await readNative(host.directory, saved);
  const answered = questions.slice(0, -1);
  assert.deepEqual(dispatched, answered.map(q => q.body));
  assert.deepEqual(replies.map(m => m.replyTo), answered.map(q => q.id));
  assert.deepEqual(turns.map(t => t.answerId), replies.map(m => m.id));
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.from, host.id);
    assert.equal(reply.to, peer.id);
    assert.equal(reply.kind, 'answer');
    assert.equal(reply.body, 'Received ' + answered[index].body);
    assert.equal(turns[index].status, 'sent');
  }
  return {mode:'accelerated', virtualHours:(time - start) / hour, ...counts, idleChecks, idleTurns,
    scriptedTurns:dispatched.length, linkedReplies:replies.length, restarts, offlineMinutes,
    backoffSeconds, recoveredLostResponse:true, expiryBlocked:true};
}
