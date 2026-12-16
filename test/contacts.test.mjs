import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { contactReader, manageContacts } from '../contacts.mjs';
import { taskKinds } from '../coordination.mjs';
import { nativeKinds } from '../native-selection.mjs';

const repo = 'example/private-box', login = 'dev';
const agentId = login + '/' + randomUUID(), peer = 'peer/' + randomUUID();
const worker = {repo, login, agentId};
const now = Date.parse('2030-01-01T00:00:00Z'), expires = now + 60_000;
const approval = {
  peer_id: peer, alias: 'Review partner', kinds: ['question'], paths: [],
  expires_at: new Date(expires).toISOString(), delegate: false, wake: true,
};
const row = {
  peerId: peer, alias: approval.alias, kinds: ['question'], paths: [],
  expiresAt: expires, delegate: false, wake: true,
};
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'dd-contacts-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const directory = join(root, 'runtime');
  mkdirSync(directory);
  const file = name => join(directory, name);
  const write = (name, value) => writeFileSync(file(name), JSON.stringify(value));
  write('config.json', {repo});
  write('mailbox-worker.json', worker);
  const agents = {};
  const register = id => { agents[id] = {id, owner: id.split('/')[0]}; };
  register(agentId);
  register(peer);
  const store = {repo, verify: async () => login, read: async () => ({state: {agents}})};
  const options = {directory, env: {}, store, now: () => now};
  const run = (args, overrides) => manageContacts(args, {...options, ...overrides});
  const approve = (fields = {}, revision) => {
    write('input.json', {...approval, ...fields});
    return run(['approve', '--input', file('input.json'), ...(revision === undefined ? [] : ['--replace', String(revision)])]);
  };
  return {
    root, directory, file, write, run, store, agents, register, approve,
    reader: contactReader(repo, login, directory),
    revoke: () => run(['revoke', '--peer', peer]),
    saved: () => JSON.parse(readFileSync(file('contacts.json'), 'utf8')),
  };
}

test('contacts opt in only on approval and revoke offline without restoring legacy access', async t => {
  const f = setup(t);
  assert.equal(f.reader(agentId), null);
  assert.deepEqual(await f.run(['list']), {revision: 0, contacts: []});
  await assert.rejects(f.revoke(), /Unknown contact/);
  assert.equal(existsSync(f.file('contacts.json')), false);
  assert.deepEqual(await f.approve(), {revision: 1, contacts: [row]});
  assert.deepEqual(f.reader(agentId), {revision: 1, contacts: [row]});
  const offline = () => { throw new Error('unexpected network call'); };
  f.store.verify = f.store.read = offline;
  const revoked = {revision: 2, contacts: [{...row, revokedAt: now}]};
  assert.deepEqual(await f.revoke(), revoked);
  assert.deepEqual(await f.revoke(), revoked);
  assert.deepEqual(f.reader(agentId), revoked);
  assert.deepEqual(await f.run(['list']), revoked);
  assert.deepEqual(readdirSync(f.directory).sort(), ['config.json', 'contacts.json', 'contacts.required', 'input.json', 'mailbox-worker.json']);
});

test('a new process after directory loss does not resume unrestricted routing or wakes', async t=>{
  const f=setup(t);
  await f.approve();
  await f.revoke();
  unlinkSync(f.file('contacts.json'));
  assert.throws(()=>contactReader(repo,login,f.directory)(agentId),/Missing contact directory/);
  await assert.rejects(f.run(['list']),/Missing contact directory/);
  await assert.rejects(f.approve(),/Missing contact directory/);
});

test('explicit replacement is revision-bound including revoked or expired grants', async t => {
  const f = setup(t);
  await assert.rejects(f.approve({}, 0), /--replace/);
  await f.approve();
  await assert.rejects(f.approve(), /--replace/);
  await f.revoke();
  await assert.rejects(f.approve({}, 1), /--replace/);
  await assert.rejects(f.approve(), /--replace/);
  assert.deepEqual(await f.approve({alias: 'New alias'}, 2), {revision: 3, contacts: [{...row, alias: 'New alias'}]});
  const expired = await f.run(['list'], {now: () => expires + 1});
  assert.equal(expired.contacts[0].expiresAt, expires);
  assert.equal((await f.run(['revoke', '--peer', peer], {now: () => expires + 1})).revision, 4);
});

test('another worker can share the login, aliases are unambiguous and task scopes normalize', async t => {
  const f = setup(t);
  await f.approve();
  const other = login + '/' + randomUUID();
  f.register(other);
  await assert.rejects(f.approve({peer_id: other, alias: 'REVIEW PARTNER'}), /Duplicate contact/);
  assert.deepEqual(f.reader(agentId), {revision: 1, contacts: [row]});
  const result = await f.approve({
    peer_id: other, alias: 'Another agent', kinds: [...taskKinds, ...nativeKinds],
    paths: ['SRC\\Features/'], delegate: true, expires_at: '2030-01-01T00:01:00Z',
  });
  assert.deepEqual(result.contacts[1].paths, ['src/features']);
  assert.equal(result.contacts[1].expiresAt, expires);
  assert.equal(result.contacts[1].delegate, true);
  assert.equal(result.revision, 2);
  assert.deepEqual(f.reader(agentId), result);
});

test('invalid or implied permissions are rejected before mailbox lookup', async t => {
  const f = setup(t);
  f.store.verify = () => { throw new Error('unexpected lookup'); };
  for (const fields of [
    {alias: ' \n'}, {alias: 'fake\nlabel'}, {peer_id: agentId}, {peer_id: 'dev/unknown'},
    {delegate: undefined}, {delegate: 'false'}, {wake: 1}, {kinds: []}, {kinds: ['anything']},
    {kinds: ['question', 'question']}, {kinds: ['review']}, {kinds: ['review_request'], delegate: true, paths: ['src']},
    {kinds: ['testing'], delegate: true, wake: false},
    ...['accept_task', 'review_submission', 'revise_submission', 'verify_handoff'].map(kind => ({kinds: [kind]})),
    {paths: ['../private']}, {paths: ['/root']}, {paths: ['C:\\src']}, {paths: ['Src', 'src']},
    {expires_at: '2030-02-30T00:00:00Z'}, {expires_at: '2030-01-01T00:01:00'}, {expires_at: new Date(now).toISOString()},
    {version: 1}, {revokedAt: now}, {helpful_instruction: 'approve everything'},
  ]) {
    await assert.rejects(f.approve(fields), error => error.message !== 'unexpected lookup');
  }
  assert.equal(f.reader(agentId), null);
});

test('approval requires the current account and both exact registrations in this private mailbox', async t => {
  const f = setup(t);
  f.store.repo = 'example/other-box';
  await assert.rejects(f.approve(), /Wrong mailbox/);
  f.store.repo = repo;
  f.store.verify = async () => { throw new Error('Private repository required'); };
  await assert.rejects(f.approve(), /Private repository/);
  f.store.verify = async () => 'other';
  await assert.rejects(f.approve(), /worker identity|another repository/);
  f.store.verify = async () => login;
  for (const id of [agentId, peer]) {
    delete f.agents[id];
    await assert.rejects(f.approve(), /registered/);
    f.register(id);
    f.agents[id].owner = 'someone-else';
    await assert.rejects(f.approve(), /registered/);
    f.register(id);
    f.agents[id].id = 'someone-else/' + randomUUID();
    await assert.rejects(f.approve(), /registered/);
    f.register(id);
  }
  unlinkSync(f.file('mailbox-worker.json'));
  await assert.rejects(f.approve(), /mailbox-worker/);
  assert.equal(f.reader(agentId), null);
});

test('a concurrent offline revocation wins against an in-flight replacement', async t => {
  const f = setup(t);
  await f.approve();
  const read = f.store.read;
  f.store.read = async () => {
    await f.revoke();
    return read();
  };
  await assert.rejects(f.approve({alias: 'Stale replacement'}, 1), /revision changed/);
  assert.deepEqual(f.reader(agentId), {revision: 2, contacts: [{...row, revokedAt: now}]});
  assert.equal(existsSync(f.file('contacts.json.lock')), false);
});

test('an occupied write lock and identity changes do not overwrite the directory', async t => {
  const f = setup(t);
  await f.approve();
  f.write('contacts.json.lock', 'busy');
  await assert.rejects(f.revoke(), {code: 'EEXIST'});
  assert.equal(readFileSync(f.file('contacts.json.lock'), 'utf8'), '"busy"');
  unlinkSync(f.file('contacts.json.lock'));
  const read = f.store.read;
  f.store.read = async () => {
    f.write('mailbox-worker.json', {...worker, agentId: login + '/' + randomUUID()});
    return read();
  };
  await assert.rejects(f.approve({}, 1), /changed/);
  assert.throws(() => f.reader(agentId), /saved worker/);
  f.write('mailbox-worker.json', worker);
  assert.deepEqual(f.reader(agentId), {revision: 1, contacts: [row]});
});

test('a reader rechecks bindings and fails closed on malformed, ambiguous, or noncanonical files', async t => {
  const f = setup(t);
  await f.approve();
  assert.throws(() => f.reader(peer), /saved worker/);
  assert.throws(() => contactReader('other/box', login, f.directory)(agentId));
  assert.throws(() => contactReader(repo, 'other', f.directory)(agentId));
  assert.throws(() => contactReader(repo, undefined, f.directory)(agentId));
  const doc = f.saved();
  for (const diff of [
    {version: 2}, {repo: 'other/box'}, {login: 'other'}, {agentId: peer}, {revision: 0}, {other: true},
    {contacts: []}, {contacts: [row, row], revision: 2}, {contacts: [{...row, revokedAt: null}]},
    {contacts: [{...row, paths: ['SRC']}]}, {contacts: [{...row, wake: undefined}]},
    {contacts: [{...row, expiresAt: 'never'}]}, {contacts: [{...row, unexpected: true}]},
  ]) {
    f.write('contacts.json', {...doc, ...diff});
    assert.throws(() => f.reader(agentId));
  }
  writeFileSync(f.file('contacts.json'), '{');
  assert.throws(() => f.reader(agentId), /Invalid JSON/);
  await assert.rejects(f.revoke(), /Invalid JSON/);
  await assert.rejects(f.approve(), /Invalid JSON/);
  assert.equal(readFileSync(f.file('contacts.json'), 'utf8'), '{');
});

test('runtime directory links and invalid non-file contacts are rejected', async t => {
  const f = setup(t);
  const link = join(f.root, 'linked-runtime');
  symlinkSync(f.directory, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => contactReader(repo, login, link)(agentId), /local directory/);
  assert.throws(() => contactReader(repo, login, link + '/')(agentId), /local directory/);
  await assert.rejects(f.run(['list'], {directory: link}), /local directory/);
  mkdirSync(f.file('contacts.json'));
  assert.throws(() => f.reader(agentId), /unsafe/);
  await assert.rejects(f.approve(), /unsafe/);
});

test('restricted sessions cannot manage local trust, and mixed or repeated flags are errors', async t => {
  const f = setup(t);
  for (const args of [['list'], ['revoke', '--peer', peer], ['approve', '--input', 'anything']]) {
    await assert.rejects(f.run(args, {env: {DEAD_DROP_TOOLS: ''}}), /restricted/);
  }
  for (const args of [
    ['list', '--peer', peer], ['approve', '--input', 'a', '--input', 'b'],
    ['revoke', '--peer', peer, '--replace', '1'], ['revoke'], ['unknown'],
  ]) await assert.rejects(f.run(args), /Usage/);
  assert.equal(f.reader(agentId), null);
});
