import cp from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, readdir, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { gatewayFingerprint, invokeGateway } from './hermes-gateway.mjs';

const windows = process.platform === 'win32';
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const messages = {
  INPUT: 'Invalid native provider options or prompt.',
  WORKSPACE: 'Use an empty dedicated native wake workspace.',
  CURSOR_ACCESS: 'Acknowledge that Cursor may access profile tools, MCP servers and local files before enabling it.',
  UNAVAILABLE: 'Native provider CLI unavailable. Check installation and PATH.',
  AUTH: 'Sign in to the selected provider CLI and verify its account.',
  FAILED: 'Native provider turn failed. Check the CLI and saved session.',
  SESSION: 'Native provider did not return the expected session.',
  OUTPUT: 'Invalid or excessive native provider output.',
  TOOL: 'Native provider attempted a tool call.',
  ABORTED: 'Native provider turn cancelled.',
  TIMEOUT: 'Native provider turn timed out.',
};
function failure(name) {
  return Object.assign(new Error(messages[name]), { code: 'PROVIDER_' + name });
}

function absolute(path) {
  return path && (windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path));
}
function executablePaths(env = process.env) {
  return (env.PATH ?? (windows ? env.Path : '') ?? '').split(delimiter).filter(absolute);
}
async function executable(name, directories = executablePaths()) {
  for (const dir of directories.filter(absolute)) {
    const file = join(dir, name);
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch { /* Continue checking absolute installation paths. */ }
  }
  throw failure('UNAVAILABLE');
}
export function localCliEnvironment(source=process.env) {
  // Restrict inheritance to OS and user profile settings. Each CLI uses its own saved login.
  const keep = /^(HOME|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_STATE_HOME|XDG_CACHE_HOME|XDG_RUNTIME_DIR|PATHEXT|SystemDrive|SystemRoot|USERPROFILE|USERNAME|HOMEDRIVE|HOMEPATH|TEMP|TMP|TMPDIR|APPDATA|LOCALAPPDATA|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|ComSpec|windir|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|ALLUSERSPROFILE|ProgramData)$/i;
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => keep.test(key)));
  const paths=executablePaths(source);
  if(paths.length)env.PATH = paths.join(delimiter);
  return env;
}
function environment() {
  const env=localCliEnvironment();
  env.PATH??='';
  env.NO_OPEN_BROWSER = '1';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return env;
}

export async function cliPaths(provider, env, cliDirectory) {
  const directories = cliDirectory === undefined ? executablePaths(env) : [cliDirectory];
  if (provider === 'codex' || provider === 'claude') {
    return {command: await executable(provider + (windows ? '.exe' : ''), directories)};
  }
  if (provider !== 'cursor') throw failure('INPUT');
  if (!windows) return {command: await executable('agent', directories)};
  if (!absolute(env.SystemRoot)) throw failure('UNAVAILABLE');
  const command = await executable('powershell.exe', [join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')]);
  if (cliDirectory === undefined && absolute(env.LOCALAPPDATA)) directories.unshift(join(env.LOCALAPPDATA, 'cursor-agent'));
  return {command, script:await executable('agent.ps1',directories)};
}

export async function providerAvailability(provider, config, env = process.env) {
  if (provider === 'hermes') {
    const fingerprint = gatewayFingerprint(env);
    return fingerprint && (!config || config.hermesKeyHash === fingerprint) ? 'available' : 'missing_key';
  }
  try {
    await cliPaths(provider, env);
    return 'available';
  } catch { return 'unavailable'; }
}

async function launch(provider, sessionId, cwd, cliDirectory) {
  const {command, script} = await cliPaths(provider, process.env, cliDirectory);
  const env = environment();
  const resume = sessionId ? ['--resume', sessionId] : [];
  if (provider === 'codex') {
    const args = ['exec', '--ignore-user-config', '--strict-config', '--skip-git-repo-check', '--sandbox', 'read-only',
      '--json', '-c', 'model_reasoning_effort="low"', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"',
      ...(sessionId ? ['resume', sessionId] : []), '-'];
    return { command, args, env };
  }
  if (provider === 'claude') {
    const args = ['-p', '--safe-mode', '--restricted', '--strict-mcp-config', '--disable-slash-commands',
      '--tools', '', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--output-format', 'json', ...resume];
    return { command, args, env };
  }
  // Scope workspace trust to a checked empty directory. Ask mode still uses the
  // operator's profile and cannot disable that profile's MCP servers per turn.
  const args = ['--mode', 'ask', '--print', '--output-format', 'stream-json', '--workspace', cwd, '--trust', ...resume];
  if (!windows) return {command, args, env};
  env.CURSOR_INVOKED_AS = 'agent';
  // With a fresh Windows profile, PowerShell can put its delayed module
  // cache in cwd. Keep the workspace empty for the next session turn.
  env.PSModuleAnalysisCachePath = 'NUL';
  return { command, args: ['-NoProfile', '-File', script, ...args], env };
}

async function checkWorkspace(cwd, provider) {
  const canonical = path => windows ? path.toLowerCase() : path;
  try {
    const dir = await lstat(cwd);
    if (dir.isDirectory() && !dir.isSymbolicLink() && resolve(cwd) === cwd &&
        (windows || (dir.uid === process.getuid() && (dir.mode & 0o077) === 0)) &&
        canonical(dirname(cwd)) === canonical(tmpdir()) &&
        new RegExp('^dd-wake-' + provider + '-[A-Za-z0-9]{6}$').test(basename(cwd)) &&
        canonical(await realpath(cwd)) === canonical(join(await realpath(tmpdir()), basename(cwd))) &&
        !(await readdir(cwd)).length) return;
  } catch { /* No paths or raw errors in diagnostics. */ }
  throw failure('WORKSPACE');
}

function terminate(child) {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return;
  try {
    if (!windows) return process.kill(-child.pid, 'SIGKILL');
    if (absolute(process.env.SystemRoot)) {
      const taskkill = join(process.env.SystemRoot, 'System32', 'taskkill.exe');
      const result = cp.spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore', timeout: 3000 });
      if (result.status === 0) return;
    }
  } catch { /* The process group may already be gone. */ }
  try { child.kill('SIGKILL'); } catch { /* Already stopped. */ }
}

function parse(provider, sessionId, code, stdout, stderr) {
  const auth = /unauthenticated|unauthorized|not (?:logged|signed) in|invalid api key|auth(?:entication)? (?:failed|required)|please (?:log ?in|sign ?in)|(?:http|status)\s*401/i;
  const failed = () => failure(auth.test(stderr) || auth.test(stdout) ? 'AUTH' : 'FAILED');
  if (code !== 0) throw failed();
  let events;
  try {
    events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  } catch { throw failure('OUTPUT'); }
  if (events.some(e => !e || typeof e.type !== 'string')) throw failure('OUTPUT');
  if (events.some(e => e.type === 'tool_call' || e.type === 'tool_use' ||
      (Array.isArray(e.message?.content) && e.message.content.some(c => c?.type === 'tool_use')) ||
      ['command_execution', 'mcp_tool_call', 'file_change', 'web_search', 'collab_tool_call'].includes(e.item?.type))) {
    throw failure('TOOL');
  }
  if (events.some(e => e.is_error || e.isError || e.type === 'turn.failed' || e.type === 'error' ||
      (e.type === 'result' && typeof e.subtype === 'string' && e.subtype.startsWith('error')))) throw failed();
  const codex = provider === 'codex';
  const terminal = events.at(-1);
  const terminalType = codex ? 'turn.completed' : 'result';
  if (terminal.type !== terminalType || events.find(e => e.type === terminalType) !== terminal) throw failure('OUTPUT');
  const id = codex ? events.find(e => e.type === 'thread.started')?.thread_id : terminal.session_id ?? terminal.sessionId;
  if (!validId(id) || (sessionId && id !== sessionId) ||
      events.some(e => [e.thread_id, e.session_id, e.sessionId].some(value => value != null && value !== id))) {
    throw failure('SESSION');
  }
  if (codex && (events[0].type !== 'thread.started' || events.filter(e => e.type === 'thread.started').length !== 1)) {
    throw failure('SESSION');
  }
  const reply = codex && events.findLast(e => e.item?.type === 'agent_message');
  if (codex && (reply?.type !== 'item.completed' || events.filter(e => e.type === 'turn.started').length !== 1 ||
      events.indexOf(reply) < events.findIndex(e => e.type === 'turn.started'))) throw failure('OUTPUT');
  const text = codex ? reply.item.text : terminal.result;
  if (typeof text !== 'string' || !text.trim()) throw failure('OUTPUT');
  return { sessionId: id, text: text.trim() };
}

export async function invokeProvider({ provider, cwd, prompt, sessionId, signal, timeoutMs = 90000, config, env = process.env, beforeDispatch,
  acknowledgeCursorAccess = false, messageCount, cliDirectory }) {
  if (!['codex', 'claude', 'cursor', 'hermes'].includes(provider) ||
      (provider !== 'hermes' && (typeof cwd !== 'string' || !absolute(cwd))) ||
      (sessionId != null && !validId(sessionId)) || (signal != null && !(signal instanceof AbortSignal)) ||
      typeof prompt !== 'string' || Buffer.byteLength(prompt) > 65536 || !prompt.trim() ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) {
    throw failure('INPUT');
  }
  if (signal?.aborted) throw failure('ABORTED');
  if (provider === 'hermes') return invokeGateway({config,env,sessionId,messageCount,prompt,timeoutMs,signal,beforeDispatch});
  if (provider === 'cursor' && acknowledgeCursorAccess !== true) throw failure('CURSOR_ACCESS');
  const { command, args, env: childEnv } = await launch(provider, sessionId, cwd, cliDirectory);
  await checkWorkspace(cwd, provider);
  if (signal?.aborted) throw failure('ABORTED');
  await beforeDispatch?.();
  if (signal?.aborted) throw failure('ABORTED');
  return new Promise((resolveTurn, reject) => {
    let child;
    try {
      child = cp.spawn(command, args, { cwd, env:childEnv, shell: false, windowsHide: true, detached: !windows, stdio: 'pipe' });
    } catch { return reject(failure('UNAVAILABLE')); }
    const stdout = [], stderr = [];
    let bytes = 0, done = false;
    const abort = () => stop('ABORTED');
    const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
    function cleanup() {
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    function stop(reason) {
      if (done) return;
      cleanup();
      terminate(child);
      for (const pipe of child.stdio ?? []) pipe?.destroy();
      reject(failure(reason));
    }
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => stop('UNAVAILABLE'));
    for (const [pipe, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      pipe.on('error', () => stop('FAILED'));
      pipe.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 3000000) return stop('OUTPUT');
        chunks.push(chunk);
      });
    }
    child.once('close', code => {
      if (done) return;
      cleanup();
      try {
        resolveTurn(parse(provider, sessionId, code, Buffer.concat(stdout).toString(), Buffer.concat(stderr).toString()));
      } catch (error) { reject(error); }
    });
    child.stdin.on('error', () => stop('FAILED'));
    try { child.stdin.end(prompt, 'utf8'); } catch { stop('FAILED'); }
  });
}
