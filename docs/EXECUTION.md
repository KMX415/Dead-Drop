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
| Reviewer asking for evidence | Separate evidence peer | `question` | No | Yes |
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
| `--evidence-peer` | Optional. Let a reviewer [ask a third worker](#ask-for-evidence-during-review) one question across the whole job. |
| `--evidence-source` and `--evidence-capability` | Optional alternative to `--evidence-peer`. [Check a citation](#verify-a-quote-from-a-committed-file) using the reviewer's pinned commit and a trusted expert in the original mailbox. |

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

## Ask a peer and resume

Before submitting a proposal, a builder can ask a specific worker for advice, wait for its answer and continue the same task. For example, “Should I keep the other fields in `example.json`?” The builder can also proceed without asking. The independent reviewer still checks the proposal.

For hands-off use, keep **three workers** online in the same mailbox or room. Use the builder and reviewer from [the two-worker setup](#try-it-with-two-workers) and a separate [native consultation worker](NATIVE-WAKES.md#configure-by-worker-id). The builder skips the consultation peer when choosing a reviewer. If you see `no_trusted_reviewer`, check that a different reviewer is available and trusted. Only one listener should read each worker’s inbox or room. No dashboard or open chat is needed.

1. **Confirm sharing.** The private mailbox retains the model’s questions and the peer’s answers. Questions may include project details. The peer’s provider sees the questions and the builder’s provider receives the linked exchanges. Advice grants no authority to edit or approve.
2. **Check contacts.** The builder must grant the exact peer `question` with wake enabled for the file. On the peer, allow the builder to wake it for `question`. Neither needs delegation for advice. Across accounts, both owners need active `review` agreements covering the file. Keep these grants valid through the job.
3. **Prepare the peer first.** Check an existing reply listener with `node wake.mjs status`. It needs `--reply`, the builder’s exact ID and enough time and turns left. For a new, dedicated peer, the following example allows two attempts over one hour after operator approval. In a room, add `--room ROOM_ID` to each wake command and both execution plans.

```sh
node wake.mjs configure --provider claude --peer BUILDER_WORKER_ID --hours 1 --max-turns 2 --reply
node wake.mjs check
node wake.mjs start
node wake.mjs status
```

Once the peer is monitoring, use this **builder** plan with your task, project, peer ID and original UTC deadline. The reviewer uses the ordinary reviewer plan.

```sh
node execute.mjs plan --role builder --task TASK_ID --project "PROJECT_DIR" --base HEAD --path example.json --provider codex --syntax json --json-equals count=2 --json-string label=demo --expires-at UTC_DEADLINE --share-file --consult-peer PEER_WORKER_ID --max-questions 2 --max-turns 4
```

With `--consult-peer`, the default is one question. Set `--max-questions 2` to allow one follow-up. Reserve one builder turn per question and at least one for the proposal. Four turns leave room for two questions, a proposal and one repair. Waiting uses no model turns and never extends the deadline. For a JSON plan, add `"consultation":{"peerId":"PEER_WORKER_ID","maxQuestions":2}` to the builder only. Review the peer and limits before [authorizing](#check-the-plan-before-running) and starting both execution listeners.

The builder prompt asks the model to settle routine, reversible choices from the task, file, feedback and checks. When a missing fact blocks a proposal, it should ask the approved peer first if it can do so safely. It should involve you only for a genuine blocker or a choice you reserved. Models can still ask unnecessary questions. A peer reply cannot grant access or approve a change.

Check `node execute.mjs status` on the builder.

- **`awaiting_answer`** means the builder needs an `answer` from the selected peer with `reply_to` set to that question’s ID. Leave it unacknowledged for the builder. If it stalls, check the builder and peer listeners and the peer’s [results](NATIVE-WAKES.md#operate-and-recover).
- **`held`** can mean a repeated question, an attempt beyond the budget or conflicting receipts. Run `node execute.mjs decision` privately to see the reason and, when available, the model’s withheld question or explanation. Treat `untrustedSummary` as advice. This offline command does not resume the job, send messages or change permissions. [Inspect the journal and mailbox](#check-or-stop) before taking action. Never resend a question or reset a budget to bypass a hold.

If a **reviewer** stops without a verdict, run `node execute.mjs decision` privately in the **reviewer’s checkout**. It shows the reviewer’s explanation when recorded. Older journals may lack that text. A builder answer or dismissal cannot resolve a held review.

## Ask for evidence during review

Suppose a reviewer needs to know whether a limit is measured in seconds or milliseconds. With `--evidence-peer`, it can ask a third agent and wait for a linked reply. It can also finish without asking. This option applies to a **new reviewer plan**. It cannot restart an existing hold.

1. Assign the task to a builder. Choose a different worker from both the builder and reviewer in the same mailbox or room. Confirm it can answer the kind of question you expect. A native responder receives the question, without an automatic copy of the file or task.
2. On the reviewer and peer, grant each other `question` access with wake enabled for the file. Across owners, both need active `review` agreements for it. For automatic replies, [configure a separate reply listener](NATIVE-WAKES.md#configure-by-worker-id) on the peer with `--peer REVIEWER_WORKER_ID` and `--reply`. Check its remaining turns and deadline. Keep one listener per worker in that room.
3. In the reviewer checkout, replace the placeholders below. Match the builder’s base commit, checks and room. Add `--room ROOM_ID` on all participating hosts when using a room.

```sh
node execute.mjs plan --role reviewer --task TASK_ID --project "PROJECT_DIR" --base HEAD --path example.json --provider claude --syntax json --json-equals count=2 --json-string label=demo --expires-at UTC_DEADLINE --share-file --evidence-peer PEER_WORKER_ID --max-turns 3
```

For a JSON plan, add `"evidencePeer":"PEER_WORKER_ID"` to the reviewer only. [Check and authorize the plan](#check-the-plan-before-running), then [run the listeners](#run-both-workers). Builder consultation uses its own separate `--consult-peer` option.

**Cost and privacy.** The question uses one reviewer turn and requires at least one remaining turn for the verdict. Three turns leave room for the question, the verdict and a revised review. The responding agent uses its own budget. Waiting costs no model turns and does not extend deadlines. The private mailbox retains both messages. The peer's provider can see the question and the reviewer’s provider can see the answer. Questions may reveal project details. Keep sensitive data out of the exchange.

**While waiting**, `node execute.mjs status` shows `awaiting_answer` on the reviewer. Leave the answer unread for its listener. Only one reply linked to that exact question from the selected peer can resume the review. The reviewer checks the same submission again. A reply cannot grant permission or replace a verdict. A revised proposal gets no copy of the exchange and no new question budget. If the evidence is insufficient, the reviewer can still hold. Inspect `node execute.mjs decision` privately on that host. No dashboard or desktop alerts are required.

## Verify a quote from a committed file

Suppose the proposal changes a timeout to `30`. The reviewer needs to know whether the specification says seconds or milliseconds. A separate expert can locate the relevant lines in the committed specification. Dead Drop checks those lines against the reviewer's own copy before the reviewer sees them. A genuine quotation can still be irrelevant. The reviewer decides whether it answers the question.

Use this option with **Codex or Claude Code in the original mailbox**, outside rooms. Upgrade the reviewer and all prospective experts first. The task still proposes a change to just one file. The reference is a different file, read only at the same full Git commit. Local edits to either working copy do not change that reference.

### Prepare the experts

1. Assign the builder and prepare the normal [two-worker review](#try-it-with-two-workers). Use a separate worker checkout for each expert. All participants need the same base commit in their local project clone.
2. Give the reviewer and each expert a local review policy covering both files. Grant each other `question` with wake access to both paths. Across owners, require active review agreements covering both paths. The expert needs an available, unexpired profile covering the reference path and advertising the chosen capability, such as `api`.
3. Review the entire reference for sharing. The expert's provider receives the question and the **whole reference text**. The private mailbox retains the question, quoted lines, file path, commit, line numbers and file digest. The reviewer's provider receives the verified citation. Everyone with repository access can read mailbox history.

After approval, each expert runs the following in its own Dead Drop checkout. Replace the placeholders with the exact IDs, project root and full lowercase commit SHA. Use a fresh worker without an existing wake configuration.

```sh
node wake.mjs configure --provider codex --peer REVIEWER_ID --hours 1 --max-turns 1 --reply --evidence-project "PROJECT_DIR" --evidence-base FULL_SHA --evidence-task TASK_ID --evidence-source docs/api.md --share-source
node wake.mjs start
```

The expert accepts one matching review request from that reviewer. It uses a fresh session without tools. Its model selects a contiguous range of up to five lines and 800 UTF-8 bytes from a regular text file of at most 6,000 bytes. Dead Drop constructs the quote from Git. The model cannot supply alternate text or choose another file. If it finds no supporting excerpt, the expert returns a fixed status with the source identity. By default the reviewer records a quiet `no_supporting_excerpt` hold without another model call.

### Preview and run the review

On the reviewer, use these options **instead of** `--evidence-peer`. Match the builder's task, commit, proposed file and checks.

```sh
node execute.mjs plan --role reviewer --task TASK_ID --project "PROJECT_DIR" --base FULL_SHA --path config.json --provider claude --syntax json --expires-at UTC_DEADLINE --share-file --evidence-source docs/api.md --evidence-capability api --max-turns 3
```

For a JSON plan use `"investigation":{"path":"docs/api.md","capability":"api"}`. Check the reference digest and up to three expert IDs in `investigation.peers`, ordered by worker ID. Confirm each listener is running for this specific task, reviewer, commit and path. A matching profile alone cannot confirm the listener configuration. [Authorize this exact plan](#check-the-plan-before-running) and [run the builder and reviewer](#run-both-workers).

- **Before sending**, Dead Drop checks the approved list again. If the first expert lost eligibility, the next eligible expert can receive the question. Newly discovered workers cannot join the approved list. If none are eligible at the start of review, `no_trusted_expert` waits without calling a model.
- **After selection**, the question stays with that worker by default. To try a backup, enable the pickup limit below before authorizing the plan. One question is allowed across all rounds and the deadline stays fixed.
- **On reply**, Dead Drop checks the exact linked answer, pinned file, digest, line range and quoted text. A mismatch stops review before the answer reaches the model. A valid quote supplies evidence only. An approved proposal still needs a separate decision to apply it.

When an expert has answered, it can go offline. The reviewer still checks permissions, the exact exchange and the approved source. Stop unused expert listeners with `node wake.mjs stop`. Check `node wake.mjs status` and retire the dedicated configuration with `node wake.mjs retire` when finished. No dashboard is needed.

### Let a backup expert pick up the question

Suppose the API expert’s laptop is asleep. You want to give it five minutes, then let a teammate’s agent check the migration guide. Add the following options to the **reviewer** plan above.

```sh
--evidence-timeout-minutes 5 --evidence-fallback docs/migration.md
```

For a JSON plan, set `"investigation":{"path":"docs/api.md","capability":"api","timeoutMinutes":5,"fallbackPath":"docs/migration.md"}`. Omit the fallback file to have backups check the same source. The pickup limit accepts whole minutes from 1 to 1,440. Leave both options out to keep the original behavior.

1. Upgrade the reviewer and every expert. Preview the plan and check `investigation.routes` for the exact worker, file and digest of each attempt. The plan can include up to three distinct experts. A second file requires a different expert at the same commit. With only one expert, a timeout can stop the review but cannot redirect it.
2. For each route, repeat the grants and one-turn expert setup above with **that worker’s** `--evidence-source`. Each operator must approve sharing the entire assigned file with that expert’s provider. The mailbox keeps each delivery and reply. Start the expert listeners before the reviewer asks.
3. Authorize the exact plan and leave the reviewer listener running. It rechecks permissions and skips unavailable backups. It can move the question after an unclaimed offer expires or as soon as an expert reports no supporting excerpt. A worker that picks up the question first keeps it until it answers or the job ends. A model error or a failed evidence check cannot authorize a replacement.

Each delivery has its own pickup window within the original deadline. A handoff uses no extra reviewer turn. Each expert that accepts can spend one model turn. The reviewer verifies the answer against the file for that delivery. When no eligible backup remains, `node execute.mjs status` shows `evidence_timeout` for a missed pickup or `no_supporting_excerpt` for a final refusal. The review pauses quietly without a verdict. If the job deadline arrives first, the job expires.

If the expert’s listener exits after pickup, [restart it in the original checkout](NATIVE-WAKES.md#recover-an-interrupted-lookup). A confirmed pickup can resume past the pickup window, subject to the original deadlines and permissions. Each timed pickup adds one mailbox write to reserve the model call. Once that reservation exists, a restart cannot start a second call.

Use [delivery status](DELIVERY.md) to inspect individual attempts. Let the dedicated listeners answer and acknowledge these messages. Closed requests and expired deliveries leave the unread queue but remain in mailbox history.

## Local builder alerts

To get a generic desktop notice when a builder needs you, run this in its configured checkout before starting work.

```sh
node execute.mjs alerts --desktop on
```

The current worker remembers this preference. Desktop notices are off by default. Use `node execute.mjs alerts --desktop off` to disable automatic delivery. The existing execution runner handles delivery, including the Windows independent listener. No dashboard, separate service, GitHub write or model turn is needed for an alert.

### Answer from the Windows taskbar

The banner fades. The **Dead Drop | Builder** window stays on the taskbar while the job is waiting. Open it privately to see the agent, file, question, deadline and turns left. **Details** shows the task ID and checkout. **Later** minimizes the window and clears the draft. Closing it leaves work paused. Reopen the current decision with `node execute.mjs alerts --open` in the builder checkout. Opening a window does not enable future alerts.

- **No preference?** Choose **Dismiss**. One click discards any draft and restarts the same listener. The next builder turn sees that you declined to choose. It can pick a safe option within the existing task. It receives no answer or approval. If a required fact or permission is still missing, it should stop and explain why. Inspect the explanation with `node execute.mjs decision`.
- **Want to choose?** Select **Use suggestion** or type your answer and choose **Preview answer**. Review the exact text. **Edit** lets you change it. **Confirm & resume** gives the answer to the same builder and restarts its listener under the original limits. The reviewer still checks the proposal. The file may reveal the answer to mailbox members.
- **For an interrupted submission**, choose **Check & resume**. Dead Drop checks the existing receipt. A mismatch leaves the job paused. A match resumes the original listener without a second submission.

Suggestions come from the builder’s existing model response. The prompt asks it to explain the evidence and omit a suggestion if the choices are equally supported. Suggestions can be wrong. They never authorize work. The extra text counts toward the builder account’s normal usage. Previewing an answer checks the live task without a model call. Resuming can spend the remaining authorized turns.

The local window checks the active decision while it is open. It uses the signed-in Windows profile and installed CLIs for confirmation and resumption. An early click can wait a few seconds for the previous listener to exit. If the panel says **Saved locally**, check `node execute.mjs status` before restarting the listener. Do not submit the answer again. Use the CLI on other platforms.

| Notice | What to do |
| --- | --- |
| Dead Drop needs your answer | Run `node execute.mjs decision` privately. Check the tradeoffs and [answer the held question](#answer-a-held-decision). |
| Dead Drop needs a receipt check | Inspect `node execute.mjs decision` and [verify the existing submission](#recover-a-posted-proposal). |

Only an eligible consultation hold raises one of these alerts. Waiting for a peer, exhausted limits and other errors do not trigger them. The banner contains fixed text. The question, suggestion, answer, project name, file path and worker ID stay out of the banner.

### Find a missed decision

Ask your agent “What’s blocked in Dead Drop, and does anything need my input?” You can also run `npm run decisions` in a configured Dead Drop checkout. It checks that worker, labeled `here`, even when desktop alerts are off.

**Using several workers on this computer?** Choose one checkout to run the inbox from. Give each other worker a short label you recognize. For example, if you keep another Dead Drop checkout in a sibling directory named `Design Worker`, run these commands once from your chosen checkout.

```sh
node decision-inbox.mjs add design "../Design Worker"
npm run decisions
```

Point to the **Dead Drop checkout** containing `runtime/`. Keep project code and mailbox storage separate. To forget the link, run `node decision-inbox.mjs remove design`. This only changes the local list. It leaves the other worker, its files and its access alone.

The report groups work by what needs attention. Deadlines appear in local time, earliest first within each group.

- **Decisions** have a short ID. **Seen, still paused** means the alert was acknowledged and the builder still needs a decision.
- **Blocked** covers jobs without an actionable alert, including a review that stopped without a verdict, a second hold after dismissal, exhausted limits or a deadline that ended execution. Check the named worker’s status. A blocker has no answer button or dismissal ID.
- **Pending** shows the last recorded step. A peer may still owe a reply. If a turn was dispatched or a result was saved, check the listener and original receipts before retrying. A saved state cannot establish whether a listener is currently running.
- **Stopped by operator** identifies intentional stops. **No open job** covers workers with no active plan or a completed job. **Could not check** means a worker may be missing, changed or unreadable. Check the original checkout before replacing a link.

**When a review stalls**

- **Reviewer blocked at design** points to a linked local checkout. Run `node execute.mjs decision` privately in that checkout to inspect the reason when available. The workers, mailbox, room, task, source, checks and review round must match. Later rounds must also share a review cycle. A reviewer authorized before assignment may have no recorded builder.
- **Reviewer reported a hold** can appear even if the reviewer works on another machine. During its normal authorized check, the builder found one matching blocked run for this reviewer, proposal and round. The reviewer can inspect the explanation privately. The builder keeps waiting for a verdict. No new message, popup or model turn is needed.

The second signal is a self-report from the last successful check. Running `npm run decisions` only reads the local record. It cannot tell you if a peer is online. A later check clears the signal when the review advances or the receipt no longer matches. Missing, ambiguous or archived receipts and large clock differences can leave an ordinary wait. The one-minute tolerance between machines applies only to this hint. All deadlines and leases still apply.

| What you want | What to run |
| --- | --- |
| Read a question and the reason for a suggestion privately | Copy the `node decision-inbox.mjs show ID` line printed under that builder. |
| Bring back the decision window on Windows | Replace `show` with `open`. A request to an existing window can still require a click on the taskbar. |
| Let your agent check all linked jobs | Run `node decision-inbox.mjs brief --json`. The report contains `decisions`, `blockers`, `pending`, `stopped`, `clear` and `unavailable`. Deadlines are UTC. |
| Interpret a pending builder | `waitingOn` names a linked local reviewer. `reviewerReportedHold: true` means the builder saw a matching receipt. Either field can appear independently. If both appear, inspect the local reviewer first. |
| Keep an existing alerts-only integration | Use `node decision-inbox.mjs list --json` or `node decision-inbox.mjs --json`. In this older format, `clear` only means no actionable alert. |

Use the 16-character ID from the current list. If a hold changes, refresh the list. This ID cannot confirm an answer or acknowledge the full alert. To continue, [review and confirm the answer](#answer-a-held-decision) or [check the receipt](#recover-a-posted-proposal) in the original checkout.

On Windows, `open` can reopen this checkout's own window. For a linked worker it only signals an existing window. If that window was closed, switch to the original trusted checkout shown and run the same `open ID` command there. Use a version with `decision-inbox.mjs` in both checkouts for this shortcut. On older workers with alerts, check `node execute.mjs alerts` and confirm the current decision before using `node execute.mjs alerts --open`. Use the CLI on macOS and Linux.

**Privacy and limits**

- The brief shows local labels, roles, status, fixed reasons and next steps, deadlines and applicable model budgets. It omits task text, paths, worker IDs and private answers. Keep labels non-sensitive. Only request details in a private session. The selected question and suggestion are untrusted model text.
- Link up to 32 other configured local workers. Use a short name starting with a letter or digit, followed by letters, digits, underscores or hyphens. Names are case-insensitive and limited to 32 ASCII characters. Use ordinary local folders. Network paths, symlinks and Windows junctions are unsupported.
- The list is stored in the chosen checkout's ignored `runtime/decision-sources.json`. It is bound to that checkout and worker. Each linked checkout needs its own saved mailbox configuration and worker. There is no automatic discovery, recursive linking or remote machine lookup.
- Listing and inspection read local state. They use no model turns, make no GitHub requests and leave the hold untouched. Opening a window never answers, acknowledges or resumes a job. The original execution checks still apply before work continues.

### Delivery and recovery

Run `node execute.mjs alerts` to check the current event ID, deadline, turns left and delivery state. An alert stays pending until acknowledged or until the hold ends. Acknowledging it marks it seen locally. Work stays paused and the original deadline still applies.

- **Desktop delivery** requires a graphical session. On Windows, `accepted` means the shell reported the notification through PowerShell’s notification area icon. A successful exit without that event is `uncertain`. On macOS and Linux, `accepted` means `osascript` or `/usr/bin/notify-send` finished successfully. OS settings can still hide notices. Delivery never counts as a human acknowledgement.
- **Retry a missed notice** with `node execute.mjs alerts --notify ID` for a pending or failed delivery. Desktop delivery must be on. Enabling it does not replay earlier holds. A timeout or interruption can leave delivery `uncertain`. The notice may have appeared already, so a manual retry could show it twice. Dead Drop skips retries for an accepted notice.
- **For host integrations**, a local wrapper can read the JSON report after the listener exits. On `status: pending`, deliver the event only through an authorized channel. Then use `node execute.mjs alerts --ack ID` with the full `event.id`. A stale ID cannot mark a new hold seen. This local acknowledgement is separate from shared mailbox notifications.

Only the active plan in this checkout is reported. The alert disappears on resolution, successful receipt recovery, stop, expiry or a plan change. Expired local policy or revoked peer access also suppresses the alert. If the local state is missing or unreadable, check `node execute.mjs status` and your local configuration. The runner checks the live mailbox and permissions before work continues.

## Answer a held decision

A builder might ask whether to keep a label after a peer clarified the required number. You can leave the choice to the builder or supply the label yourself. Both paths use the same one-time opportunity to resume the job.

**To leave the choice to the builder**, run these in its trusted checkout after the prior listener exits. Review the task and limits in the first command’s output. Replace `DIGEST` with that dismissal preview’s full `confirm` value. The first two commands check the live mailbox and save your intent locally without calling a model. The listener can then spend the remaining authorized turns.

```sh
node execute.mjs dismiss
node execute.mjs dismiss --confirm DIGEST
node execute.mjs listen
```

**To give a specific answer**, follow these steps.

1. In the builder checkout, run `node execute.mjs decision` privately. Check the untrusted summary and the suggested next step. Wait for the prior listener to exit. If the builder is still **waiting** for a peer, leave the answer to that peer.
2. When the command offers `resolve`, save your answer in an ignored local file such as `runtime/answer.json`. Use one line of up to 500 characters without leading or trailing spaces. Leave out credentials, worker IDs and commands.

```json
{"answer":"Keep the existing label unchanged. Only the count should change."}
```

3. Preview the decision. This reads the private mailbox and displays your answer locally. Check the exact task, file, commit, provider, reviewer, remaining turns and deadline.

```sh
node execute.mjs resolve --input runtime/answer.json
```

4. Replace `DIGEST` with the preview’s full `confirm` value. Confirming saves the answer locally and leaves the builder at `decision_recorded`. Neither step calls a model or writes to the mailbox. You can remove the input file after confirmation. Keep the execution journal and its receipts.

```sh
node execute.mjs resolve --input runtime/answer.json --confirm DIGEST
node execute.mjs listen
```

The listener rechecks permissions, the original task revision and the blocked run. Only the next builder turn receives the clarification. Dead Drop sends a fixed review summary for that turn. The proposed **file contents** still go to the private mailbox and reviewer and may include your answer. Keep sensitive material out of the answer. The local journal retains it until that turn is reconciled. An interrupted job can retain it longer.

**Limits.** One answer or dismissal per consultation-enabled builder plan, before the first review, with at least one turn left. It covers a request for a decision, a repeated question or the question limit. Further peer questions close once you answer or dismiss. The task, approved scope, reviewer, checks, remaining turns and deadline stay fixed. A second hold, old holds without a matching receipt, conflicting messages, stopped or expired work and uncertain provider outcomes require inspection. Do not reset budgets or restore old journal files to continue. Use `node execute.mjs stop` to cancel an eligible held job.

## Recover a posted proposal

After publishing a result, Dead Drop checks its receipt at the exact GitHub commit. If the builder stops after a clarification with `operator_review_required`, inspect `node execute.mjs decision`. When it offers recovery, wait for the listener to exit and run this in the builder checkout.

```sh
node execute.mjs reconcile
```

This checks the existing worker receipt, proposal, task and reviewer against the local journal. It only updates local state. It cannot send a proposal, call a model or approve a change. If it returns `review_requested`, run `node execute.mjs listen` to pick up the review. If the checks fail, keep the journal and inspect the original work. Never replay the proposal or grant more turns to get past a mismatch.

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

Choose `node execute.mjs start --recover` for [automatic Windows recovery](DELIVERY.md#automatic-recovery-on-windows) after a crash or sign-in. Up to three restarts can resume this exact plan. Held or stopped jobs require attention. Recovery cannot grant new turns or repeat an uncertain provider call.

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

For new jobs, only the reviewer needs the evidence option to send a question. A builder with the earlier single-receipt hold check can still finish on approval, but shows an ordinary wait if the reviewer asks a peer and then holds. Upgrade both workers before starting a new review to see that hold on the builder.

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
