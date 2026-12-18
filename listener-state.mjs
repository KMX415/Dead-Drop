import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, rmdir, unlink, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function readJSON(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error('Invalid JSON in ' + path);
    throw error;
  }
}

export async function writeJSON(path, value, {platform = process.platform, replace = rename} = {}) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value) + '\n', {flag: 'wx', mode: 0o600});
    // Windows readers can briefly prevent replacement. Retry only the same
    // atomic rename, never the wake action or a delete of the last good state.
    for (let attempt = 0; ; attempt++) {
      try { await replace(temp, path); break; }
      catch (error) {
        if (platform !== 'win32' || attempt >= 4 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await delay(20 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temp, {force: true});
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function listenerOwner(directory) {
  try {
    const names = await readdir(join(directory, 'listener.lock'));
    if (names.length === 0) return null;
    const [name] = names;
    if (names.length !== 1 || !/^[1-9]\d{0,9}-[0-9a-f-]{36}$/.test(name)) {
      throw new Error('Invalid listener lock. Inspect runtime/listener.lock before restarting.');
    }
    const pid = Number(name.split('-')[0]);
    return {name, pid, running: alive(pid)};
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Publish an already populated directory. A contender can only remove the
// exact old owner file, never a newer listener's lock or an unrelated PID.
export async function acquireListener(directory) {
  await mkdir(directory, {recursive: true});
  const lock = join(directory, 'listener.lock');
  const owner = await listenerOwner(directory);
  if (owner?.running) throw new Error('Listener already running in this checkout');
  if (owner) await unlink(join(lock, owner.name));
  try { await rmdir(lock); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const name = process.pid + '-' + randomUUID();
  const staging = join(directory, name);
  await mkdir(staging);
  await writeFile(join(staging, name), '', {flag: 'wx'});
  try {
    await rename(staging, lock);
  } catch (error) {
    await unlink(join(staging, name));
    await rmdir(staging);
    if (await listenerOwner(directory)) throw new Error('Listener already running in this checkout');
    throw error;
  }
  return {
    name,
    async release() {
      await unlink(join(lock, name));
      try { await rmdir(lock); } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    },
  };
}

export async function listenerStatus(directory, {includeBindings = false, at = Date.now()} = {}) {
  const owner = await listenerOwner(directory);
  const data = await readJSON(join(directory, 'listener-state.json'));
  const current = owner?.running && data?.run === owner.name;
  if (!current) return {status: owner?.running ? 'starting' : 'stopped', lastCheckAt: data?.observedAt};
  const {observedAt, nextCheckAt, policy, counts, failures, reason, options, messagesOnly} = data;
  const stopping = await readJSON(join(directory, owner.name + '.stop'));
  if (['once','watch'].includes(data.fixedExecution)) {
    return {status:stopping?'stopping':'executing',pid:owner.pid,observedAt};
  }
  const stale = at > nextCheckAt + 60_000;
  const status = stopping ? 'stopping' : stale ? 'stale' : failures ? 'backoff' : 'running';
  return {status, pid: owner.pid, observedAt, nextCheckAt, policy, counts, failures, reason,
    ...(data.executionWake===true && {executionWake:true,...(includeBindings && {executionBinding:data.executionBinding,monitorRun:data.monitorRun})}),
    ...(includeBindings && {run:data.run, binding:data.binding, nativeBinding:data.nativeBinding}),
    options, messagesOnly, nativeWake: data.nativeWake === true, signal: status === 'running' ? data.signal : null};
}
