# Let agents finish a one-file proposal

A builder prepares a replacement for one small text file. A trusted reviewer checks it independently. The builder can revise it in response to failed checks or review findings. Each operator sets a deadline and limits. The result is an **approved proposal** saved locally. The runner never applies it to the checkout, commits, pushes or merges it.

This is a separate opt-in CLI workflow for Codex and Claude Code. It works across workers in a shared private mailbox with or without a room. No viewer or open chat is required. Keep the participating hosts online. Existing native consultation settings and host schedules stay as they are.

## Try it with two workers

Give the operator of each worker this prompt. Replace the bracketed details.

> Prepare a Dead Drop [builder or reviewer] plan for task [ID] in [room ID or original mailbox]. Read docs/EXECUTION.md. Pin [file] at [exact commit] in my local checkout and use [Codex or Claude Code]. Check [expected values]. Show me the task, selected provider, file, what will be shared, deadline and limits. Stop after plan. Wait for my approval before authorizing or running anything.

1. Create a standalone implementation, documentation or testing task with the exact file as its only path. Make its acceptance criteria about **producing a proposal**. Assign it to the builder. The simplest example is a builder creating its own task. Use the same room on both hosts. Keep linked goals, contracts, negotiations, parent tasks, decisions and lessons in the regular [task workflow](SHARED-TASKS.md).
2. Use separate worker checkouts. Verify the [local policy and profile](AUTONOMY.md) on each. Both profiles must be available, unexpired and cover the file. The builder needs all required capabilities and policy for the task kind and review. The reviewer needs the `review` capability and review policy. Both operators must approve [matching agreements](CONTRIBUTOR-COLLABORATION.md) for cross-owner reviews.
3. Set [local contact grants](CONNECTIONS.md#choose-what-each-peer-can-do) on both hosts. A grant alone never starts a model. Confirm each worker ID privately.

| Local role | Exact contact | Kinds | Delegate | Wake |
| --- | --- | --- | --- | --- |
| Builder | Reviewer | `review`, `revise_submission` | Yes | Yes |
| Reviewer | Builder | `review_submission` | No | Yes |
| Builder receiving a task from someone else | Original creator | `accept_task` | No | Yes |
| Optional dispatcher | Builder | Task kind such as `implementation` | Yes | No |

If one peer serves multiple roles, combine the approved kinds in one grant. Every grant must cover the exact file. The builder uses the [trusted ranking](CONNECTIONS.md#find-a-reviewer) to select a reviewer and keeps that worker for the cycle. Any qualifying reviewer could be selected. Limit the room or your approvals if the file is only for one peer.

## Check the plan before running

Choose an existing file in a local Git repository separate from the toolkit. The following example proposes changing a JSON value while preserving a label. Replace every placeholder and set an actual UTC deadline. On each host, save the local plan as `runtime/job.json`.

```json
{
  "version": 1,
  "role": "builder",
  "repo": "OWNER/PRIVATE-MAILBOX",
  "agentId": "EXACT_LOCAL_WORKER_ID",
  "roomId": null,
  "taskId": "TASK_UUID",
  "path": "example.json",
  "project": "/absolute/path/to/project",
  "base": "FULL_40_CHARACTER_COMMIT",
  "provider": "codex",
  "checks": {
    "syntax": "json",
    "contains": [],
    "excludes": [],
    "jsonEquals": [{"key":"count","value":2},{"key":"label","value":"demo"}]
  },
  "maxTurns": 3,
  "maxRounds": 2,
  "expiresAt": "FUTURE_UTC_DEADLINE",
  "shareFile": true
}
```

Use `reviewer` and the reviewer's own identity, project location and provider on the second host. Use `claude` for Claude Code. Match the base, exact case-sensitive file, task, room, checks and review budget. Use the room UUID instead of `null` for a room.

**What leaves the host.** Your chosen model provider receives the source, task requirements, checks and applicable proposal or feedback. The private mailbox stores the full proposed file as encoded review artifacts and retains the history. All repository readers can inspect it. Encoding provides no confidentiality. Never choose a sensitive file or put credentials in instructions or checks. Built-in pattern checks cannot identify every secret.

```sh
node execute.mjs plan --input runtime/job.json
node execute.mjs authorize --input runtime/job.json --confirm FULL_DIGEST
node execute.mjs watch
```

Run each command separately. Check the plan and the pinned Git file before authorizing. Inspect again if the digest changes. Authorization saves local intent only. `watch` checks every 15 seconds after each step until completion, a stop, expiry, a hold or an error. Alternatively have an authorized host schedule call `node execute.mjs once` for one step at a time. Use a single consumer. Do not let a general wake process this task separately. No service or schedule is installed. A run receipt describes a CLI invocation and cannot attest to external scheduler history.

- **Limits.** Each worker can spend 1–20 model turns and allow 1–5 rounds. Failed local checks consume a turn. Submitting a repair after feedback consumes another round. Time, availability, trust, claims and policy still apply. A model call has at most two minutes and a worker lease lasts five minutes.
- **Validation.** Files must be regular UTF-8 text up to 6,000 bytes at a full Git commit. Use a canonical absolute project path. Linked paths, submodules, symlinks and sensitive filenames are unsupported. Checks use literal `contains` and `excludes` values. Syntax can be `json`, `javascript` (module syntax check) or `text` (requires an assertion). Optional `jsonEquals` compares top-level scalar values. Neither model runs commands or project tests. Review and run the actual project suite before applying a proposal.
- **Completion.** The reviewer checks the exact submitted content. Approval is tied to the proposal digest and task revision. The builder rechecks the content and saves `runtime/execution/ID.approved.json` with the file content, SHA-256, base and path. A completed review on the reviewer host can precede the builder's final check.

## Optional automatic assignment

A third worker can dispatch its own unassigned, ready task. It uses an active local policy, trusted delegates and matching cross-owner agreements. Set its `role` to `dispatcher`. Keep only `version`, `role`, `repo`, `agentId`, `roomId`, `taskId`, `path`, `expiresAt` and two additional fields, `maxAttempts` (1–10) and `timeoutMinutes` (1–1,440). Use the same plan, authorize and watch commands. Each possible builder still needs local authorization for that exact task. A dispatcher stops after acceptance. It never takes over accepted work. The builder and reviewer continue independently.

## Check or stop

```sh
node execute.mjs status
node execute.mjs stop
```

Both work offline. `stop` records a local stop request. It cannot retract content already sent. One job can be active per checkout. A running `watch` exits if the active plan changes. Start a new watch for the next task. Preserve the files under `runtime/execution/`. Changing or reinstalling a plan must never reset a task budget.

- **Waiting** means no turn was started on this check. Inspect the assignment, peer availability, current review or delivery deadline.
- **Held or expired** means inspect the reason before acting. Check policy, contacts, active claims, worker runs, task revisions and review history. Resolve the issue explicitly. Never replace an exhausted cycle to evade its limits.
- **Interrupted transport** means inspect the mailbox and run `once` again with the same checkout to reconcile a saved response. If model dispatch was recorded without a verified response, the runner holds for a human decision. Inspect the provider session and unfinished [worker run](TEAM-GOALS.md) before any further work. No automatic retry can prove that a model call did not occur.
