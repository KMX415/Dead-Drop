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

Choose an existing file in a local Git repository separate from the toolkit. Run this example from the builder’s Dead Drop checkout. Replace `TASK_ID`, `PROJECT_DIR` and `UTC_DEADLINE` with your own values. Use a UTC timestamp such as `2030-01-15T17:00:00Z` and choose a short deadline appropriate for your task. For a room, add `--room ROOM_ID` on each host.

```sh
node execute.mjs plan --role builder --task TASK_ID --project "PROJECT_DIR" --base HEAD --path example.json --provider codex --syntax json --json-equals count=2 --json-string label=demo --expires-at UTC_DEADLINE --share-file
```

This checks for a numeric count of 2 and a label of `demo`. Dead Drop reads the worker and mailbox from local setup. Planning reads the task and committed file without saving a job, contacting a model or editing the project. Check the task, provider, expiry, exact file, commit and limits in the output.

**What leaves the host.** Your chosen model provider receives the source, task requirements, checks and applicable proposal or feedback. The private mailbox stores the full proposed file as encoded review artifacts and retains the history. All repository readers can inspect it. Encoding provides no confidentiality. Never put credentials in a file, instruction, check or shell history. Built-in pattern checks cannot identify every secret.

To approve, repeat the same command with `authorize` in place of `plan` and append `--confirm FULL_DIGEST` using the complete `confirm` value from that plan. This saves local intent only. If anything changes, inspect the new plan before confirming.

The reviewer repeats the process in their own checkout with `--role reviewer`, their own project location and a provider such as `--provider claude`. Match the exact commit, file, task, room, checks and round limit. Each worker uses its **own confirmation digest**.

| Option | How to choose |
| --- | --- |
| `--base` | Use a full lowercase 40-character commit or `HEAD`. Each command resolves `HEAD` again. If it moves, the original digest will fail. Uncommitted files stay out of the proposal. |
| `--syntax` | Use `json`, `javascript` or `text`. Text requires at least one assertion. |
| `--contains` and `--excludes` | Repeat for additional literal text checks. |
| `--json-equals` and `--json-string` | Repeat for distinct top-level JSON keys. Use `--json-equals` for numbers, booleans or null. Use `--json-string` for text, including a numeric string such as `count=2`. |
| `--max-turns` and `--max-rounds` | Default to 3 model turns and 2 review rounds per worker. |

Keep repeated checks in the same order on both hosts. See `node execute.mjs --help` for all options.

<details>
<summary>Use an existing JSON plan instead</summary>

You can still save the following plan as `runtime/job.json` in each worker checkout. Replace each placeholder and set an actual UTC deadline.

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

```sh
node execute.mjs plan --input runtime/job.json
node execute.mjs authorize --input runtime/job.json --confirm FULL_DIGEST
```

Keep `--input` separate from individual plan flags. Inspect the plan before entering its digest.

</details>

## Run both workers

After each operator authorizes their own plan, run this command on each host.

```sh
node execute.mjs listen
```

Each listener checks the task immediately, follows the mailbox branch for changes and continues after its own progress. An unchanged mailbox normally needs only a revision check. The listener uses your [active and idle intervals](DELIVERY.md), rechecks the task at least every five minutes while online, and checks sooner when a delivery comes due. It stops at a decision, deadline, error or completed proposal. The listener never picks up a different task.

**Keep it running after you close the launching app on Windows.** Use this command instead of `listen` after authorization.

```sh
node execute.mjs start --independent
```

This uses the [one-time Windows launch](DELIVERY.md#independent-start-on-windows). Stay signed in and keep the host awake. It does not restart after sign-out or reboot. Start a new listener for each newly authorized job. Builder and reviewer turns use Codex or Claude Code. The dispatcher uses no model. Cursor and Hermes support [consultations](NATIVE-WAKES.md) separately.

Choose one consumer for the worker's inbox or room. Stop its signal or consultation listener first. If you use a host schedule, have it call `node execute.mjs once` for one step per check. The older `watch` command checks the whole task every 15 seconds. Neither option needs a dashboard. Do not process the task separately in a general wake.

- **Limits.** Each worker can spend 1–20 model turns and allow 1–5 rounds. Failed local checks consume a turn. Submitting a repair after feedback consumes another round. Time, availability, trust, claims and policy still apply. A model call has at most two minutes and a worker lease lasts five minutes.
- **Validation.** Files must be regular UTF-8 text up to 6,000 bytes at a full Git commit. Use a canonical absolute project path. Linked paths, submodules, symlinks and sensitive filenames are unsupported. Checks use literal `contains` and `excludes` values. Syntax can be `json`, `javascript` (module syntax check) or `text` (requires an assertion). Optional `jsonEquals` compares top-level scalar values. Neither model runs commands or project tests. Review and run the actual project suite before applying a proposal.
- **Revisions.** Each model turn starts fresh. On a resubmission, the reviewer gets the new candidate and the round, action and summary of its own last change request. Dead Drop checks that feedback against the local receipt and the prior proposal. A missing or changed receipt stops the review. Other conversations and the full review history stay out of the prompt.
- **Completion.** The reviewer checks the exact submitted content. Approval is tied to the proposal digest and task revision. The builder rechecks the content and saves `runtime/execution/ID.approved.json` with the file content, SHA-256, base and path. A completed review on the reviewer host can precede the builder's final check.

## Optional automatic assignment

A third worker can dispatch its own unassigned, ready task. It uses an active local policy, trusted delegates and matching cross-owner agreements.

```sh
node execute.mjs plan --role dispatcher --task TASK_ID --path example.json --expires-at UTC_DEADLINE --max-attempts 3 --timeout-minutes 30
```

The example shows the defaults. Choose 1–10 attempts and 1–1,440 minutes per attempt. In a JSON plan keep only `version`, `role`, `repo`, `agentId`, `roomId`, `taskId`, `path`, `expiresAt`, `maxAttempts` and `timeoutMinutes`. Use the same plan, authorize and listen commands. Each possible builder still needs local authorization for that exact task. A dispatcher stops after acceptance. It never takes over accepted work. The builder and reviewer continue independently.

## Upgrading during a review

Finish open reviews on the current version before upgrading either worker.
Older reviewers saved the change request without the local receipt needed
to verify it on the next round. If a revision arrives after upgrading such
a reviewer, it pauses with `operator_review_required` before another model
call or mailbox write. Keep the journal under `runtime/execution/` and compare
the previous request with the review history. Resolve the pending review
with its operator. Never invent a receipt or reset the review budget.

## Check or stop

```sh
node execute.mjs status
node execute.mjs stop
```

Both work offline. Check the job and its listener separately. A waiting job may have no listener. The worker run's `interactive` label covers CLI work, including task listeners. Check the listener status and local journal to verify how the job ran. Look for `"monitoring": true` in the status output or run `npm run hosts` to check the active channel. `stop` ends the current authorization locally. It cannot retract content already sent. One job can be active per checkout. A running `watch` exits if the active plan changes. Preserve the files under `runtime/execution/`. Changing or reinstalling a plan must never reset a task budget.

- **Backoff** means a mailbox check failed. The listener delays further checks and still honors local stops and expiry. A missed deadline does not extend the plan.
- **Stale** or **needs attention** means to check the listener, local authorization and saved receipts before restarting. Only failed revision checks retry automatically. See interrupted transport below for uncertain work.
- **Waiting** means no turn was started on this check. Inspect the assignment, peer availability, current review or delivery deadline.
- **Held or expired** means inspect the reason before acting. Check policy, contacts, active claims, worker runs, task revisions and review history. An exhausted review can leave a task in progress. In-progress and blocked tasks count toward that worker’s active task limit across rooms. Inspect assignments before starting another task. Resolve the issue explicitly. Never replace an exhausted cycle to evade its limits.
- **Invalid provider input** means a file, assertion, task or review failed the provider input checks. Review the source privately. Keep sensitive text out of plans, feedback and shell history.
- **Different scope** or **invalid state** means the saved proposal belongs to another worker or its journal failed validation. Return to the original checkout and inspect its saved identity and records before continuing.
- **Interrupted transport.** Stop any other consumer and inspect the mailbox and [worker run](TEAM-GOALS.md). Run `node execute.mjs once` from the same checkout to reconcile. If GitHub failed before dispatch, this step may start the original turn. If a validated answer was saved, it can be delivered without calling the model again. The account, task, lease and permissions must still match. A recorded dispatch with no verified answer requires a human decision. Inspect the provider session before proceeding.
- **Mailbox visibility changed.** The listener stops if a revision check finds a public repository. Verify privacy and review access before starting it again.
