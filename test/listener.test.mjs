import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { createListener, listenerOptions } from '../listener-core.mjs';
import { runListener, requestStop, waitForWork } from '../listener.mjs';
import { acquireListener, listenerStatus, readJSON, writeJSON } from '../listener-state.mjs';
import { inspectSettings } from '../settings.mjs';

function fixture() {
  let time = Date.parse('2026-01-01T00:00:00Z');
  const now = () => time;
  const saved = {repo: 'private/mailbox', login: 'reader', agentId: 'reader/' + randomUUID()};
  const peer = 'sender/' + randomUUID();
  const state = emptyState();
  state.agents[saved.agentId] = {id: saved.agentId, owner: saved.login};
  state.agents[peer] = {id: peer, owner: 'sender'};
  const store = {
    repo: saved.repo, reads: 0, probes: 0, checks: 0, revision: 1,
    async verify() { this.checks++; return saved.login; },
    async read(revision) {
      assert.equal(revision, String(this.revision));
      this.reads++;
      return {state: structuredClone(state)};
    },
    async probeRevision() { this.probes++; return {revision: String(this.revision)}; },
    async write() { assert.fail('listener wrote to mailbox'); },
  };
  function send(to = saved.agentId) {
    const message = {id: randomUUID(), to, from: peer, sequence: state.messages.length + 1,
      kind: 'question', createdAt: now(), body: 'private example', acknowledgedBy: []};
    state.messages.push(message);
    store.revision++;
    return message;
  }
  const mailbox = new Mailbox(store, saved.login, now);
  return {store, saved, state, send, now, advance(ms) { time += ms; },
    listen: previous => createListener({mailbox, saved, now, previous})};
}

test('balanced polling simulates a day without idle content downloads or model activity', async () => {
  const f = fixture();
  const check = f.listen();
  const start = f.now();
  const intervals = new Set();
  while (f.now() - start < 86400000) {
    const data = await check();
    assert.equal(data.changed, false);
    assert.equal(data.signal, null);
    intervals.add(data.nextCheckAt - f.now());
    f.advance(data.nextCheckAt - f.now());
  }
  assert.deepEqual([...intervals], [15000, 60000, 300000]);
  assert.equal(f.store.probes, 302);
  assert.equal(f.store.reads, 1);
  f.send();
  const wake = await check();
  assert.equal(wake.nextCheckAt - f.now(), 15000);
  assert.equal(wake.signal.added, 1);
  assert.equal(f.store.reads, 2);
});

test('one signal per batch, partial drain, exact restart, unrelated writes and new arrivals', async () => {
  const f = fixture();
  const messages = Array.from({length: 4}, () => f.send());
  let check = f.listen();
  const first = await check();
  assert.equal(first.signal.added, 4);
  assert.doesNotMatch(JSON.stringify(first), /private example|sender\/|reader\//);
  check = f.listen(first);
  f.send('team');
  const second = await check();
  assert.equal(second.signal.id, first.signal.id);
  assert.equal(second.changed, false);
  for (const message of messages.slice(0, 3)) message.acknowledgedBy.push(f.saved.agentId);
  f.store.revision++;
  const remainder = await check();
  assert.equal(remainder.counts.actionable, 1);
  assert.equal(remainder.changed, true);
  assert.notEqual(remainder.signal.id, first.signal.id);
  assert.equal((await check()).changed, false);
  messages[3].acknowledgedBy.push(f.saved.agentId);
  f.store.revision++;
  assert.equal((await check()).signal, null);
  f.send();
  assert.equal((await check()).signal.added, 1);
});

test('rate reset survives restart and failed snapshot loads retry the same revision', async () => {
  const f = fixture();
  f.send();
  const read = f.store.read;
  f.store.read = async () => { throw Object.assign(new Error('sensitive token'), {status: 429, retryAfterMs: 800500}); };
  const error = await f.listen()();
  assert.doesNotMatch(JSON.stringify(error), /sensitive token/);
  assert.equal(error.nextCheckAt - f.now(), 801000);
  const retry = f.listen(error);
  f.advance(800000);
  assert.equal((await retry()).failures, 1);
  assert.equal(f.store.probes, 1);
  f.advance(1000);
  f.store.read = read;
  const recovered = await retry();
  assert.equal(recovered.failures, 0);
  assert.equal(recovered.signal.added, 1);
});

test('account mismatch blocks new delivery and never emits cached work during an outage', async () => {
  const f = fixture();
  const check = f.listen();
  await check();
  f.store.verify = async () => 'another';
  f.send();
  const failure = await check();
  assert.equal(failure.failures, 1);
  assert.equal(failure.signal, null);
  assert.equal(f.store.reads, 1);
  assert.equal(failure.nextCheckAt - f.now(), 30000);
});

async function runtime(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dead-drop-listener-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const f = fixture();
  const env = {AGENT_MAILBOX_REPO: f.saved.repo};
  const args = {directory, store: f.store, env};
  const identity = join(directory, 'mailbox-worker.json');
  return {...f, directory, env, args, identity};
}

test('concurrent starts respect a single owner, stale lock recovers and stop targets only its run', async t => {
  const {directory} = await runtime(t);
  await mkdir(join(directory, 'listener.lock'));
  await writeFile(join(directory, 'listener.lock', '2147483647-' + randomUUID()), '');
  const attempts = await Promise.allSettled([acquireListener(directory), acquireListener(directory)]);
  const owners = attempts.filter(r => r.status === 'fulfilled');
  assert.equal(owners.length, 1);
  const lock = owners[0].value;
  assert.equal((await requestStop(directory)).status, 'stopping');
  await lock.release();
  const next = await acquireListener(directory);
  assert.notEqual(next.name, lock.name);
  assert.equal(await readJSON(join(directory, next.name + '.stop')), undefined);
  await next.release();
});

test('no automatic registration or restricted tool escalation, local settings validate offline', async t => {
  const {args, saved, identity, directory, env, store} = await runtime(t);
  await assert.rejects(runListener({...args, once: true}), /saved worker/);
  assert.deepEqual(await readdir(directory), []);
  await writeJSON(identity, saved);
  await assert.rejects(runListener({...args, env: {...env, DEAD_DROP_TOOLS: 'send_message'}, once: true}), /not enabled/);
  assert.equal(store.probes, 0);
  await writeJSON(join(directory, 'listener.json'), {preset:'active', idleSeconds: 240});
  const report = await inspectSettings(pathToFileURL(directory + sep), env);
  assert.deepEqual(report.listener, {preset:'active', activeSeconds:10, idleSeconds:240});
  const one = await runListener({...args, env: {...env, DEAD_DROP_TOOLS: 'check_inbox'}, once: true});
  assert.equal(one.status, 'checked');
  assert.equal(one.messagesOnly, true);
  assert.equal((await listenerStatus(directory)).status, 'stopped');
  for (const input of [null, {preset:null}, {preset:'missing'}, {idleSeconds:10}, {activeSeconds:12.5},
    {idleSeconds:3601}, {activeSeconds:'15'}, {command:'echo example'}]) assert.throws(() => listenerOptions(input));
});

test('local waiter observes a signal, restart preserves cursor and stop releases the listener', async t => {
  const {args, send, identity, saved, directory, env} = await runtime(t);
  await writeJSON(identity, saved);
  send();
  const events = [];
  for (let i = 0; i < 2; i++) {
    const ready = Promise.withResolvers();
    const running = runListener({...args, emit: event => events.push(event), ready: ready.resolve});
    await Promise.race([ready.promise, running]);
    try {
      const work = await waitForWork(directory, undefined, env);
      assert.equal(work.signal.id, events[0].signal.id);
      assert.equal(events.length, 1);
      await assert.rejects(waitForWork(directory, undefined, {...env, DEAD_DROP_TOOLS:'check_inbox'}), /scope differs/);
      await assert.rejects(runListener({...args, once:true}), /already running/);
    } finally {
      await requestStop(directory);
      await running;
    }
  }
  assert.equal((await listenerStatus(directory)).status, 'stopped');
});

test('wait rejects a scope mismatch even when idle, and ignores stale data until recovery', async t => {
  const {directory, saved, identity, env, listen, send} = await runtime(t);
  await writeJSON(identity, saved);
  const lock = await acquireListener(directory);
  const path = join(directory, 'listener-state.json');
  const data = {...await listen()(), run: lock.name, nextCheckAt: Date.now() + 60000};
  await writeJSON(path, data);
  await assert.rejects(waitForWork(directory, undefined, {...env, DEAD_DROP_TOOLS:'check_inbox'}), /scope differs/);
  send();
  const pending = {...await listen()(), run: lock.name, nextCheckAt: Date.now() - 70000};
  await writeJSON(path, pending);
  assert.equal((await listenerStatus(directory)).status, 'stale');
  const waiting = waitForWork(directory, undefined, env);
  await new Promise(resolve => setTimeout(resolve, 60));
  const replacement = {...pending.signal, id: randomUUID()};
  await writeJSON(path, {...pending, signal: replacement, nextCheckAt: Date.now() + 60000});
  assert.equal((await waiting).signal.id, replacement.id);
  await lock.release();
});

test('stop and worker replacement while a read is in flight both suppress notification', async t => {
  for (const stop of [true, false]) {
    const {args, saved, send, identity, store, directory} = await runtime(t);
    await writeJSON(identity, saved);
    send();
    const read = store.read;
    store.read = async () => {
      if (stop) await requestStop(directory);
      else await writeJSON(identity, {...saved, agentId:'reader/' + randomUUID()});
      return read.call(store, String(store.revision));
    };
    const operation = runListener({...args, once:true, emit:assert.fail});
    if (stop) assert.equal(await operation, undefined);
    else await assert.rejects(operation, /worker changed/);
    assert.equal(await readJSON(join(directory, 'listener-state.json')), undefined);
  }
});
