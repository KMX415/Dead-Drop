import { readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateRepo, validateWorker } from './config.mjs';
import { workerKey } from './listener-core.mjs';
import { listenerStatus, readJSON } from './listener-state.mjs';
import { nativeScope, nativeSummary, readNative } from './native-wake.mjs';
import { wakeDirectory } from './native-config.mjs';
import { providerAvailability } from './native-provider.mjs';
import { assertToolAllowed, normalizeAllowedTools } from './tool-access.mjs';
import { inspectExecutionAlerts } from './execution-alerts.mjs';

const runtime = new URL('./runtime/', import.meta.url);
const providers = ['codex', 'claude', 'cursor', 'hermes'];
const usage = 'Usage: node host-status.mjs [--json]';

// A receipt is a historical observation. Offline we cannot compare the current
// project, prompt and host registration or tell whether a schedule is running.
async function scheduleObservation(root, saved, now) {
  try {
    const record = await readJSON(join(root, 'activation.json'));
    if (record === undefined) return {status:'missing'};
    const {scope, observedAt, scheduleId, evidence} = record;
    if (record.version !== 1 || record.selfReported !== true ||
        ![...providers,'cli'].includes(scope?.client) || typeof observedAt !== 'string' ||
        !(Date.parse(observedAt) <= now) || ![scheduleId,evidence].every(s => typeof s === 'string' && s.trim()) ||
        ![record.promptHash,record.toolsHash,record.toolkitHash].every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))) {
      return {status:'invalid'};
    }
    if (!saved || scope.repo !== saved.repo || scope.login !== saved.login ||
        scope.agentId !== saved.agentId || scope.relayRoot !== dirname(root)) return {status:'different_scope'};
    return {status:'self_reported', client:scope.client, observedAt:new Date(observedAt).toISOString()};
  } catch { return {status:'invalid'}; }
}

// Only emit bounded status fields. Raw errors, provider output, identities,
// session IDs, paths, peer lists and local receipt evidence all stay private.
async function inspectChannel({root,saved,env,now,availability}, roomId) {
  const result = {mode:'paused'};
  const stop = condition => ({...result, condition});
  try {
    const dir = wakeDirectory(root, roomId);
    if (roomId) result.roomId = roomId;
    const listener = await listenerStatus(dir, {includeBindings:true});
    result.listener = listener.status;
    if (listener.executionWake) {
      if (!saved || env.DEAD_DROP_TOOLS!==undefined || listener.binding!==workerKey(saved)) return stop('different_scope');
      const {executionMonitoring}=await import('./execution-listener.mjs');
      const monitor=await executionMonitoring(root,now,dir);
      if (!monitor?.monitoring) return stop(monitor?.listener??'different_scope');
      return {...result, mode:'execution', condition:'execution_listener'};
    }
    const input = await readJSON(join(dir,'native-wake.json'));
    if (input === undefined && await readJSON(join(dir,'native-wake-state.json')) !== undefined) {
      return stop('invalid_state');
    }
    if (!saved) return stop('setup_required');
    const record = input === undefined ? null : await readNative(dir, saved, {roomId});
    const signalOnly = listener.status === 'running' && !listener.nativeWake;
    if (record) {
      const {config, journal} = record;
      const {status, provider, used, maxTurns, expiresAt, reply} = nativeSummary(record, now);
      const start = Date.parse(config.startsAt), end = Date.parse(expiresAt);
      const valid = journal.turns.every(t => t.at >= start && t.at <= now && t.at < end &&
        (t.status !== 'sent' || reply && t.kind === 'question' && typeof t.answerId === 'string' && t.answerId.trim()) &&
        (!['note','held'].includes(t.status) || typeof t.text === 'string' && t.text.trim()));
      if (!valid) return stop('invalid_state');
      const last = journal.turns.at(-1);
      const completed = journal.turns.filter(t => ['sent','note','held'].includes(t.status));
      Object.assign(result, {provider, reply, expiresAt, used, maxTurns, remaining:maxTurns-used,
        last:last?.status ?? null, completed:completed.length, delivered:completed.filter(t => t.status === 'sent').length});
      if (last?.status === 'pending') return stop('pending_delivery');
      if (last?.status === 'running') {
        const live = status === 'in_flight' && listener.status === 'running' && listener.nativeWake &&
          listener.binding === workerKey(saved) && listener.nativeBinding === journal.binding;
        return stop(live ? 'in_flight' : 'reconcile_attempt');
      }
      if (status !== 'configured' && !signalOnly) return stop(status);
      result.availability = await availability(provider, config, env);
      if (result.availability !== 'available' && !signalOnly) return stop(result.availability);
    }
    let restricted;
    try {
      const tools = normalizeAllowedTools(env.DEAD_DROP_TOOLS);
      assertToolAllowed('check_inbox', tools);
      if (roomId) assertToolAllowed('list_rooms', tools);
      restricted = record && !signalOnly ? nativeScope(record.config, env) : tools !== null;
    } catch { return stop('restricted'); }
    if (listener.status === 'stopped') {
      const previous = record && await readJSON(join(dir,'listener-state.json'));
      if (previous?.nativeWake && previous.binding === workerKey(saved) &&
          previous.nativeBinding === record.journal.binding && previous.reason) return stop('needs_attention');
      return {...result, mode:'manual', condition:'stopped'};
    }
    if (listener.status !== 'running') return stop(listener.status);
    if (listener.binding !== workerKey(saved) || listener.messagesOnly !== restricted ||
        (listener.nativeWake && (!record || listener.nativeBinding !== record.journal.binding))) {
      return stop('different_scope');
    }
    if (listener.failures !== 0 || !Number.isSafeInteger(listener.observedAt) || listener.observedAt > now ||
        !Number.isSafeInteger(listener.nextCheckAt) || listener.nextCheckAt < listener.observedAt ||
        listener.nextCheckAt + 60000 < now) return stop('stale');
    if (listener.reason) return stop('needs_attention');
    return {...result, mode:listener.nativeWake ? 'native' : 'signal_only', condition:'monitoring'};
  } catch { return stop('invalid_state'); }
}

// The exact acknowledgement ID belongs only in the dedicated alerts command.
// Keep this projection explicit so future alert fields stay out of general reports.
function alertOverview({desktop,status,event}) {
  const result = {desktop,status};
  if (event) {
    const {kind,remainingTurns,expiresAt,delivery} = event;
    result.event = {kind,remainingTurns,expiresAt,delivery,next:'node execute.mjs decision'};
  }
  return result;
}

export function formatExecutionAlerts(alerts) {
  if (!alerts) return [];
  const {desktop,status,event} = alerts;
  if (status === 'unavailable') return ['Builder alerts unavailable | check node execute.mjs alerts'];
  const preference = desktop ? 'on' : 'off | enable with node execute.mjs alerts --desktop on';
  if (!event) return ['Desktop alerts   '+preference];
  const delivery = {
    pending:status==='pending' && 'desktop request pending', accepted:'desktop request accepted',
    failed:'desktop request failed', uncertain:'desktop delivery unconfirmed',
  }[event.delivery];
  const need = event.kind === 'receipt' ? 'Check the submission receipt' : 'Builder needs your answer';
  return [
    [need, event.remainingTurns+' '+(event.remainingTurns===1?'turn':'turns')+' left', 'expires '+event.expiresAt].join(' | '),
    '  Inspect privately with node execute.mjs decision',
    ...(process.platform==='win32'?['  Reopen the Dead Drop window with node execute.mjs alerts --open']:[]),
    ['  Alert '+status,delivery,!desktop && status==='pending' && 'desktop alerts '+preference].filter(Boolean).join(' | '),
  ];
}

export async function inspectHosts(dir = runtime, env = process.env, now = Date.now(), availability = providerAvailability) {
  const root = resolve(dir instanceof URL ? fileURLToPath(dir) : dir);
  let saved;
  try {
    const repo = env.AGENT_MAILBOX_REPO || (await readJSON(join(root,'config.json')))?.repo;
    validateRepo(repo);
    const worker = await readJSON(join(root,'mailbox-worker.json'));
    validateWorker(worker, repo, worker?.login);
    saved = worker;
  } catch { /* An unbound worker cannot be monitored. */ }
  const capabilities = await Promise.all(providers.map(async provider => ({
    provider, native:provider === 'hermes' ? 'gateway' : 'cli',
    availability:await availability(provider, undefined, env),
  })));
  capabilities.push({provider:'generic', native:null, availability:'manual'});
  const context = {root,saved,env,now,availability};
  const inbox = await inspectChannel(context);
  const rooms = [];
  try {
    const entries = await readdir(join(root,'room-wakes'), {withFileTypes:true});
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const room = await inspectChannel(context,entry.name);
      if (room.provider || room.condition !== 'stopped') rooms.push(room);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') rooms.push({mode:'paused', condition:'invalid_state'});
  }
  const alerts = saved ? alertOverview(await inspectExecutionAlerts(root,env,now)) : undefined;
  return {providers:capabilities, inbox, rooms, alerts, schedule:await scheduleObservation(root, saved, now)};
}

export function formatHosts({providers, inbox, rooms, schedule, alerts}) {
  const label = value => value?.replaceAll('_',' ');
  const requirement = p => {
    if (p.native === 'gateway') return p.availability === 'available' ? 'key present' : 'key missing or invalid';
    if (p.native === 'cli') return p.availability === 'available' ? 'executable found' : 'executable unavailable';
    return 'manual';
  };
  const channel = (name, c) => [
    name, c.provider, label(c.mode), label(c.condition), c.provider && (c.reply ? 'reply option on' : 'local advice only'),
    c.provider && (c.remaining + '/' + c.maxTurns + ' turns left'),
    c.provider && (c.completed + ' completed, ' + c.delivered + ' answers sent'),
    c.expiresAt && ('expires ' + c.expiresAt),
  ].filter(Boolean).join(' | ');
  return [
    'Host capabilities on this machine (offline)',
    ...providers.map(p => '  ' + p.provider + ' | ' + (p.native ?? 'CLI/MCP') + ' | ' + requirement(p)),
    'Local checks cover executables or gateway configuration only. Sign-in, connectivity and future replies remain unverified.',
    channel('Inbox',inbox),
    ...rooms.map(c => channel('Room ' + (c.roomId ?? 'unknown'),c)),
    ...formatExecutionAlerts(alerts),
    ['Schedule receipt',label(schedule.status),schedule.client,schedule.observedAt].filter(Boolean).join(' | '),
    'Verify any schedule in its host. There is no automatic switch to another provider or schedule.',
    'For an execution listener, inspect node execute.mjs status before resuming work.',
    'For a paused native listener, inspect node wake.mjs status and node wake.mjs check with the same --room if applicable.',
    'For manual pickup, stop the matching listener and reconcile pending deliveries or interrupted attempts first.',
  ].join('\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(a => !['--help','--json'].includes(a))) {
    console.error(usage);
    process.exitCode = 1;
  } else if (args.includes('--help')) console.log(usage);
  else {
    try {
      const report = await inspectHosts();
      console.log(args.includes('--json') ? JSON.stringify(report,null,2) : formatHosts(report));
    } catch { console.error('Host inspection failed. Check the local setup.'); process.exitCode = 1; }
  }
}
