import { fork } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { GitHubStore } from './github.mjs';
import { roomStore } from './rooms.mjs';
import { wakeDirectory } from './native-config.mjs';
import { Mailbox } from './mailbox.mjs';
import { configuredRepo, validateWorker } from './config.mjs';
import { normalizeAllowedTools, assertToolAllowed } from './tool-access.mjs';
import { policyReader } from './coordination.mjs';
import { createListener, listenerOptions, workerKey } from './listener-core.mjs';
import { acquireListener, listenerOwner, listenerStatus, readJSON, writeJSON } from './listener-state.mjs';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const usage = 'Usage: node listener.mjs start [--independent | --recover] | run | once | status | stop | wait [--after SIGNAL_ID]';
const print = data => console.log(JSON.stringify(data));

export async function identity(directory, repo) {
  const saved = await readJSON(join(directory, 'mailbox-worker.json'));
  if (!saved) throw new Error('Run authorized Dead Drop setup first. Listener requires a saved worker.');
  validateWorker(saved, repo, saved.login);
  return saved;
}

function messageScope(env) {
  const tools = normalizeAllowedTools(env.DEAD_DROP_TOOLS);
  assertToolAllowed('check_inbox', tools);
  // Any restricted surface uses the inbox alone. Never inspect the full planner
  // through a narrower connection.
  return tools !== null;
}

export async function runListener({directory = runtime, store = new GitHubStore(), env = process.env, openConsumer, roomId,
  once = false, emit = print, ready, signal, readRepo = () => configuredRepo(env)} = {}) {
  const root = directory;
  const saved = await identity(root, store.repo);
  if (roomId !== undefined) {
    directory = wakeDirectory(root, roomId);
    assertToolAllowed('list_rooms', normalizeAllowedTools(env.DEAD_DROP_TOOLS));
    store = roomStore(store,{roomId,agentId:saved.agentId,login:saved.login});
  }
  const messagesOnly = messageScope(env);
  const options = listenerOptions(await readJSON(join(root, 'listener.json')));
  const mailbox = new Mailbox(store, saved.login, Date.now,
    policyReader(store.repo, saved.login, join(root, 'autonomy.json')));
  const lock = await acquireListener(directory);
  const stopPath = join(directory, lock.name + '.stop');
  const journal = join(directory, 'listener-state.json');
  let consumer;
  const stopping = async () => signal?.aborted || consumer?.expired() || await readJSON(stopPath);
  const ownsChannel = async () => (await listenerOwner(directory))?.name === lock.name;
  async function checkBinding() {
    if (!await ownsChannel()) throw new Error('Listener ownership changed. Check the active listener.');
    const current = await identity(root, readRepo());
    if (workerKey(current) !== workerKey(saved)) throw new Error('Saved worker changed. Restart the listener.');
  }
  try {
    consumer = await openConsumer?.({directory, root, roomId, saved, mailbox, env, messagesOnly, stopping, checkBinding});
    const owner = {run: lock.name, nativeWake: !!consumer, nativeBinding: consumer?.binding};
    const previous = await readJSON(journal);
    const check = createListener({mailbox, saved, messagesOnly, options, previous});
    let started = false;
    let lastFailure;
    while (!await stopping()) {
      await checkBinding();
      let snapshot;
      const data = await check(state => { snapshot = state; });
      if (await stopping()) break;
      await checkBinding();
      if (roomId && snapshot?.room?.status === 'closed') {
        const reason = 'Room closed. No new turns are allowed.';
        await writeJSON(journal, {...data, signal:null, reason, ...owner});
        // A response can be lost immediately before closure. Allow receipt
        // reconciliation without selecting work or writing to a closed room.
        if (consumer) await consumer.consume(snapshot,null);
        if (!started) ready?.({status:'stopped',reason});
        return {status:'stopped',reason};
      }
      await writeJSON(journal, {...data, ...owner, options});
      const status = await listenerStatus(directory);
      if (!started) ready?.(status);
      started = true;
      if (consumer && !data.failures) {
        let outcome;
        try {
          outcome = await consumer.consume(snapshot, data.signal);
        } catch (error) {
          // Background stderr is discarded. Leave a content-free diagnostic
          // even if a connection fails before a turn reaches the native journal.
          if (await ownsChannel()) await writeJSON(journal, {...data, ...owner, options,
            reason:error.providerHint ?? 'Native wake paused. Review wake status and results, then check access with npm run doctor.'});
          throw error;
        }
        if (outcome) {
          emit(outcome);
          if (outcome.event.startsWith('waiting_for_')) {
            data.reason = outcome.event === 'waiting_for_worker'
              ? 'Reconcile the unfinished worker run.' : 'Inspect the pending CLI reply before continuing.';
            status.reason = data.reason;
            await checkBinding();
            await writeJSON(journal, {...data, ...owner, options});
          }
        }
        if (!once && consumer.finished()) break;
      }
      if (once) {
        const {pid, nextCheckAt, ...observation} = status;
        return {...observation, status: data.failures ? 'backoff' : 'checked'};
      }
      if (data.changed) emit({event: 'work_available', signal: data.signal, counts: data.counts});
      if (data.failures && data.reason !== lastFailure) emit({event: 'backoff', reason: data.reason, nextCheckAt: data.nextCheckAt});
      if (!data.failures && lastFailure) emit({event: 'recovered'});
      lastFailure = data.reason;
      // Check for a matching stop request locally, even during a long API backoff.
      while (Date.now() < data.nextCheckAt && !await stopping()) {
        await sleep(Math.min(1000, data.nextCheckAt - Date.now()));
      }
    }
  } finally {
    if (await ownsChannel()) await lock.release();
    await rm(stopPath, {force: true});
  }
}

export async function requestStop(directory = runtime, {nativeOnly = false} = {}) {
  const owner = await listenerOwner(directory);
  if (!owner?.running) return {status: 'stopped'};
  if (nativeOnly) {
    const journal = await readJSON(join(directory, 'listener-state.json'));
    if (journal?.run !== owner.name || !journal?.nativeWake) throw new Error('No active native wake in this checkout');
  }
  await writeJSON(join(directory, owner.name + '.stop'), true);
  return {status: 'stopping', pid: owner.pid};
}

export function start(moduleUrl = import.meta.url, args = []) {
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(moduleUrl), ['run', ...args], {
      detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Listener exited before startup. Use run for diagnostics.')));
    child.once('message', result => {
      child.disconnect();
      child.unref();
      if (result.error) reject(new Error(result.error));
      else resolve(result);
    });
  });
}

export async function waitForWork(directory, after, env = process.env) {
  const saved = await identity(directory, configuredRepo(env));
  const messagesOnly = messageScope(env);
  while (true) {
    const status = await listenerStatus(directory);
    if (['stopped', 'stopping'].includes(status.status)) throw new Error('Listener is ' + status.status);
    // A cold segmented read can take longer than the stale threshold. Withhold
    // signals until the live owner has finished rather than dropping its waiter.
    if (status.status !== 'starting') {
      const state = await readJSON(join(directory, 'listener-state.json'));
      const current = await identity(directory, configuredRepo(env));
      if (state.binding !== workerKey(saved) || state.binding !== workerKey(current) || state.messagesOnly !== messagesOnly) {
        throw new Error('Listener worker or tool scope differs from this process');
      }
      if (status.signal && status.signal.id !== after) {
        const owner = await listenerOwner(directory);
        if (owner?.running && state.run === owner.name && !state.failures && state.signal?.id === status.signal.id &&
            !await readJSON(join(directory, owner.name + '.stop'))) {
          return {event: 'work_available', signal: status.signal, counts: status.counts};
        }
      }
    }
    await sleep(500);
  }
}

async function main([action, ...args]) {
  if (action === 'start' && args.length === 1 && args[0] === '--recover') {
    const {startRecovery} = await import('./listener-recovery.mjs');
    return print(await startRecovery());
  }
  if (action === 'start' && args.length === 1 && args[0] === '--independent') {
    const {startIndependent} = await import('./windows-listener.mjs');
    return print(await startIndependent());
  }
  if (action === 'wait' && (!args.length || (args.length === 2 && args[0] === '--after' && /^[a-f0-9-]{36}$/.test(args[1])))) {
    return print(await waitForWork(runtime, args[1]));
  }
  if (args.length) throw new Error(usage);
  switch (action) {
    case 'start': return print(await start());
    case 'stop': {
      const {cancelRecovery} = await import('./listener-recovery.mjs');
      await cancelRecovery(runtime,'channel');
      return print(await requestStop());
    }
    case 'status': {
      const {recoveryStatus} = await import('./listener-recovery.mjs');
      return print({...await listenerStatus(runtime),...await recoveryStatus(runtime,'channel')});
    }
    case 'once': {
      const observation = await runListener({once: true});
      print(observation);
      if (observation?.failures) process.exitCode = 1;
      return;
    }
    case 'run': {
      const controller = new AbortController();
      process.on('SIGINT', () => controller.abort());
      process.on('SIGTERM', () => controller.abort());
      return runListener({signal: controller.signal, ready: status => process.send?.(status)});
    }
    case '--help': return console.log(usage);
    default: throw new Error(usage);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    if (process.connected) process.send({error: error.message});
    else console.error(error.message);
    process.exitCode = 1;
  });
}
