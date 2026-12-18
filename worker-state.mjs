import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

async function checkDirectory(directory) {
  let info;
  try { info = await lstat(resolve(directory)); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!info.isDirectory()) throw new Error('Runtime must be a local directory');
}

export async function localRecord(file) {
  await checkDirectory(dirname(file));
  let info;
  try { info = await lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!info.isFile()) throw new Error('Expected a regular local setup file');
  let record;
  try { record = JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new Error('Unreadable or invalid local setup file. Inspect runtime before continuing.'); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid local setup record');
  return record;
}

// Share the lock with ordinary first-time CLI setup. Never replace an existing
// identity or expose a partially written reservation to a second process.
export async function withWorkerLock(directory, action) {
  await mkdir(directory,{recursive:true});
  await checkDirectory(directory);
  const path = join(directory,'worker-setup.lock');
  let lock;
  try { lock = await open(path,'wx',0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Worker setup in progress. Wait or inspect runtime/worker-setup.lock before retrying.');
    throw error;
  }
  try { return await action(); }
  finally { await lock.close(); await unlink(path); }
}

export async function saveNew(file, record, {beforePublish} = {}) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(tmp,'wx',0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(record,null,2)+'\n');
      await handle.sync();
    } finally { await handle.close(); }
    if (beforePublish) await beforePublish();
    await link(tmp,file);
  } finally { await unlink(tmp); }
}
