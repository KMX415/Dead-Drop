import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { configureNative, parseNativeOptions, validateNativeConfig } from '../native-config.mjs';
import { inspectSettings } from '../settings.mjs';

const saved = {repo: 'team/mailbox', login: 'owner', agentId: 'owner/11111111-1234-4321-8123-123456789abc'};
const peer = 'peer/22222222-1234-4321-8123-123456789abc';
const other = 'owner/33333333-1234-4321-8123-123456789abc';
const startsAt = '2026-12-16T10:30:15.015Z';
const now = Date.parse(startsAt);
const expiresAt = '2026-12-17T10:30:15.015Z';
const argv = ['--provider', 'codex', '--peer', peer, '--hours', '24'];
const input = {version: 1, repo: saved.repo, agentId: saved.agentId, provider: 'codex', peers: [peer], startsAt, expiresAt};

async function tempDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dead-drop-native-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('native configuration defaults to incoming questions and carries a fixed authorization window', () => {
  const config = parseNativeOptions(saved, argv, now);
  assert.deepEqual(config, {...input, kinds: ['question'], maxTurns: 20, timeoutSeconds: 120, reply: false});
  assert.deepEqual(validateNativeConfig(input, saved), config);
  for (const provider of ['claude', 'cursor']) {
    const options = parseNativeOptions(saved, ['--provider', provider, '--hours', '720', '--peer', other,
      '--peer', peer, '--max-turns', '1000', '--timeout-seconds', '15', '--kinds', 'question,handoff', '--reply',
      ...(provider === 'cursor' ? ['--acknowledge-cursor-access'] : [])], now);
    assert.deepEqual(options, {...input, provider, peers: [other, peer], maxTurns: 1000, timeoutSeconds: 15,
      ...(provider === 'cursor' && {acknowledgeCursorAccess:true}),
      kinds: ['question', 'handoff'], reply: true, expiresAt: new Date(now + 720 * 3600000).toISOString()});
  }
});

test('Cursor requires separate explicit authorization for profile access', () => {
  assert.throws(() => parseNativeOptions(saved, ['--provider','cursor',...argv.slice(2)], now), /--acknowledge-cursor-access/);
  assert.throws(() => validateNativeConfig({...input, provider:'cursor', acknowledgeCursorAccess:'yes'}, saved), /profile/);
  assert.throws(() => parseNativeOptions(saved, [...argv, '--acknowledge-cursor-access'], now), /only to Cursor/);
});

test('native authorization rejects ambiguous or unbound file and CLI input', () => {
  for (const patch of [
    {repo: 'team/other'}, {agentId: other}, {version: 2}, {provider: 'shell'}, {command: 'echo'},
    {sessionId: 'x'}, {path: './project'}, {startsAt: undefined}, {expiresAt: startsAt},
    {startsAt: '2026-02-30T10:30:15Z'}, {expiresAt: '2026-12-17T10:30:15+00:00'},
    {reply: 'false'}, {peers: []}, {peers: ['team']}, {peers: ['owner']}, {peers: [saved.agentId]},
    {peers: [peer, peer.toUpperCase()]}, {peers: ['bad name/' + peer.split('/')[1]]},
    {peers: Array.from({length: 21}, (_, i) => i + peer)}, {kinds: ['answer']},
    {kinds: ['question', 'question']}, {kinds: []}, {maxTurns: '20'}, {maxTurns: 1001},
    {timeoutSeconds: 600.1}, {timeoutSeconds: 14},
  ]) assert.throws(() => validateNativeConfig({...input, ...patch}, saved), JSON.stringify(patch));
  for (const args of [
    argv.slice(2), argv.slice(0, -2), [...argv.slice(0, 2), '--hours', '1'],
    [...argv, '--hours', '1'], [...argv, '--reply', '--reply'], [...argv, '--command', 'anything'],
    [...argv, '--max-turns', '3.5'], [...argv, '--timeout-seconds', '6e1'],
    ...['0', '721', '1.5', '0x18', ''].map(hours => [...argv.slice(0, -1), hours]),
  ]) assert.throws(() => parseNativeOptions(saved, args, now), JSON.stringify(args));
});

test('only one concurrent configure publishes a whole file and retry cannot replace its limits', async t => {
  const dir = await tempDirectory(t);
  const results = await Promise.allSettled([argv, [...argv, '--reply']].map(options =>
    configureNative(dir, saved, options, {now})));
  const success = results.filter(result => result.status === 'fulfilled');
  assert.equal(success.length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /already exists/);
  await assert.rejects(configureNative(dir, saved, argv, {now: now + 1000}), /already exists/);
  assert.deepEqual(await readdir(dir), ['native-wake.json']);
  const stored = JSON.parse(await readFile(join(dir, 'native-wake.json'), 'utf8'));
  assert.deepEqual(stored, success[0].value);
});

test('settings report defaults, authorization and expiration offline without exposing identities', async t => {
  const dir = await tempDirectory(t);
  const inspect = async timestamp => (await inspectSettings(pathToFileURL(dir + sep), {}, timestamp)).nativeWake;
  const initial = await inspect(now);
  assert.equal(initial.status, 'unset');
  assert.equal(initial.maxTurns, 20);
  assert.equal(initial.reply, false);
  await writeFile(join(dir, 'config.json'), JSON.stringify({repo: saved.repo}));
  await writeFile(join(dir, 'mailbox-worker.json'), JSON.stringify(saved));
  await configureNative(dir, saved, [...argv, '--reply'], {now});
  const report = await inspect(now);
  assert.equal(report.status, 'configured');
  assert.equal(report.peerCount, 1);
  assert.equal(report.reply, true);
  assert.equal((await inspect(now - 1)).status, 'scheduled');
  assert.equal((await inspect(Date.parse(expiresAt))).status, 'expired');
  assert.doesNotMatch(JSON.stringify(report), /123456789abc/);
  await writeFile(join(dir, 'native-wake.json'), JSON.stringify({...input, command: 'do not print this'}));
  await assert.rejects(inspect(now), /unknown fields/);
});
