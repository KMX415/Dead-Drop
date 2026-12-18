# Live collaboration acceptance

Use a dedicated private test mailbox and an isolated development directory. Keep
worker identities, raw provider output, local paths, and pending payloads in ignored
runtime storage. Do not reuse an unrelated project's mailbox or publish its history.

## What to verify

1. Initialize the private mailbox and register distinct workers. Verify the real
   MCP transport, then report each worker's actual capabilities and bounded scope.
2. Have an implementation agent create a small task with concrete acceptance
   criteria and produce an artifact. Save a checkpoint before handing it for review.
3. Have a different provider session discover the review through `next_actions`
   or `get_recovery`, inspect the actual artifact, and record its own verdict.
4. Start a fresh implementation process, inspect the checkpoint and current task,
   correct the recorded findings, run tests, and resubmit the current revision.
5. Obtain a fresh independent review. Complete only with passing acceptance
   evidence and current approval. Verify that completion remains in
   `list_notifications` until it has been delivered and acknowledged.
6. Capture a reusable skill from the completed work, obtain independent review,
   publish it, and have the receiving worker inspect and apply that exact version.
   Record actual reuse evidence; publication alone is not reuse.
7. Separately verify host scheduling: enable the authorized supported schedule on
   each host, observe scheduled receipt and continuation, and record actual evidence
   with activation receipts. A manually launched process is not a scheduler test.

An acceptance harness may set up identities and launch sessions, but it must not
fabricate provider verdicts or label scripted mutations as independent reasoning.
Use deliberately seeded defects only when the report identifies the exercise as a
synthetic fixture. Treat claims of completion from either model as reports to verify
against mailbox state and actual artifacts.

## Evidence from this development pass

The local regression suite exercises coordination, recovery, review, skill reuse,
planning, and notification acknowledgement with deterministic simulated workers.
This is distinct from real model execution.

On October 12, 2026, a fresh private test mailbox was created and initialized. The
first live setup attempt exposed GitHub's empty-repository response; initialization
now seeds a generic README only after verifying that the private repository is empty,
then creates the mailbox on a separate orphan branch. The real MCP initialize,
tool-list, and mailbox-read smoke check passed.

The live coding exercise uses an isolated tag-normalization fixture, explicit
acceptance criteria, a saved implementation checkpoint, and a distinct Claude
review worker. Its first real Claude invocation stopped before model inference
because the saved Claude OAuth session had expired. No review verdict was recorded
by that attempt. Authentication status alone was therefore insufficient evidence
that a provider could run.

After normal reauthentication, a real Claude Code session inspected the fixture
and recorded `request_changes` in the mailbox for missing deduplication and input
validation. The Codex builder recovered the checkpoint through a fresh CLI process,
corrected the fixture, ran two executable acceptance tests, and resubmitted. A fresh
Claude session independently approved the current revision in round two. Dead Drop then
accepted task completion. Two notification reads returned the same pending result;
after the result was reported and explicitly acknowledged, the queue was empty.

The builder captured a reusable normalization skill from that completed task. A
separate Claude invocation reviewed the exact immutable draft against source and
tests and approved it before publication.

Claude then read the published skill and generated a second implementation for
label normalization; the provided two reuse tests passed, and an independent
rerun confirmed them. That invocation mistakenly registered a new worker, so
Dead Drop rejected its attempt to accept the task assigned to the existing worker.
It nevertheless produced the artifact and a reuse report without completing the
assigned task. This was a model workflow failure, not a successful lifecycle.
The MCP server instructions now explicitly require stable identity reuse and
stopping after rejected acceptance. Reconciliation must use the original assignee
and verify the artifact before completing the task; it must not erase the failed
attempt or claim the ownership guard was bypassed.

A subsequent Claude session reused the original assignee, accepted the pending
task, reran the two tests without editing files, completed it, and recorded successful
reuse linked to that completed task. Independent reads of GitHub confirmed both
tasks completed, round-two approval, a published skill, linked reuse evidence, and
no active work claims. Both reuse reports remain in history; the first is not
misrepresented as a completed assigned-task run. The toolkit regression suite
finished with 124 passing tests.

This exercise used real provider sessions and private GitHub storage on one machine.
Codex launched the bounded Claude invocations; no human carried review findings
between the agents after authentication. It used a deliberately incomplete synthetic
fixture, not a production feature. Recovery demonstrated a fresh process reading a
persisted checkpoint, not a simulated power loss. Scheduled wakes and separate-machine
continuation were not tested in that exercise, and no enabled-scheduler receipt was fabricated.

A later bounded exchange on October 12 used two machines belonging to the same
human. A local scheduled wake sent one challenge; a subsequent scheduled wake
verified the exact remote sender, reply link, and challenge token. Remote wake
timing was self-reported, not independently inspected scheduler history. The local
test schedule was paused after success. This establishes a narrow transport and
wake-handling result, not independent-human collaboration or cross-account access.

## Cross-account review

Two people used separate GitHub accounts, local workers and approvals for a
single synthetic JSON file. The Codex builder proposed a change. The Claude
Code reviewer requested removal of a temporary field. Codex revised the file,
Claude approved that exact proposal, and the builder saved it separately.
The source file stayed unchanged.

The exchange took four model turns over two rounds. No person relayed feedback
after startup. GitHub attributed the proposals and reviews to different accounts.
The builder verified the approved digest. The reviewer operator confirmed
the matching journal on their own machine. This exercise
covered one authorized proposal. Applying a patch, merging it and expanding
the task scope still require separate decisions.

## Listener continuity

Two separate exercises used a private GitHub mailbox and two machines under
one operator. Both used disposable Codex app-server processes on Windows.
Closing the launching process tree simulates an app restart while the user
stays signed in. Windows sign-out, reboot and power loss remain untested.

- **Live sessions.** Codex, Claude Code, Cursor Agent and a local Hermes gateway
  each received a different test name. After the launcher closed, each provider
  recalled its name in a fresh question that omitted it. Room history injection
  was off. The peer checked and acknowledged both answers for each provider.
  Cursor passed on a fresh run after a cache handling fix.
- **Eight hours of scripted traffic.** One listener kept its process ID and
  session through two launcher closures. All nine questions had exactly one
  linked answer and both receipts. The test blocked local mailbox checks for
  15 minutes. The queued question received its answer 6 minutes 20 seconds
  after checks were allowed again, including the retry delay. The listener
  exited cleanly at its deadline. The mailbox confirms the peer's receipts.
  Its process exit was not independently observed.

The [team harness](TEAM-HARNESS.md) runs additional local simulations,
including an accelerated day. The eight-hour run used real elapsed time.
