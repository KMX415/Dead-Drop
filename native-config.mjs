import { randomUUID } from 'node:crypto';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { validateRepo, validateWorker } from './config.mjs';
import { validateRoomId } from './rooms.mjs';
import { gatewayFingerprint } from './hermes-gateway.mjs';
import { namedPreset, presets } from './operator-presets.mjs';
import { modelPath } from './execution-model.mjs';

export function wakeDirectory(root, roomId) {
  return roomId === undefined ? root : join(root, 'room-wakes', validateRoomId(roomId));
}

export const nativeDefaults = Object.freeze({
  kinds: Object.freeze(['question']), maxTurns: presets.balanced.maxTurns, timeoutSeconds: 120, reply: false,
});
const fields = new Set(['version', 'repo', 'agentId', 'provider', 'peers', 'startsAt', 'expiresAt', 'acknowledgeCursorAccess',
  'hermesPort', 'hermesKeyHash', 'acknowledgeHermesAccess', 'roomId','historyPairs','consultation','evidence',...Object.keys(nativeDefaults)]);
const allowedKinds = new Set(['question', 'handoff', 'review_request', 'accept_task',
  'review_submission', 'revise_submission', 'verify_handoff']);

function wholeNumber(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(field + ' must be a whole number from ' + min + ' to ' + max);
  }
  return value;
}

function utcTime(value, field) {
  const pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
  if (typeof value === 'string' && pattern.test(value) && Number.isFinite(Date.parse(value))) {
    const canonical = new Date(value).toISOString();
    // Date.parse normalizes such inputs as February 30 and 24:00 into the following day.
    if (canonical.slice(0, 19) === value.slice(0, 19)) return canonical;
  }
  throw new Error(field + ' must be a valid UTC ISO timestamp ending in Z');
}

function validatePeers(peers, saved) {
  if (!Array.isArray(peers) || peers.length < 1 || peers.length > 20) {
    throw new Error('Specify 1 to 20 exact peer worker IDs');
  }
  const seen = new Set([saved.agentId.toLowerCase()]);
  for (const id of peers) {
    const login = typeof id === 'string' && id.split('/')[0];
    if (!login || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(login) || id.length > 150) {
      throw new Error('Each peer must be an exact worker ID');
    }
    try {
      validateWorker({ repo: saved.repo, login, agentId: id }, saved.repo, login);
    } catch {
      throw new Error('Each peer must be an exact worker ID');
    }
    const normalized = id.toLowerCase();
    if (seen.has(normalized)) throw new Error('Choose distinct peer worker IDs other than this worker');
    seen.add(normalized);
  }
}

export function validateNativeConfig(input, saved, roomId, draft = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.version !== 1 ||
      Object.keys(input).some(key => !fields.has(key))) {
    throw new Error('Invalid version or unknown fields in runtime/native-wake.json');
  }
  const { repo, agentId, provider, peers, kinds, reply, maxTurns, timeoutSeconds } = { ...nativeDefaults, ...input };
  validateRepo(repo);
  validateWorker(saved, repo, saved?.login);
  if (roomId !== input.roomId) throw new Error('Native wake authorization belongs to a different room');
  const room = {};
  if (roomId !== undefined) {
    room.roomId = validateRoomId(roomId);
    room.historyPairs = wholeNumber(input.historyPairs ?? 0, 'historyPairs', 0, 5);
  } else if (input.historyPairs !== undefined) {
    throw new Error('--history-pairs requires an explicit --room');
  }
  if (agentId !== saved.agentId) throw new Error('Native wake configuration belongs to another worker');
  if (!['codex', 'claude', 'cursor', 'hermes'].includes(provider)) throw new Error('Choose provider codex, claude, cursor or hermes');
  const gateway = {};
  if (provider === 'hermes') {
    if (input.acknowledgeHermesAccess !== true) {
      throw new Error('Use a dedicated local Hermes profile without tools, MCP, plugins or shared memory. Confirm with --acknowledge-hermes-access.');
    }
    if (typeof input.hermesKeyHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.hermesKeyHash)) {
      throw new Error('Missing Hermes gateway key binding. Set DEAD_DROP_HERMES_KEY in this process before configuration.');
    }
    gateway.hermesPort = wholeNumber(input.hermesPort, 'hermesPort', 1024, 65535);
    gateway.acknowledgeHermesAccess = true;
    gateway.hermesKeyHash = input.hermesKeyHash;
  } else if ([input.hermesPort,input.hermesKeyHash,input.acknowledgeHermesAccess].some(v => v !== undefined)) {
    throw new Error('Gateway options apply only to Hermes');
  }
  if (provider === 'cursor' && input.acknowledgeCursorAccess !== true) {
    throw new Error('Cursor can access local files and profile tools including MCP. Use a dedicated isolated profile. Only proceed with --acknowledge-cursor-access if you authorize this access.');
  }
  if (provider !== 'cursor' && input.acknowledgeCursorAccess !== undefined) {
    throw new Error('--acknowledge-cursor-access applies only to Cursor');
  }
  validatePeers(peers, saved);
  if (!Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length ||
      !kinds.every(kind => allowedKinds.has(kind))) {
    throw new Error('Specify distinct native wake kinds from ' + [...allowedKinds].join(', '));
  }
  if (typeof reply !== 'boolean') throw new Error('reply must be a boolean');
  wholeNumber(maxTurns, 'maxTurns', 1, 1000);
  wholeNumber(timeoutSeconds, 'timeoutSeconds', 15, 600);
  const startsAt = utcTime(input.startsAt, 'startsAt');
  const expiresAt = utcTime(input.expiresAt, 'expiresAt');
  if (expiresAt <= startsAt) throw new Error('expiresAt must be later than startsAt');
  const {consultation} = input;
  const {evidence} = input;
  if (evidence !== undefined) {
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
        Object.keys(evidence).sort().join(',') !== (draft ? 'base,path,project,shareSource,taskId' :
          'base,path,project,shareSource,sourceHash,taskHash,taskId') ||
        (!draft && ![evidence.taskHash,evidence.sourceHash].every(s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s))) ||
        evidence.shareSource !== true || typeof evidence.project !== 'string' ||
        !isAbsolute(evidence.project) || resolve(evidence.project) !== evidence.project ||
        typeof evidence.base !== 'string' || !/^[a-f0-9]{40}$/.test(evidence.base) ||
        typeof evidence.taskId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(evidence.taskId)) {
      throw new Error('Supply --evidence-project (absolute), --evidence-base (full commit SHA), --evidence-source, --evidence-task and --share-source together.');
    }
    modelPath(evidence.path);
    if (roomId !== undefined || consultation !== undefined || !['codex','claude'].includes(provider) ||
        peers.length !== 1 || kinds.length !== 1 || kinds[0] !== 'question' || !reply || maxTurns !== 1) {
      throw new Error('Evidence requires Codex or Claude Code, one reviewer, --max-turns 1 --reply, and only questions in the original mailbox.');
    }
  }
  if (consultation !== undefined) {
    if (!consultation || typeof consultation !== 'object' || Object.keys(consultation).length !== 2 ||
        !Number.isSafeInteger(consultation.afterSequence) || consultation.afterSequence < 1 ||
        typeof consultation.requiresContacts !== 'boolean' || roomId !== undefined ||
        peers.length !== 1 || kinds.length !== 1 || kinds[0] !== 'question' ||
        maxTurns !== 1 || Date.parse(expiresAt) - Date.parse(startsAt) > 3600000) {
      throw new Error('Invalid one-question consultation scope');
    }
  }
  return { version: 1, repo, agentId, provider, peers: [...peers], kinds: [...kinds],
    startsAt, expiresAt, maxTurns, timeoutSeconds, reply, ...room, ...gateway,
    ...(consultation && {consultation}),
    ...(evidence && {evidence}),
    ...(provider === 'cursor' && {acknowledgeCursorAccess: true}) };
}

export function parseNativeOptions(saved, argv, now = Date.now(), roomId, env = process.env) {
  const { values, tokens } = parseArgs({
    args: argv, tokens: true,
    options: {
      provider: { type: 'string' }, peer: { type: 'string', multiple: true },
      hours: { type: 'string' }, 'max-turns': { type: 'string' }, preset: {type:'string'},
      'acknowledge-cursor-access': { type: 'boolean' },
      'acknowledge-hermes-access': { type: 'boolean' }, 'hermes-port': { type:'string' },
      'history-pairs': { type: 'string' },
      'evidence-project': { type:'string' }, 'evidence-base': { type:'string' },
      'evidence-task': { type:'string' }, 'evidence-source': { type:'string' }, 'share-source': { type:'boolean' },
      'timeout-seconds': { type: 'string' }, kinds: { type: 'string' }, reply: { type: 'boolean' },
    },
  });
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') throw new Error('Unexpected native wake argument');
    if (token.name !== 'peer' && seen.has(token.name)) throw new Error('Duplicate --' + token.name);
    seen.add(token.name);
  }
  if (!values.provider || !values.peer || !values.hours) throw new Error('Specify --provider, --peer and --hours');
  const number = (name, min, max, fallback) => {
    if (values[name] === undefined) return fallback;
    const parsed = /^\d+$/.test(values[name]) ? Number(values[name]) : NaN;
    return wholeNumber(parsed, '--' + name, min, max);
  };
  const hours = number('hours', 1, 720);
  const evidence = Object.keys(values).some(key => key.startsWith('evidence-') || key === 'share-source') ? {
    project:values['evidence-project'], base:values['evidence-base'], taskId:values['evidence-task'],
    path:values['evidence-source'], shareSource:values['share-source'],
  } : undefined;
  const preset = values.preset === undefined ? undefined : namedPreset(values.preset);
  if (preset && seen.has('max-turns')) throw new Error('Choose a named preset or a custom --max-turns limit.');
  if (values.preset === 'custom' && !seen.has('max-turns')) throw new Error('Custom wake budgets require --max-turns.');
  return validateNativeConfig({
    version: 1, repo: saved?.repo, agentId: saved?.agentId,
    provider: values.provider, peers: values.peer, kinds: values.kinds?.split(',') ?? nativeDefaults.kinds,
    startsAt: new Date(now).toISOString(), expiresAt: new Date(now + hours * 3600000).toISOString(),
    maxTurns: number('max-turns', 1, 1000, preset?.maxTurns ?? nativeDefaults.maxTurns),
    timeoutSeconds: number('timeout-seconds', 15, 600, nativeDefaults.timeoutSeconds),
    reply: values.reply ?? nativeDefaults.reply,
    acknowledgeCursorAccess: values['acknowledge-cursor-access'],
    acknowledgeHermesAccess: values['acknowledge-hermes-access'],
    hermesPort: number('hermes-port',1024,65535,values.provider === 'hermes' ? 8642 : undefined),
    hermesKeyHash: values.provider === 'hermes' ? gatewayFingerprint(env) : undefined,
    roomId, historyPairs:number('history-pairs',0,5,undefined), evidence,
  }, saved, roomId, true);
}

export async function configureNative(directory, saved, argv, { now = Date.now(), roomId, env, evidenceBinding } = {}) {
  const config = parseNativeOptions(saved, argv, now, roomId, env);
  if (config.evidence) {
    Object.assign(config.evidence, evidenceBinding);
    validateNativeConfig(config, saved, roomId);
  }
  await mkdir(directory, { recursive: true });
  const target = join(directory, 'native-wake.json');
  const temporary = target + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(config, null, 2) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    // A hard link publishes the complete file and fails if another operator won.
    await link(temporary, target);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('runtime/native-wake.json already exists. Review the existing authorization.');
    throw error;
  } finally {
    await unlink(temporary);
  }
  return config;
}
