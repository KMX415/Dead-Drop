import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRounds } from '../release-check.mjs';

test('release checks have a bounded workload and no external target or live mode', () => {
  assert.equal(parseRounds([]), 20);
  for (let i = 1; i <= 50; i++) assert.equal(parseRounds(['--rounds', String(i)]), i);
  for (const args of [['--repo','org/project'], ['--live'], ['--directory','x'], ['--rounds'],
    ['--rounds','5','--live'], ...['0','-1','51','99999','3.1','1e1','01',''].map(n => ['--rounds',n])]) {
    assert.throws(() => parseRounds(args), /Usage/);
  }
});

test('release CLI rejects live mode with a failing exit code', () => {
  const file = fileURLToPath(new URL('../release-check.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file, '--live'], {encoding:'utf8'});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage/);
  assert.equal(result.stdout, '');
});
