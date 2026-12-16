import { mkdir, rename, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configuredRepo, validateWorker } from './config.mjs';
import { configureNative, parseNativeOptions, wakeDirectory } from './native-config.mjs';
import { roomStore, validateRoomId } from './rooms.mjs';
import { nativeScope, nativeSummary, openNative, readNative } from './native-wake.mjs';
import { identity, requestStop, runListener, start } from './listener.mjs';
import { acquireListener, listenerStatus, readJSON, writeJSON } from './listener-state.mjs';
import { GitHubStore } from './github.mjs';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const usage = [
  'node wake.mjs configure --provider codex|claude|cursor --peer WORKER_ID [--peer WORKER_ID] --hours N',
  '  [--kinds question,handoff,review_request,accept_task,review_submission,revise_submission,verify_handoff]',
  '  [--max-turns 20] [--timeout-seconds 120] [--reply]',
  '  Add --room ROOM_ID to every command for a separate room. Configure with --history-pairs 1..5 to share earlier answered exchanges.',
  '  Cursor requires --acknowledge-cursor-access (local files and profile tools may be available).',
  'node wake.mjs status | run | once | start | stop | results | skip KEY | retire',
  'node wake.mjs status --rooms   Show all configured room listeners in this checkout.',
  'Configuration alone does not start a model. Only new questions by default. --reply authorizes linked question answers.',
  'See docs/NATIVE-WAKES.md for provider data sharing, limits, and recovery.',
].join('\n');
const print = data => console.log(JSON.stringify(data));
const configPath = dir => join(dir, 'native-wake.json');

export async function inspectNative(root = runtime, env = process.env, roomId) {
  const directory = wakeDirectory(root, roomId);
  const listener = await listenerStatus(directory);
  const monitoring = listener.nativeWake === true;
  if (!await readJSON(configPath(directory))) return {status:'unset', monitoring, listener:listener.status};
  const saved = await identity(root, configuredRepo(env));
  const record = await readNative(directory, saved, {roomId});
  const report = nativeSummary(record);
  if (report.status === 'in_flight' && !monitoring) report.status = 'interrupted';
  const previous = listener.status === 'stopped' ? await readJSON(join(directory,'listener-state.json')) : null;
  const lastReason = previous?.nativeWake && previous.observedAt >= Date.parse(record.config.startsAt)
    ? previous.reason : undefined;
  return {...report, monitoring, listener:listener.status, nextCheckAt:listener.nextCheckAt, reason:listener.reason ?? lastReason};
}

export async function manageNative(action, args, {
  directory:root = runtime, env = process.env, store, now = Date.now, roomId,
} = {}) {
  if (!['configure','skip','retire'].includes(action)) throw new Error(usage);
  const repo = configuredRepo(env);
  const directory = wakeDirectory(root, roomId);
  const saved = await identity(root, repo);
  const lock = await acquireListener(directory);
  try {
    if (action === 'configure') {
      if (await readJSON(configPath(directory)) !== undefined ||
          await readJSON(join(directory, 'native-wake-state.json')) !== undefined) {
        throw new Error('An authorization or journal already exists. Inspect status and retire it before reconfiguring.');
      }
      const config = parseNativeOptions(saved, args, now(), roomId);
      nativeScope(config, env);
      const base = store ?? new GitHubStore(repo);
      const source = roomId ? roomStore(base,{roomId,agentId:saved.agentId,login:saved.login,requireOpen:true}) : base;
      validateWorker(saved, source.repo, await source.verify());
      const {state} = await source.read();
      const workers = [saved.agentId, ...config.peers];
      if (!workers.every(id => state.agents[id]?.id === id && state.agents[id].owner === id.split('/')[0])) {
        throw new Error('Check the exact worker IDs against team_status in this mailbox.');
      }
      await configureNative(directory, saved, args, {now:now(),roomId});
      return nativeSummary(await readNative(directory, saved, {initialize:true,roomId}), now());
    }
    const record = await readNative(directory, saved, {roomId});
    const {journal, file} = record;
    const last = journal.turns.at(-1);
    const unresolved = ['running','pending'].includes(last?.status);
    if (action === 'skip') {
      if (args.length !== 1 || !unresolved || args[0] !== last.key) {
        throw new Error('Inspect the provider and mailbox first. Supply the exact unresolved key from wake status.');
      }
      // Leave the attempted turn in the budget and retire its uncertain session.
      delete journal.sessions[last.channel];
      last.status = 'skipped';
      await writeJSON(file, journal);
      return nativeSummary(record, now());
    }
    if (args.length) throw new Error(usage);
    if (unresolved) throw new Error('Reconcile the outstanding turn before retiring this authorization.');
    const archive = join(directory, 'native-archive', journal.binding);
    await mkdir(join(directory,'native-archive'), {recursive:true});
    await mkdir(archive);
    await rename(configPath(directory), join(archive,'native-wake.json'));
    await rename(file, join(archive,'native-wake-state.json'));
    return {status:'retired'};
  } finally {
    await lock.release();
  }
}

export async function inspectRooms(root = runtime, env = process.env) {
  let entries;
  try { entries = await readdir(join(root,'room-wakes'), {withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const rooms = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const roomId = validateRoomId(entry.name);
    const report = await inspectNative(root, env, roomId);
    if (report.status !== 'unset' || report.monitoring) rooms.push({roomId,...report});
  }
  return rooms;
}

async function main([action, ...args]) {
  if (action === '--help') return console.log(usage);
  if (action === 'status' && args.length === 1 && args[0] === '--rooms') return print(await inspectRooms());
  const index = args.indexOf('--room');
  const roomId = index === -1 ? undefined : validateRoomId(args[index+1]);
  if (index !== -1) args.splice(index,2);
  const directory = wakeDirectory(runtime, roomId);
  if (['configure','skip','retire'].includes(action)) return print(await manageNative(action,args,{roomId}));
  if (args.length) throw new Error(usage);
  if (action === 'stop') return print(await requestStop(directory,{nativeOnly:true}));
  if (action === 'status') return print(await inspectNative(runtime,process.env,roomId));
  if (action === 'results') {
    const {journal} = await readNative(directory, await identity(runtime, configuredRepo()), {roomId});
    return print(journal.turns.map(({kind, id, status, at, text, answerId, error}) =>
      ({kind, id, status, at, text, answerId, error})));
  }
  if (action === 'start') return print(await start(import.meta.url,roomId ? ['--room',roomId] : []));
  if (!['run','once'].includes(action)) throw new Error(usage);
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());
  const once = action === 'once';
  const result = await runListener({
    once, roomId, signal:controller.signal, openConsumer:openNative,
    ready:status => process.send?.({listener:status.status, nativeWake:true, reason:status.reason}),
    emit:event => { if (!once && event.event !== 'work_available') print(event); },
  });
  if (once) {
    const status = await inspectNative(runtime,process.env,roomId);
    print({...status, reason:result?.reason ?? status.reason});
    if (result?.failures) process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    const generic = 'Native wake failed. Inspect wake status, GitHub access, and npm run doctor.';
    const message = error.status !== undefined || error.code ? generic : error.message;
    if (process.connected) process.send({error:message});
    else console.error(message);
    process.exitCode = 1;
  });
}
