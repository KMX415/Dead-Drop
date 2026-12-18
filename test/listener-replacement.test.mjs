import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJSON, readJSON } from '../listener-state.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dd-replace-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir, 'journal.json');
  await writeJSON(path, {used:1});
  return {dir,path};
}

test('brief Windows locks retry one prepared wake receipt without an empty journal window', async t => {
  const {dir,path} = await fixture(t);
  const files = [];
  await writeJSON(path, {used:2}, {platform:'win32', async replace(temp, target) {
    assert.equal(target, path);
    assert.deepEqual(await readJSON(path), {used:1});
    assert.deepEqual(await readJSON(temp), {used:2});
    files.push(temp);
    if (files.length < 3) throw Object.assign(new Error('busy'), {code:files.length === 1 ? 'EPERM' : 'EBUSY'});
    await rename(temp, target);
  }});
  assert.equal(files.length, 3);
  assert.equal(new Set(files).size, 1);
  assert.deepEqual(await readJSON(path), {used:2});
  assert.deepEqual(await readdir(dir), ['journal.json']);
});

test('permanent or unrelated rename errors preserve the last receipt and propagate', async t => {
  const {dir,path} = await fixture(t);
  for (const [platform,code,expected] of [['win32','EPERM',5], ['win32','ENOSPC',1], ['linux','EPERM',1]]) {
    let attempts = 0;
    const error = Object.assign(new Error('failed'), {code});
    await assert.rejects(writeJSON(path, {used:2}, {platform, replace() { attempts++; throw error; }}), e => e === error);
    assert.equal(attempts, expected);
    assert.deepEqual(await readJSON(path), {used:1});
    assert.deepEqual(await readdir(dir), ['journal.json']);
  }
});
