import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { GitHubStore, emptyState } from '../github.mjs';
import { encodeSnapshot, segmentPath } from '../segmented-storage.mjs';

const repoPath = 'repos/example/private';
const headPath = repoPath + '/git/ref/heads/dev-agent-mailbox';
const revision = 'a'.repeat(40);

// Exercise the actual gh API invocation and stdout/stderr parsing without
// starting a process, contacting GitHub or using real credentials.
function fakeGh(t, responses) {
  const paths = [];
  const mock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(command, 'gh');
    assert.equal(options.windowsHide, true);
    assert.deepEqual(args.slice(0, 7), [
      'api', '--hostname', 'github.com', '--method', 'GET', '-H', 'Accept: application/vnd.github+json'
    ]);
    assert.equal(args.at(-1), '--include');
    paths.push(args[7]);
    const {status = 200, headers = [], json, stderr = '', eol = '\r\n'} = responses.shift();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
    });
    queueMicrotask(() => {
      child.stdout.end([`HTTP/2.0 ${status} Response`, ...headers, '', JSON.stringify(json)].join(eol));
      child.stderr.end(stderr);
      child.emit('close', status >= 400 ? 1 : 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return paths;
}

test('probe checks privacy and the branch head only, including unchanged polls', async t => {
  const probe = [
    {json: {private: true}, headers: ['X-Ratelimit-Remaining: 10']},
    {json: {object: {sha: revision}}, eol: '\n'}
  ];
  const paths = fakeGh(t, [...probe, ...probe, probe[0], {json: {object: {sha: 'b'.repeat(40)}}}]);
  const store = new GitHubStore('example/private');
  assert.deepEqual(await store.probeRevision(), {revision});
  assert.deepEqual(await store.probeRevision(), {revision});
  assert.deepEqual(await store.probeRevision(), {revision: 'b'.repeat(40)});
  assert.deepEqual(paths, [repoPath, headPath, repoPath, headPath, repoPath, headPath]);
});

test('pinned reads never follow the moving branch for either mailbox format', async t => {
  const v1 = emptyState();
  const v2 = {...v1, version:2};
  const {manifest,nodes} = encodeSnapshot(v2);
  const file = text => ({json: {size:Buffer.byteLength(text),encoding:'base64',content:Buffer.from(text).toString('base64')}});
  const visible = {json:{private:true}};
  const root = file(JSON.stringify(manifest));
  const paths = fakeGh(t, [visible, file(JSON.stringify(v1)), visible, root, visible, root, file(nodes.get(manifest.root))]);
  const store = new GitHubStore('example/private');
  await assert.rejects(store.read('main'), /Invalid mailbox branch revision/);
  assert.deepEqual((await store.read(revision)).state, v1);
  assert.deepEqual((await store.read(revision)).state, v2);
  const path = repoPath + '/contents/mailbox.json?ref=' + revision;
  assert.deepEqual(paths, [repoPath,path,repoPath,path,repoPath,path,
    repoPath + '/contents/' + segmentPath(manifest.root) + '?ref=' + revision]);
});

test('public or unverified visibility prevents even a ref read', async t => {
  const paths = fakeGh(t, [false, undefined, 'false'].map(value => ({json: {private: value}})));
  const store = new GitHubStore('example/private');
  for (let i = 0; i < 3; i++) await assert.rejects(store.probeRevision(), /no longer private/);
  assert.deepEqual(paths, [repoPath, repoPath, repoPath]);
});

test('malformed revision is rejected without exposing its value', async t => {
  fakeGh(t, [{json: {private: true}}, {json: {object: {sha: 'invalid value'}}}]);
  const store = new GitHubStore('example/private');
  await assert.rejects(store.probeRevision(), {message: 'Invalid mailbox branch revision'});
});

test('successfully reading the last allowed ref delays subsequent reads until reset', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1700000000000});
  const paths = fakeGh(t, [
    {json: {private: true}},
    {json: {object: {sha: revision}}, headers: ['x-ratelimit-remaining: 0', 'X-RateLimit-Reset: 1700000123']},
    {json: {private: true}},
    {json: {sha: revision, encoding: 'base64', content: Buffer.from(JSON.stringify(emptyState())).toString('base64')}}
  ]);
  const store = new GitHubStore('example/private');
  assert.deepEqual(await store.probeRevision(), {revision});
  await assert.rejects(store.read(), {status: 429, retryAfterMs: 123000});
  assert.deepEqual(paths, [repoPath, headPath]);
  t.mock.timers.tick(123000);
  assert.deepEqual(await store.read(), {sha: revision, state: emptyState()});
});

test('probe 403 honors primary reset, withholds raw headers and error body', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1700000000000});
  fakeGh(t, [{status: 403, json: {privateDetail: 'sensitive'}, stderr: 'gh: rate limit exceeded (HTTP 403)',
    headers: ['X-RateLimit-Remaining: 0', 'X-RateLimit-Reset: 1700000120', 'Retry-After: 10', 'X-Private: sensitive']}]);
  const store = new GitHubStore('example/private');
  await assert.rejects(store.probeRevision(), error => {
    assert.equal(error.status, 403);
    assert.equal(error.retryAfterMs, 120000);
    assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive/);
    return true;
  });
});

test('reads surface retry-after without misclassifying a normal access denial', async t => {
  fakeGh(t, [
    {json: {private: true}},
    {status: 429, headers: ['retry-after: 75', 'X-RateLimit-Remaining: 90', 'X-RateLimit-Reset: 2100000000']},
    {status: 429},
    {status: 403, stderr: 'gh: Resource not accessible by integration (HTTP 403)'}
  ]);
  const store = new GitHubStore('example/private');
  await assert.rejects(store.read(), {status: 429, retryAfterMs: 75000});
  await assert.rejects(store.probeRevision(), {status: 429, retryAfterMs: 60000});
  await assert.rejects(store.probeRevision(), error => error.status === 403 && error.retryAfterMs === undefined);
});
