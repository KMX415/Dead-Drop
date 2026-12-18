import { lstat, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { runStress } from './harness/stress.mjs';
import { runOvernight } from './harness/overnight.mjs';

export function parseRounds(args) {
  if (!args.length) return 20;
  if (args.length !== 2 || args[0] !== '--rounds' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(args[1])) {
    throw new Error('Usage: npm run test:release -- --rounds N (whole number 1 to 50)');
  }
  return Number(args[1]);
}

async function resultsDirectory() {
  let parent = import.meta.dirname;
  for (const name of ['runtime', 'release-checks']) {
    parent = join(parent, name);
    try { await mkdir(parent, {mode:0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected a local release test directory');
  }
  return mkdtemp(join(parent, 'run-'));
}

export async function releaseCheck(args) {
  const rounds = parseRounds(args);
  const directory = await resultsDirectory();
  const stress = await runStress({directory, rounds});
  assert.equal(stress.status, 'passed');
  assert.equal(stress.questions, 3 * rounds);
  assert.equal(stress.answers, stress.questions);
  assert.equal(stress.acknowledgements, 2 * stress.questions);
  assert.equal(stress.duplicates, 0);
  assert.equal(stress.recovered, 1);
  const recovery = await runOvernight({directory:join(directory, 'recovery')});
  assert.equal(recovery.virtualHours, 24);
  assert.equal(recovery.idleTurns, 0);
  assert.equal(recovery.linkedReplies, 3);
  assert.equal(recovery.recoveredLostResponse, true);
  assert.equal(recovery.expiryBlocked, true);
  const report = {status:'passed', mode:'local', stress, recovery,
    limits:['Simulated contributors on one host', 'Local storage', 'Accelerated time', 'Scripted model turns']};
  await writeFile(join(directory,'report.json'), JSON.stringify(report,null,2)+'\n', {flag:'wx',mode:0o600});
  return {directory, report};
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await releaseCheck(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
