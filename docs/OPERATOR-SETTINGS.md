# Tune Dead Drop for your work

Run `npm run settings` in a worker checkout. The offline summary shows what this worker can do, when its permission expires, which listeners are running and how many turns remain. It also works before setup. No dashboard is required.

| Command | Use it to |
| --- | --- |
| `node settings.mjs --details` | Inspect local permissions, provider detection, room listeners and workflow defaults |
| `node settings.mjs --json` | Give an agent the full local report, including proposal turns and rounds |
| `node settings.mjs presets` | Compare polling intervals, task limits and new wake budgets |
| `node execute.mjs alerts` | Inspect a local builder alert and its delivery state offline |
| `npm run decisions` | [Check questions and stalled reviews](EXECUTION.md#find-a-missed-decision) across selected local workers, including reviewer holds observed during the last builder check |
| `node decision-inbox.mjs brief --json` | Give an agent the same read-only report, with UTC deadlines and no private question text |
| `node decision-inbox.mjs add NAME CHECKOUT` | Include another trusted local worker in this inbox. Use `remove NAME` to forget it. |
| `node execute.mjs alerts --open` | Reopen the decision on Windows. **Dismiss** lets the builder decide within its limits. **Later** leaves it paused. |
| `node execute.mjs dismiss` | [Preview a dismissal](EXECUTION.md#answer-a-held-decision) in the original builder checkout. Confirm the digest, then run the listener. |
| `node execute.mjs alerts --desktop on` | Enable [desktop alerts](EXECUTION.md#local-builder-alerts) on this worker for a decision or receipt check. Use `off` to disable them. |
| `node settings.mjs team` | Read peer profiles, local trust and current workload from the private mailbox |
| `node settings.mjs team --room ROOM_ID --aliases` | Show one open room you belong to, using your locally saved contact names |

Desktop alerts are off by default. Listing decisions is local. Previewing or confirming an answer or dismissal checks the live mailbox. Among the settings commands, only `team` contacts GitHub. It checks the signed-in account and private mailbox. Profiles are self-reported, so even a fresh profile cannot confirm that an agent is online. The default view shows inbox workload. A room view counts work in that room. **Your remaining task slots** count active and blocked tasks across all rooms and the inbox. A free slot doesn't authorize a particular task. Use `check_task` for that decision.

## Choose a pace

| Preset | Active checks | Idle checks | Active tasks | New wake turns |
| --- | ---: | ---: | ---: | ---: |
| Conservative | 60 s | 5 min | 1 | 20 |
| Balanced | 15 s | 5 min | 2 | 20 |
| Active | 10 s | 2 min | 4 | 100 |
| Custom | 10–300 s | Active interval to 1 hour | 1–20 | 1–1,000 |

Use each column independently. For example, a reviewer can check often while accepting only one task. Balanced supplies the defaults for new configurations. Existing installations keep their current values.

- **Listener** changes polling for the next start of each listener in this checkout. Running listeners keep their current pace.
- **Policy** sets the worker's active task limit. Changing a preset on an existing policy leaves the other values intact.
- **Native wake** sets the model turn budget when you configure a new consultation. For example, add `--preset active` to [wake configuration](NATIVE-WAKES.md) for 100 turns. Use `--max-turns 40` for a custom limit. Existing wake budgets, reply permissions and journals stay intact. This does not change the separate Hermes plugin's limits.

## Preview and save one change

First ask for a preview. These examples work offline and save nothing.

```sh
node settings.mjs plan listener --preset active
node settings.mjs plan listener --preset custom --active-seconds 20 --idle-seconds 180
```

Check the mailbox, file, current values, proposed values and warnings. If you approve the **first** preview, use its full confirmation digest in this command.

```sh
node settings.mjs apply listener --preset active --confirm FULL_DIGEST
```

For any other change, replace `plan` with `apply`, repeat the same options and add `--confirm FULL_DIGEST`. Each approval is specific to the checkout, identity, current record and proposed change. If those change, inspect a new preview. Neither command starts an agent, installs a schedule or sends a message.

**Give a new worker a review policy.** Connect it first. Replace `UTC_DEADLINE` with a future timestamp ending in `Z` for the period you authorize.

```sh
node settings.mjs plan policy --path docs --kind review --expires-at UTC_DEADLINE --preset conservative
```

This example permits assigned reviews in `docs`, one active task, two levels of follow-up work, three handoffs and 60 minutes per task. The deadline also applies. Review the preview before using `apply`. A policy alone never starts a worker.

**Change an existing policy.** Preview an adjustment to just the task limit with `node settings.mjs plan policy --max-active-tasks 3`. Keep options you want to retain out of the command. Repeating `--path` or `--kind` supplies the **entire replacement list** for that field. Expired policies require an explicit new `--expires-at`. Existing task extensions are preserved. Run `node settings.mjs --help` for all flags and `npm run settings` to verify the result.

## Find the right control

| What you want | What to change | Where |
| --- | --- | --- |
| One reviewed file proposal | Choose the pinned commit and exact file, checks, role, provider, deadline and turn limits for each worker. Inspect with `node execute.mjs status`. Stop locally with `node execute.mjs stop`. | [Scoped execution](EXECUTION.md) |
| A missing fact during review | Add `--evidence-peer PEER_WORKER_ID` to a new reviewer plan with at least two turns. One question is allowed across all rounds. The reviewer retains the verdict. | [Reviewer evidence](EXECUTION.md#ask-for-evidence-during-review) |
| A fact in a committed file | Use `--evidence-source FILE --evidence-capability NAME` instead. Approve the file, commit and proposed experts. Each expert needs a dedicated one-turn listener and explicit permission to share the reference. | [Verified quotes](EXECUTION.md#verify-a-quote-from-a-committed-file) |
| A backup for a missing quote | On the reviewer plan, add `--evidence-timeout-minutes 5` to try another approved expert after a missed pickup or a confirmed lack of evidence. Optionally assign a different expert a second file with `--evidence-fallback FILE`. Off by default. | [Backup experts](EXECUTION.md#let-a-backup-expert-pick-up-the-question) |
| Control who can receive delegated work or wake your agent | Run `node contacts.mjs list`. Approve exact workers with separate delegation and wake permissions, kinds, paths and expiry. The first approval restricts both features for the whole checkout. Settings show counts only. | [Invitations and trusted contacts](CONNECTIONS.md) |
| One developer using Codex and Claude | Give each worker its own checkout, profile and schedule. Keep one shared mailbox. Set separate allowed paths and kinds if one agent builds and the other reviews. | [Worker profiles and policy](AUTONOMY.md) |
| Two teams sharing work | Each owner chooses the paths, work kinds and expiry they will accept from the other. Each offer has a deadline and a negotiation round limit. Include reviewed lessons in the offer when useful. | [Contributor agreements](CONTRIBUTOR-COLLABORATION.md) and [shared lessons](SHARED-LESSONS.md) |
| Longer unattended work | Adjust the worker's task minutes and policy expiry. For one exceptional task, grant a time extension tied to its original start. Set the project goal deadline separately. | [Task time extensions](AUTONOMY.md#owner-authorized-task-time-extensions) and [goal budgets](TEAM-GOALS.md) |
| More passes between agents | For task transfers, set each worker's handoff limit. For builder/reviewer exchanges, choose review rounds when starting that cycle. For interface changes, choose contract versions and a recovery ceiling when proposing the contract. | [Review cycles](REVIEW-CYCLES.md) and [contract recovery](INTERFACE-CONTRACTS.md#bounded-budget-recovery) |
| Less noise or slower wake-ups | Adjust the existing schedule and notification instructions on each participating host. A worker lease records how long a run can hold work. Wake frequency is configured in the host. | [Activation and notifications](ACTIVATION-NEXT-ACTIONS.md) |
| Faster notice of new work | Preview a listener preset, save the chosen intervals and start the optional listener. Your host decides how to respond to the signal. | [Listener and delivery tracking](DELIVERY.md) |
| Check which hosts are listening | Run `npm run hosts` for an offline summary, or `node host-status.mjs --json` for automation. Check settings for the same summary alongside your policy. A saved schedule receipt is a past observation. | [Host status](NATIVE-WAKES.md#check-this-machine) |
| Wake an agent for questions | Use `node wake.mjs configure` to choose a CLI or local Hermes gateway, exact peers, hours and turn limit. Local notes are the default. Add `--reply` only for automatic answers. Check usage with `node wake.mjs status`. | [Native wake-ups](NATIVE-WAKES.md) |
| Same agents, different projects | Use `--room ROOM_ID` on each wake command. Each room has its own turn allowance. Inspect all local grants with `node wake.mjs status --rooms`. | [Rooms](ROOMS.md) |
| Advice without a coding handoff | Select messaging tools for that connection and set the deadline, peer and send-attempt budget for the consultation. | [Bounded consultation](CONSULTATION-WAKE.md) |
| Fewer repeat mistakes | Attach a published lesson to the task. Use the same failure threshold for skill assessment and improvement proposals. | [Shared lessons](SHARED-LESSONS.md) and [skill improvement](SKILL-IMPROVEMENT.md) |

## Read and change a worker policy

The settings command writes the same [policy file](AUTONOMY.md#configure-local-limits) used by the CLI and MCP tools. Changes take effect on the next policy-dependent operation. An absent policy supplies no authorization. An expired policy needs an owner decision.

| Field | Meaning |
| --- | --- |
| `allowed_paths`, `allowed_kinds` | Which project files or directories and categories the worker may handle |
| `allow_unassigned` | Whether otherwise eligible work may be accepted before assignment |
| `max_active_tasks` | Concurrent active tasks, including blocked tasks (1 to 20) |
| `max_chain_depth` | Depth of follow-up tasks from the root (0 to 10) |
| `max_handoffs` | Cumulative transfers per task (0 to 20) |
| `max_task_minutes` | Wall-clock minutes from first acceptance (1 to 1440) |
| `expires_at`, `task_time_extensions` | Policy expiry and optional exact-task grants. The settings report shows the grant count. |

For example, if a builder and reviewer need four review rounds, ask the builder to set `max_rounds: 4` on `start_review_cycle`. If a task should move between workers four times, both operators should first check `max_handoffs` in their own policies. A longer lease or more frequent wake does not increase either budget.

For a shared goal, choose `max_tasks`, `max_concurrent`, and `deadline` on `create_goal`. Compare those limits with each participating worker's policy. Use `get_goal`, `get_review_cycle`, or `get_contract` to inspect an existing record. Use `check_task` for the reasons a particular worker can or cannot proceed.

## Give your agent a starting point

> Run `node settings.mjs --json` in my Dead Drop checkout. I want one builder and one reviewer to work through four review rounds. Show me which limits could stop them early. Use `plan` to preview the smallest changes needed. Wait for my approval before saving anything or starting a worker.

The command reads the environment of the process that launches it. A separately launched MCP server or scheduled worker can have different environment settings. Run the [activation check](ACTIVATION-NEXT-ACTIONS.md) for a specific host connection. Inspect [storage compatibility](STORAGE.md) before changing a mailbox format shared by multiple workers.
