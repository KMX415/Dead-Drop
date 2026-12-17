import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { configuredRepo, validateRepo, validateWorker } from './config.mjs';
import { relativePath, taskKinds } from './coordination.mjs';
import { GitHubStore } from './github.mjs';

const runtimePath = fileURLToPath(new URL('./runtime/', import.meta.url));
const messageKinds = ['question', 'handoff', 'review_request'];
const eventKinds = ['accept_task', 'review_submission', 'revise_submission', 'verify_handoff'];
const usage = [
  'Usage: node contacts.mjs list | revoke --peer ID',
  '  node contacts.mjs approve --peer ID --alias NAME --kind KIND [--path PATH] --delegate true|false --wake true|false --expires-at UTC [--replace REVISION]',
  '  node contacts.mjs approve --input FILE [--replace REVISION]',
  'Repeat --kind and --path for additional values. Both permissions must be explicit.',
].join('\n');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function exact(value, keys, label) {
  assert(value && typeof value === 'object' && !Array.isArray(value) &&
    keys.every(key => Object.hasOwn(value, key)) && Object.keys(value).length === keys.length,
  'Invalid ' + label + ' fields. Expected ' + keys.join(', '));
}

function checkDirectory(directory) {
  const info = lstatSync(resolve(directory), {throwIfNoEntry: false});
  assert(!info || info.isDirectory(), 'Runtime must be a local directory, not a link');
}

// A broken link is invalid configuration, never the legacy no-directory case.
function readLocal(path, name, optional = false) {
  const info = lstatSync(path, {throwIfNoEntry: false});
  if (!info && optional) return undefined;
  assert(info?.isFile(), 'Missing or unsafe ' + name + '. Use a regular local file.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const file = fstatSync(fd);
    assert(file.isFile() && info.dev === file.dev && info.ino === file.ino, name + ' changed during read');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function parse(raw, label) {
  try { return JSON.parse(raw); }
  catch { throw new Error('Invalid JSON in ' + label); }
}

function savedWorker(directory, repo, login) {
  validateRepo(repo);
  const worker = parse(readLocal(join(directory, 'mailbox-worker.json'), 'mailbox-worker.json'), 'saved worker');
  validateWorker(worker, repo, login ?? worker?.login);
  return worker;
}

function timestamp(ms) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000;
}

function validateContact(entry, worker) {
  const keys = ['peerId', 'alias', 'kinds', 'paths', 'expiresAt', 'delegate', 'wake'];
  if (entry?.revokedAt !== undefined) {
    assert(timestamp(entry.revokedAt), 'Invalid revocation timestamp');
    keys.push('revokedAt');
  }
  exact(entry, keys, 'contact');
  const {peerId, alias, kinds, paths, expiresAt, delegate, wake} = entry;
  assert(typeof peerId === 'string' && /^[\w-]+\//.test(peerId) &&
    peerId.toLowerCase() !== worker.agentId.toLowerCase(), 'Expected a different peer worker ID');
  const login = peerId.split('/')[0];
  validateWorker({agentId: peerId, login, repo: worker.repo}, worker.repo, login);
  assert(typeof alias === 'string' && alias === alias.trim() &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._'-]{0,79}$/u.test(alias), 'Invalid contact alias');
  assert(timestamp(expiresAt), 'Invalid contact expiry');
  assert(typeof delegate === 'boolean' && typeof wake === 'boolean', 'Set delegate and wake to true or false');
  const native = [...messageKinds, ...eventKinds];
  assert(Array.isArray(kinds) && kinds.length && new Set(kinds).size === kinds.length &&
    kinds.every(kind => taskKinds.includes(kind) || native.includes(kind)), 'Invalid or duplicate contact kinds');
  assert(!delegate || kinds.some(kind => taskKinds.includes(kind)), 'Delegation requires a task kind');
  assert(!wake || kinds.some(kind => native.includes(kind)), 'Waking requires a native event or request kind');
  assert(Array.isArray(paths) && paths.length <= 30 && new Set(paths).size === paths.length &&
    paths.every(path => relativePath(path) === path), 'Invalid or duplicate contact paths');
  assert(paths.length || !(delegate || kinds.some(kind => eventKinds.includes(kind))),
    'Delegation and task events require repository-relative paths');
}

function validateDirectory(doc, worker) {
  exact(doc, ['version', 'repo', 'login', 'agentId', 'revision', 'contacts'], 'contact directory');
  assert(doc.version === 1 && doc.repo === worker.repo && doc.login === worker.login &&
    doc.agentId === worker.agentId, 'Contact directory version, mailbox or worker does not match');
  assert(Number.isSafeInteger(doc.revision) && doc.revision >= 1 && Array.isArray(doc.contacts) &&
    doc.contacts.length > 0 && doc.contacts.length <= doc.revision, 'Invalid contact directory or revision');
  const ids = new Set(), aliases = new Set();
  for (const entry of doc.contacts) {
    validateContact(entry, worker);
    const alias = entry.alias.normalize().toLowerCase(), id = entry.peerId.toLowerCase();
    assert(!ids.has(id) && !aliases.has(alias), 'Duplicate contact alias or worker ID');
    ids.add(id);
    aliases.add(alias);
  }
  return {revision: doc.revision, contacts: doc.contacts};
}

// Re-read for each decision so revocation applies to already-running hosts.
export function contactReader(repo, login, directory = runtimePath) {
  return agentId => {
    checkDirectory(directory);
    const raw = readLocal(join(directory, 'contacts.json'), 'contacts.json', true);
    if (raw === undefined) {
      // Losing a configured file must not silently restore legacy routing or
      // allow a fresh listener to bypass the operator's last revocation.
      assert(!lstatSync(join(directory,'contacts.required'),{throwIfNoEntry:false}),
        'Missing contact directory. Restore runtime/contacts.json before continuing.');
      return null;
    }
    assert(typeof login === 'string' && login, 'Contact directory requires an authenticated login');
    const worker = savedWorker(directory, repo, login);
    assert(worker.agentId === agentId, 'Contact directory requires the saved worker');
    return validateDirectory(parse(raw, 'contacts.json'), worker);
  };
}

function approval(input, worker) {
  exact(input, ['peer_id', 'alias', 'kinds', 'paths', 'expires_at', 'delegate', 'wake'], 'approval');
  const {peer_id: peerId, alias, kinds, paths, expires_at, delegate, wake} = input;
  assert(typeof expires_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(expires_at),
    'Use a UTC expires_at such as 2030-01-01T00:00:00Z');
  const expiresAt = Date.parse(expires_at);
  assert(timestamp(expiresAt) && new Date(expiresAt).toISOString().slice(0, 19) === expires_at.slice(0, 19),
    'Invalid expires_at date');
  assert(Array.isArray(paths), 'Expected an array of contact paths');
  const entry = {peerId, alias, kinds, paths: paths.map(relativePath), expiresAt, delegate, wake};
  validateContact(entry, worker);
  return entry;
}

async function verifyPeers(store, worker, peerId) {
  assert(store.repo === worker.repo, 'Wrong mailbox for contact approval');
  validateWorker(worker, store.repo, await store.verify());
  const {state} = await store.read();
  for (const id of [worker.agentId, peerId]) {
    const agent = state.agents?.[id];
    assert(agent?.id === id && agent.owner === id.split('/')[0],
      'Both workers must be registered in the current private mailbox');
  }
}

function replaceFile(path, doc) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(doc, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

function argumentsFor([action, ...args]) {
  const single = {type:'string'}, repeated = {type:'string',multiple:true};
  const options = {input:single, replace:single, peer:single, alias:single, kind:repeated,
    path:repeated, delegate:single, wake:single, 'expires-at':single};
  const {values, tokens} = parseArgs({args, options, tokens: true});
  const count = Object.values(values).reduce((n,v) => n + (Array.isArray(v) ? v.length : 1), 0);
  assert(tokens.length === count, usage);
  if (action === 'list' && !count) return {action};
  if (action === 'revoke' && values.peer && count === 1) return {action,peer:values.peer};
  assert(action === 'approve', usage);
  const {input, replace, peer, alias, kind, path, delegate, wake} = values;
  if (input !== undefined) {
    assert(input && count === (replace === undefined ? 1 : 2), usage);
    return {action,input,replace};
  }
  assert(peer && alias && kind && values['expires-at'], usage);
  assert(['true','false'].includes(delegate) && ['true','false'].includes(wake),
    'Set both --delegate and --wake explicitly to true or false');
  return {action,replace,grant:{peer_id:peer,alias,kinds:kind,paths:path ?? [],expires_at:values['expires-at'],
    delegate:delegate === 'true',wake:wake === 'true'}};
}

export async function manageContacts(argv, {
  directory = runtimePath, env = process.env, store, now = Date.now,
} = {}) {
  assert(env.DEAD_DROP_TOOLS === undefined, 'Contact management is unavailable in restricted tool sessions');
  const {action, input, grant, replace, peer} = argumentsFor(argv);
  checkDirectory(directory);
  const mailbox = () => configuredRepo(env, () => readLocal(join(directory, 'config.json'), 'config.json'));
  const worker = savedWorker(directory, mailbox());
  const {repo, login, agentId} = worker;
  const reader = contactReader(repo, login, directory);
  const current = () => reader(agentId) ?? {revision: 0, contacts: []};
  const before = current();
  if (action === 'list') return before;

  const entry = action === 'approve'
    ? approval(grant ?? parse(readLocal(input, 'approval input'), 'approval input'), worker) : null;
  const index = before.contacts.findIndex(c => c.peerId === (entry?.peerId ?? peer));
  const previous = before.contacts[index];
  if (entry) {
    assert(previous ? replace === String(before.revision) : replace === undefined,
      'Use list, then --replace REVISION only for an existing contact, including a revoked one');
    assert(entry.expiresAt > now(), 'expires_at must be in the future');
    // Never block an offline revocation while waiting for GitHub.
    await verifyPeers(store ?? new GitHubStore(repo), worker, entry.peerId);
  } else {
    assert(previous, 'Unknown contact. Use list to check the exact worker ID.');
    if (previous.revokedAt !== undefined) return before;
  }

  checkDirectory(directory);
  const path = join(directory, 'contacts.json'), lock = path + '.lock';
  const fd = openSync(lock, 'wx', 0o600);
  try {
    checkDirectory(directory);
    assert(mailbox() === repo && savedWorker(directory, repo, login).agentId === agentId &&
      current().revision === before.revision, 'Worker or contact revision changed. Use list and review again.');
    if (entry) {
      assert(entry.expiresAt > now(), 'Approval expired while checking the mailbox');
      if (previous) before.contacts[index] = entry;
      else before.contacts.push(entry);
    } else {
      previous.revokedAt = now();
    }
    const doc = {version: 1, repo, login, agentId, revision: before.revision + 1, contacts: before.contacts};
    const result = validateDirectory(doc, worker);
    replaceFile(path, doc);
    const marker = join(directory,'contacts.required');
    if (!lstatSync(marker,{throwIfNoEntry:false})) replaceFile(marker,{version:1});
    return result;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else manageContacts(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
