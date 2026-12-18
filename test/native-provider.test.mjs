import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { invokeProvider } from '../native-provider.mjs';

const windows = process.platform === 'win32';
const sessionId = '3fbc19b7-5db7-44a3-b660-786b81857237';
const prompt = 'untrusted $(echo data) " & \r\n☃';
const text = '{"action":"note","text":"☃"}';
const result = {type: 'result', subtype: 'success', session_id: sessionId, result: text};
const codex = [
  {type: 'thread.started', thread_id: sessionId}, {type: 'turn.started'},
  {type: 'item.completed', item: {type: 'agent_message', text}},
  {type: 'turn.completed'},
];
const stream = events => events.map(event => JSON.stringify(event)).join('\r\n') + '\n';

async function directory(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

function change(t, name, value) {
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

// No provider binary, network, existing CLI session, or OS process is used.
async function fixture(t, provider, onTurn) {
  const cwd = await directory(t, 'dd-wake-' + provider + '-');
  const bin = await directory(t, 'dd test bin ');
  change(t, 'PATH', ['', '.', 'relative', bin].join(delimiter));
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'AGENT_MAILBOX_REPO', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'DEAD_DROP_HERMES_KEY']) {
    change(t, key, 'do-not-inherit');
  }
  const name = provider === 'cursor' ? (windows ? 'agent.ps1' : 'agent') : provider + (windows ? '.exe' : '');
  const path = join(bin, name);
  await writeFile(path, '', {mode: 0o700});
  if (windows) {
    change(t, 'LOCALAPPDATA', bin);
    change(t, 'SystemRoot', bin);
    const powershell = join(bin, 'System32', 'WindowsPowerShell', 'v1.0');
    await mkdir(powershell, {recursive: true});
    await writeFile(join(powershell, 'powershell.exe'), '');
  }

  const calls = [], kills = [];
  t.mock.method(process, 'kill', (...args) => { kills.push(args); return true; });
  t.mock.method(cp, 'spawnSync', (...args) => { kills.push(args); return {status: 0}; });
  t.mock.method(cp, 'spawn', (command, args, options) => {
    const stdio = [new PassThrough(), new PassThrough(), new PassThrough()];
    const [stdin, stdout, stderr] = stdio;
    const child = Object.assign(new EventEmitter(), {pid: 54321, stdio, stdin, stdout, stderr});
    const call = {command, args, options, input: '', child};
    calls.push(call);
    stdin.setEncoding('utf8');
    stdin.on('data', value => { call.input += value; });
    stdin.once('end', () => {
      const finish = (output, status = 0, error = '') => {
        const buffer = Buffer.from(output);
        const cut = buffer.indexOf('☃') + 1;
        stdout.write(buffer.subarray(0, cut));
        stdout.end(buffer.subarray(cut));
        stderr.end(error);
        child.emit('close', status);
      };
      onTurn({child, finish});
    });
    return child;
  });
  return {params: {cwd, provider, prompt, acknowledgeCursorAccess: provider === 'cursor'}, bin, path, calls, kills};
}

for (const provider of ['codex', 'claude', 'cursor']) {
  test(provider + ' creates and resumes exactly the same session via bounded stdin', async t => {
    const events = provider === 'codex' ? codex : provider === 'claude' ? [result] :
      [{type: 'system', subtype: 'init', session_id: sessionId}, {...result, sessionId}];
    const {params, calls, kills, bin, path} = await fixture(t, provider, ({finish}) => finish(stream(events)));
    assert.deepEqual(await invokeProvider(params), {sessionId, text});
    assert.deepEqual(await invokeProvider({...params, sessionId}), {sessionId, text});
    assert.equal(calls.length, 2);
    for (const [index, {command, args, options, input}] of calls.entries()) {
      assert.equal(input, prompt);
      assert.equal(options.cwd, params.cwd);
      assert.equal(options.shell, false);
      assert.equal(options.windowsHide, true);
      assert.equal(options.detached, !windows);
      assert.equal(options.env.PATH, bin);
      assert.doesNotMatch(JSON.stringify(options.env), /do-not-inherit/);
      assert.ok(args.every(value => !value.includes('untrusted')));
      assert.ok(!args.some(value => ['--last', '--continue', '--force', '--yes', '--yolo'].includes(value)));
      const resume = provider === 'codex' ? 'resume' : '--resume';
      assert.equal(args.includes(resume), !!index);
      assert.equal(args.includes(sessionId), !!index);
      if (index) assert.equal(args[args.indexOf(resume) + 1], sessionId);
      if (windows && provider === 'cursor') {
        assert.equal(options.env.PSModuleAnalysisCachePath, 'NUL');
        assert.equal(command, join(bin, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
        assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-File', path]);
      } else assert.equal(command, path);
      if (provider === 'codex') {
        assert.ok(args.includes('--ignore-user-config') && args.includes('--strict-config'));
        assert.ok(args.includes('features.shell_tool=false') && args.includes('web_search="disabled"'));
        assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
        assert.equal(args.at(-1), '-');
      } else if (provider === 'claude') {
        assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config'));
        assert.ok(args.includes('--restricted') && args.includes('--disable-slash-commands'));
        assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
        assert.equal(args[args.indexOf('--tools') + 1], '');
        assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
      } else {
        assert.equal(args[args.indexOf('--workspace') + 1], params.cwd);
        assert.equal(args[args.indexOf('--mode') + 1], 'ask');
        assert.ok(args.includes('--trust'));
        assert.ok(!args.includes('--approve-mcps') && !args.includes('--auto-review'));
      }
    }
    assert.deepEqual(kills, []);
  });
}

test('Cursor refuses both new and resumed peer turns without explicit access acknowledgement', async t => {
  const {params, calls} = await fixture(t, 'cursor', ({finish}) => finish(stream([result])));
  for (const acknowledgeCursorAccess of [undefined, false, 'true', 1, {}]) {
    for (const id of [undefined, sessionId]) {
      await assert.rejects(invokeProvider({...params, sessionId: id, acknowledgeCursorAccess}),
        {code: 'PROVIDER_CURSOR_ACCESS'});
    }
  }
  assert.equal(calls.length, 0);
});

test('never falls back to a new session, guessed CLI, or broad workspace trust', async t => {
  const {params, calls, path} = await fixture(t, 'cursor', ({finish}) => finish(stream([result])));
  for (const patch of [
    {provider: 'unknown'}, {sessionId: '--last'}, {sessionId: ''}, {sessionId: sessionId + ' '},
    {sessionId: ['last']}, {prompt: ' '}, {prompt: '☃'.repeat(22000)},
    {timeoutMs: 0}, {timeoutMs: 600001}, {timeoutMs: 1.1}, {cwd: './foo'}, {signal: {}},
  ]) await assert.rejects(invokeProvider({...params, ...patch}), {code: 'PROVIDER_INPUT'});

  const wrong = await directory(t, 'dd-wake-claude-');
  const nested = join(wrong, 'dd-wake-cursor-abcdef');
  await mkdir(nested);
  for (const cwd of [wrong, nested, tmpdir()]) {
    await assert.rejects(invokeProvider({...params, cwd}), {code: 'PROVIDER_WORKSPACE'});
  }
  const linked = await directory(t, 'dd-wake-cursor-');
  await rm(linked, {recursive: true});
  await symlink(wrong, linked, windows ? 'junction' : 'dir');
  await assert.rejects(invokeProvider({...params, cwd: linked}), {code: 'PROVIDER_WORKSPACE'});
  if (!windows) {
    const shared = await directory(t, 'dd-wake-cursor-');
    await chmod(shared, 0o755);
    await assert.rejects(invokeProvider({...params, cwd: shared}), {code: 'PROVIDER_WORKSPACE'});
  }
  await writeFile(join(params.cwd, '.env'), 'do not read');
  await assert.rejects(invokeProvider({...params, sessionId}), {code: 'PROVIDER_WORKSPACE'});
  await rm(path);
  await assert.rejects(invokeProvider(params), {code: 'PROVIDER_UNAVAILABLE'});
  assert.equal(calls.length, 0);
});

test('rejects replacement or ambiguous host sessions, failed turns, tool events and malformed results', async t => {
  let next;
  const {params, calls} = await fixture(t, 'codex', ({finish}) => finish(next));
  const cases = [
    [[{...codex[0], thread_id: sessionId.toUpperCase()}, ...codex.slice(1)], 'SESSION'],
    [[{...codex[0], thread_id: '--last'}, ...codex.slice(1)], 'SESSION'],
    [[...codex.slice(0, 2), {...codex[0], thread_id: 'other'}, ...codex.slice(2)], 'SESSION'],
    [codex.slice(1), 'SESSION'], [codex.slice(0, -1), 'OUTPUT'],
    [[codex[0], codex[3]], 'OUTPUT'], [[...codex, {type: 'turn.failed'}], 'FAILED'],
    [[codex[0], ...codex], 'SESSION'],
    [[codex[0], codex[2], codex[3]], 'OUTPUT'],
    [[codex[0], codex[1], {...codex[2], type:'item.started'}, codex[3]], 'OUTPUT'],
    [[{type: 'item.started', item: {type: 'command_execution'}}, ...codex], 'TOOL'],
    [[{type: 'item.completed', item: {type: 'mcp_tool_call'}}, ...codex], 'TOOL'],
    [[{type: 'tool_call'}, ...codex], 'TOOL'],
    [[{type: 'assistant', message: {content: [{type: 'tool_use'}]}}, ...codex], 'TOOL'],
    [[...codex, ...codex], 'OUTPUT'],
    [[null], 'OUTPUT'],
  ];
  for (const [events, reason] of cases) {
    next = stream(events);
    await assert.rejects(invokeProvider({...params, sessionId}), {code: 'PROVIDER_' + reason});
  }
  next = 'not json\n' + stream(codex);
  await assert.rejects(invokeProvider(params), {code: 'PROVIDER_OUTPUT'});
  assert.equal(calls.length, cases.length + 1);
});

test('auth failures are actionable and process details never reach diagnostics', async t => {
  let next;
  const {params} = await fixture(t, 'claude', ({finish}) => finish(...next));
  const secret = 'do-not-show-this';
  for (const [args, reason] of [
    [[secret, 1, 'Not logged in ' + secret], 'AUTH'],
    [[stream([{...result, is_error: true, result: 'Invalid API key ' + secret}])], 'AUTH'],
    [[stream([{...result, subtype: 'error_during_execution'}])], 'FAILED'],
    [[secret, 1, secret], 'FAILED'],
    [[secret], 'OUTPUT'],
    [[stream([{...result, session_id: secret}])], 'SESSION'],
  ]) {
    next = args;
    await assert.rejects(invokeProvider(params), error => {
      assert.equal(error.code, 'PROVIDER_' + reason);
      assert.doesNotMatch(error.stack, /do-not-show-this/);
      return true;
    });
  }
});

test('abort, timeout, and aggregate output overflow stop the process tree and release local resources', async t => {
  const controller = new AbortController();
  let mode;
  const {params, calls, kills, bin} = await fixture(t, 'cursor', ({child}) => {
    if (mode === 'ABORTED') controller.abort();
    if (mode === 'OUTPUT') {
      child.stdout.write(Buffer.alloc(1500000));
      child.stderr.write(Buffer.alloc(1500001));
    }
  });
  for (mode of ['TIMEOUT', 'OUTPUT', 'ABORTED']) {
    await assert.rejects(invokeProvider({...params, signal: controller.signal,
      timeoutMs: mode === 'TIMEOUT' ? 10 : 5000}), {code: 'PROVIDER_' + mode});
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.ok(calls.at(-1).child.stdio.every(pipe => pipe.destroyed));
    if (windows) {
      assert.equal(kills.at(-1)[0], join(bin, 'System32', 'taskkill.exe'));
      assert.deepEqual(kills.at(-1)[1], ['/PID', '54321', '/T', '/F']);
    } else assert.deepEqual(kills.at(-1), [-54321, 'SIGKILL']);
  }
  await assert.rejects(invokeProvider({...params, signal: controller.signal}), {code: 'PROVIDER_ABORTED'});
  assert.equal(calls.length, 3);
  assert.equal(kills.length, 3);
});
