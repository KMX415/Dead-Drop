import { mkdir, rename, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configuredRepo, validateWorker } from './config.mjs';
import { configureNative, parseNativeOptions, wakeDirectory } from './native-config.mjs';
import { roomStore, validateRoomId } from './rooms.mjs';
import { nativeScope, nativeSummary, openNative, readNative } from './native-wake.mjs';
import { identity, requestStop, runListener, start } from './listener.mjs';
import { workerKey } from './listener-core.mjs';
import { acquireListener, listenerStatus, readJSON, writeJSON } from './listener-state.mjs';
import { GitHubStore } from './github.mjs';
import { checkGateway } from './hermes-gateway.mjs';
import { providerAvailability } from './native-provider.mjs';
import { manageConsultation } from './consultation.mjs';
import { contactReader } from './contacts.mjs';
import { policyReader } from './coordination.mjs';
import { bindEvidence } from './native-evidence.mjs';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const usage = [
  'node wake.mjs plan --invite LOCATOR --provider codex|claude|cursor|hermes [--reply]',
  'node wake.mjs configure --invite LOCATOR --provider PROVIDER [--reply] --confirm CODE',
  '  One new question from a verified peer. Review the preview and repeat the same options within five minutes.',
  'node wake.mjs configure --provider codex|claude|cursor|hermes --peer WORKER_ID [--peer WORKER_ID] --hours N',
  '  [--kinds question,handoff,review_request,accept_task,review_submission,revise_submission,verify_handoff]',
  '  [--preset conservative|balanced|active | --max-turns 20] [--timeout-seconds 120] [--reply]',
  '  As a source expert, choose codex or claude, one reviewer, --max-turns 1 --reply and add',
  '  --evidence-project ABSOLUTE --evidence-base FULL_SHA --evidence-task TASK_ID --evidence-source FILE --share-source',
  '  The provider receives the approved file and question. The mailbox retains the cited lines or a refusal, path, commit and digest.',
  '  Presets set only the new turn limit. Conservative and balanced give 20 turns, active gives 100.',
  '  Add --room ROOM_ID to every command for a separate room. Configure with --history-pairs 1..5 to share earlier answered exchanges.',
  '  Cursor requires --acknowledge-cursor-access (local files and profile tools may be available).',
  '  Hermes requires --acknowledge-hermes-access and DEAD_DROP_HERMES_KEY for a dedicated tool-free local gateway [--hermes-port 8642].',
  'node host-status.mjs [--json]   Inspect local providers, active listeners and remaining limits.',
  'node wake.mjs check | status | run | once | start | stop | results | skip KEY | retire',
  'node wake.mjs status --rooms   Show all configured room listeners in this checkout.',
  'node wake.mjs start --independent [--room ROOM_ID]   Windows only. Keep running when the launching app exits.',
  'node wake.mjs start --recover [--room ROOM_ID]   Windows only. Resume after a crash or sign-in, up to three restarts.',
  'Configuration alone does not start a model. Only new questions by default. --reply authorizes linked question answers.',
  'See docs/NATIVE-WAKES.md for provider data sharing, limits, and recovery.',
].join('\n');
const print = data => console.log(JSON.stringify(data));
const configPath = dir => join(dir, 'native-wake.json');

export async function inspectNative(root = runtime, env = process.env, roomId) {
  const directory = wakeDirectory(root, roomId);
  const listener = await listenerStatus(directory,{includeBindings:true});
  if (!await readJSON(configPath(directory))) return {status:'unset', monitoring:false, listener:listener.status};
  const saved = await identity(root, configuredRepo(env));
  const record = await readNative(directory, saved, {roomId});
  const report = nativeSummary(record);
  const owner = listener.nativeWake === true && listener.binding === workerKey(saved) &&
    listener.nativeBinding === record.journal.binding;
  let scopeMatches = false;
  try { scopeMatches = listener.messagesOnly === nativeScope(record.config,env); }
  catch { /* The inspecting process cannot use the authorized tools. */ }
  const monitoring = owner && scopeMatches && listener.status === 'running' && !listener.reason &&
    listener.failures === 0 && Number.isSafeInteger(listener.observedAt) && listener.observedAt <= Date.now() &&
    Number.isSafeInteger(listener.nextCheckAt) && listener.nextCheckAt >= listener.observedAt &&
    ['configured','in_flight','pending_delivery'].includes(report.status);
  if (report.status === 'in_flight' && !owner) report.status = 'interrupted';
  const previous = listener.status === 'stopped' ? await readJSON(join(directory,'listener-state.json')) : null;
  const lastReason = previous?.nativeWake && previous.binding === workerKey(saved) &&
    previous.nativeBinding === record.journal.binding && previous.observedAt >= Date.parse(record.config.startsAt)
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
      const config = parseNativeOptions(saved, args, now(), roomId, env);
      nativeScope(config, env);
      const base = store ?? new GitHubStore(repo);
      const source = roomId ? roomStore(base,{roomId,agentId:saved.agentId,login:saved.login,requireOpen:true}) : base;
      validateWorker(saved, source.repo, await source.verify());
      const {state} = await source.read();
      const workers = [saved.agentId, ...config.peers];
      if (!workers.every(id => state.agents[id]?.id === id && state.agents[id].owner === id.split('/')[0])) {
        throw new Error('Check the exact worker IDs against team_status in this mailbox.');
      }
      const evidenceBinding = config.evidence && await bindEvidence(config,state,
        contactReader(repo,saved.login,root)(saved.agentId),
        await policyReader(repo,saved.login,join(root,'autonomy.json'))(), now());
      await configureNative(directory, saved, args, {now:now(),roomId,env,evidenceBinding});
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

export async function checkProvider(root = runtime, env = process.env, roomId) {
  const saved = await identity(root, configuredRepo(env));
  const record = await readNative(wakeDirectory(root,roomId),saved,{roomId});
  nativeScope(record.config,env);
  const {provider,status} = nativeSummary(record);
  const result = {provider, authorization:status, modelCalled:false};
  if (status !== 'configured') return {...result,check:'inactive'};
  if (provider === 'hermes') {
    try {
      await checkGateway(record.config,env);
      return {...result,check:'gateway_authenticated',enabledToolsets:0};
    } catch (error) {
      if (error.code?.startsWith('PROVIDER_')) throw new Error(error.message);
      throw new Error('Could not check the dedicated Hermes gateway.');
    }
  }
  return {...result,check:'executable',availability:await providerAvailability(provider,record.config,env)};
}

async function main([action, ...args]) {
  if (action === '--help') return console.log(usage);
  if (action === 'plan' || (action === 'configure' && args.some(arg => /^--(invite|confirm)(=|$)/.test(arg)))) {
    return print(await manageConsultation(action, args));
  }
  if (action === 'status' && args.length === 1 && args[0] === '--rooms') return print(await inspectRooms());
  const index = args.indexOf('--room');
  const roomId = index === -1 ? undefined : validateRoomId(args[index+1]);
  if (index !== -1) args.splice(index,2);
  const directory = wakeDirectory(runtime, roomId);
  if (action === 'start' && args.length === 1 && args[0] === '--recover') {
    const {startRecovery} = await import('./listener-recovery.mjs');
    return print(await startRecovery({native:true,roomId}));
  }
  if (['stop','retire'].includes(action) && !args.length) {
    const {cancelRecovery} = await import('./listener-recovery.mjs');
    await cancelRecovery(runtime,'wake',roomId);
  }
  if (['configure','skip','retire'].includes(action)) return print(await manageNative(action,args,{roomId}));
  if (action === 'start' && args.length === 1 && args[0] === '--independent') {
    const {startIndependent} = await import('./windows-listener.mjs');
    return print(await startIndependent({native:true,roomId}));
  }
  if (args.length) throw new Error(usage);
  if (action === 'stop') return print(await requestStop(directory,{nativeOnly:true}));
  if (action === 'check') {
    const result = await checkProvider(runtime,process.env,roomId);
    if (result.check === 'inactive' || result.availability === 'unavailable') process.exitCode = 1;
    return print(result);
  }
  if (action === 'status') {
    const {recoveryStatus} = await import('./listener-recovery.mjs');
    return print({...await inspectNative(runtime,process.env,roomId),...await recoveryStatus(runtime,'wake',roomId)});
  }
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
