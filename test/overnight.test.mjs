import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOvernight } from '../harness/overnight.mjs';
import { Mailbox } from '../mailbox.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dd-overnight-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  return directory;
}

test('one virtual day recovers queued work, a lost receipt and API outages without idle turns', async t => {
  const directory = await fixture(t);
  const report = await runOvernight({directory});
  assert.equal(report.mode, 'accelerated');
  assert.equal(report.virtualHours, 24);
  assert.equal(report.offlineMinutes, 180);
  assert.equal(report.restarts, 3);
  assert.deepEqual(report.backoffSeconds, [121, 30, 60]);
  assert.equal(report.probes, 315);
  assert.equal(report.contentReads, 8);
  assert.ok(report.unpinnedReads > 0);
  assert.equal(report.idleChecks, 307);
  assert.equal(report.idleTurns, 0);
  assert.equal(report.scriptedTurns, 3);
  assert.equal(report.linkedReplies, 3);
  assert.equal(report.recoveredLostResponse, true);
  assert.equal(report.expiryBlocked, true);
  assert.doesNotMatch(JSON.stringify(report), /contributor-|Overnight |simulation\/|[a-f0-9]{8}-/);

  // Check the persisted mailbox separately from the report and host journal.
  const {state} = JSON.parse(await readFile(join(directory,'overnight','mailbox.json'), 'utf8'));
  const answers = state.messages.filter(m => m.kind === 'answer');
  const questions = state.messages.filter(m => m.kind === 'question');
  assert.equal(questions.length, 4);
  assert.equal(answers.length, 3);
  for (const [index, q] of questions.entries()) {
    const matches = answers.filter(a => a.replyTo === q.id);
    assert.equal(matches.length, index === 3 ? 0 : 1);
    assert.deepEqual(q.acknowledgedBy, index === 3 ? [] : [q.to]);
  }
  assert.equal(answers[0].createdAt - questions[0].createdAt, 179 * 60_000);
  assert.equal(answers[1].createdAt - questions[1].createdAt, 121_000);
  assert.equal(answers[2].createdAt - questions[2].createdAt, 90_000);
  await assert.rejects(runOvernight({directory}), /fresh empty/);
});

test('missing and occupied directories fail before setup and preserve existing files', async t => {
  await assert.rejects(runOvernight(), /Explicit overnight directory/);
  const directory = await fixture(t);
  const marker = join(directory, 'mailbox-worker.json');
  await writeFile(marker, 'existing');
  await assert.rejects(runOvernight({directory}), /fresh empty/);
  assert.deepEqual(await readdir(directory), ['mailbox-worker.json']);
  assert.equal(await readFile(marker, 'utf8'), 'existing');
});

test('an unexpected failed listener check aborts the scenario instead of counting as idle', async t => {
  const directory = await fixture(t);
  const actor = Mailbox.prototype.actor;
  t.mock.method(Mailbox.prototype, 'actor', function (...args) {
    if (this.store.probeRevision) throw new Error('Synthetic listener failure');
    return actor.apply(this, args);
  });
  await assert.rejects(runOvernight({directory}), {code:'ERR_ASSERTION', actual:1, expected:0});
});
